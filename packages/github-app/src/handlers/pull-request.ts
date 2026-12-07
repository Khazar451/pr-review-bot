import type { Octokit } from "@octokit/rest";
import {
  fetchPullRequestReviewData,
  GitHubApiCodebaseProvider,
  parseReviewBotConfig,
  publishPullRequestReview,
  runReviewPipeline,
} from "@pr-review-bot/core";

export const HANDLED_PR_ACTIONS = new Set([
  "opened",
  "synchronize",
  "reopened",
  "ready_for_review",
]);

export interface PullRequestWebhookPayload {
  action: string;
  number: number;
  installation?: { id: number };
  repository: {
    name: string;
    owner: { login: string };
  };
  pull_request: {
    number: number;
    draft?: boolean;
    head: { sha: string };
    base: { sha: string };
  };
}

export interface PullRequestHandlerLogger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string, err?: unknown): void;
}

type RestOctokit = Pick<Octokit, "rest">;

/**
 * Processes a GitHub `pull_request` webhook event end-to-end:
 * 1. Opens a non-blocking GitHub Check Run (`in_progress`)
 * 2. Fetches PR diff & existing bot fingerprints
 * 3. Runs the zero-token deterministic AST review pipeline
 * 4. Publishes non-blocking COMMENT review + sticky walkthrough summary
 * 5. Completes the Check Run with risk & finding telemetry
 */
export async function handlePullRequestEvent(
  octokit: RestOctokit,
  payload: PullRequestWebhookPayload,
  logger: PullRequestHandlerLogger = console
): Promise<void> {
  if (!HANDLED_PR_ACTIONS.has(payload.action)) {
    return;
  }

  const owner = payload.repository.owner.login;
  const repo = payload.repository.name;
  const pullNumber = payload.pull_request.number ?? payload.number;
  const headSha = payload.pull_request.head.sha;
  const baseSha = payload.pull_request.base.sha;

  const provider = new GitHubApiCodebaseProvider({
    octokit,
    owner,
    repo,
    baseSha,
    headSha,
  });

  // Load `.reviewbot.yml` strictly from the trusted base branch so PR authors
  // cannot weaken or disable rules on their own PR.
  const cfgText =
    (await provider.readFile(".reviewbot.yml", "base")) ??
    (await provider.readFile(".reviewbot.yaml", "base"));
  const { config, warnings } = parseReviewBotConfig(cfgText, ".reviewbot.yml");
  for (const w of warnings) {
    logger.warn(`[${owner}/${repo}#${pullNumber}] ${w}`);
  }

  if (payload.pull_request.draft && config.review.skipDrafts) {
    logger.info(`[${owner}/${repo}#${pullNumber}] Skipping draft PR.`);
    return;
  }

  // Optional Check Run (gracefully skipped if app lacks checks:write permission)
  let checkRunId: number | null = null;
  try {
    const check = await octokit.rest.checks.create({
      owner,
      repo,
      name: "PR Review Bot (Zero-Token AST)",
      head_sha: headSha,
      status: "in_progress",
      started_at: new Date().toISOString(),
    });
    checkRunId = check.data.id;
  } catch {
    checkRunId = null;
  }

  try {
    const prData = await fetchPullRequestReviewData(octokit, {
      owner,
      repo,
      pullNumber,
    });

    const result = await runReviewPipeline({
      rawDiff: prData.rawDiff,
      provider,
      config,
      existingFingerprints: prData.existingFingerprints,
      hasMergeConflict: prData.hasMergeConflict,
    });

    const outcome = await publishPullRequestReview(octokit, {
      owner,
      repo,
      pullNumber,
      commitId: headSha,
      result,
    });

    const total = result.inlineFindings.length + result.summaryFindings.length;
    logger.info(
      `[${owner}/${repo}#${pullNumber}] Completed in ${result.stats.durationMs}ms ` +
        `(risk=${result.risk.level}:${result.risk.score}, total=${total}, postedInline=${outcome.postedInlineCount}, event=${result.recommendedEvent}).`
    );

    if (checkRunId !== null) {
      // Non-blocking conclusion: "success" when clean, "neutral" when findings exist
      const conclusion = total === 0 ? "success" : "neutral";
      await octokit.rest.checks
        .update({
          owner,
          repo,
          check_run_id: checkRunId,
          status: "completed",
          completed_at: new Date().toISOString(),
          conclusion,
          output: {
            title:
              total === 0
                ? "No issues detected (0 LLM tokens)"
                : `${total} finding(s) — Risk: ${result.risk.level.toUpperCase()} (${result.risk.score}/100)`,
            summary: [
              `Analyzed **${result.stats.filesAnalyzed}** file(s) in **${result.stats.durationMs}ms** using 0 LLM tokens.`,
              `- Inline comments posted: **${outcome.postedInlineCount}**`,
              `- Summary / PR-level findings: **${result.summaryFindings.length}**`,
              `- Risk drivers: ${result.risk.reasons.join("; ")}`,
            ].join("\n"),
          },
        })
        .catch(() => {});
    }
  } catch (err) {
    logger.error(`[${owner}/${repo}#${pullNumber}] Review failed`, err);
    if (checkRunId !== null) {
      await octokit.rest.checks
        .update({
          owner,
          repo,
          check_run_id: checkRunId,
          status: "completed",
          completed_at: new Date().toISOString(),
          conclusion: "neutral",
          output: {
            title: "PR Review Bot encountered an error (non-blocking)",
            summary: err instanceof Error ? err.message : String(err),
          },
        })
        .catch(() => {});
    }
    throw err;
  }
}
