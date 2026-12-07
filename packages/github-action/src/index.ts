import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as core from "@actions/core";
import * as github from "@actions/github";
import { Octokit } from "@octokit/rest";
import {
  fetchPullRequestReviewData,
  formatSarifOutput,
  formatSummaryComment,
  GitHubApiCodebaseProvider,
  LocalFsCodebaseProvider,
  parseReviewBotConfig,
  publishPullRequestReview,
  runReviewPipeline,
  SEVERITY_RANK,
  SeveritySchema,
  type CodebaseProvider,
  type CodebaseRef,
} from "@pr-review-bot/core";

/**
 * Prefers local filesystem reads for zero latency on checked-out repos,
 * seamlessly falling back to GitHub REST API for base-revision files when
 * `actions/checkout` ran with shallow history (`fetch-depth: 1`).
 */
class HybridActionCodebaseProvider implements CodebaseProvider {
  constructor(
    private readonly local: LocalFsCodebaseProvider,
    private readonly remote: GitHubApiCodebaseProvider
  ) {}

  async readFile(filePath: string, ref: CodebaseRef = "head"): Promise<string | null> {
    const localContent = await this.local.readFile(filePath, ref);
    if (localContent !== null) return localContent;
    return this.remote.readFile(filePath, ref);
  }

  async listFiles(): Promise<string[]> {
    const localFiles = await this.local.listFiles();
    if (localFiles.length > 0) return localFiles;
    return this.remote.listFiles();
  }

  async fileExists(filePath: string, ref: CodebaseRef = "head"): Promise<boolean> {
    if (await this.local.fileExists(filePath, ref)) return true;
    return this.remote.fileExists(filePath, ref);
  }
}

function parseListInput(raw: string): string[] {
  return raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function readInput(name: string, envFallback: string, defaultValue = ""): string {
  const fromCore = core.getInput(name);
  if (fromCore) return fromCore;
  const fromEnv = process.env[envFallback]?.trim();
  if (fromEnv) return fromEnv;
  return defaultValue;
}

export async function runAction(): Promise<void> {
  const prPayload = github.context.payload.pull_request;
  if (!prPayload) {
    core.info("Not a pull_request event; skipping PR review.");
    return;
  }

  const token =
    readInput("github-token", "REVIEWBOT_GITHUB_TOKEN") ||
    process.env.GITHUB_TOKEN;
  if (!token) {
    core.setFailed("Missing github-token input or GITHUB_TOKEN environment variable.");
    return;
  }

  const configPath = readInput(
    "config-path",
    "REVIEWBOT_CONFIG_PATH",
    ".reviewbot.yml"
  );
  const sarifPaths = parseListInput(
    readInput("sarif-files", "REVIEWBOT_SARIF_FILES")
  );
  const sarifOutput = readInput("sarif-output", "REVIEWBOT_SARIF_OUTPUT");
  const postReview =
    readInput("post-review", "REVIEWBOT_POST_REVIEW", "true").toLowerCase() !==
    "false";
  const failOnRaw = readInput(
    "fail-on-severity",
    "REVIEWBOT_FAIL_ON_SEVERITY"
  ).toLowerCase();

  const { owner, repo } = github.context.repo;
  const pullNumber = prPayload.number;
  const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd();

  const octokit = new Octokit({ auth: token });
  const prData = await fetchPullRequestReviewData(octokit, {
    owner,
    repo,
    pullNumber,
  });

  const remoteProvider = new GitHubApiCodebaseProvider({
    octokit,
    owner,
    repo,
    baseSha: prData.baseSha,
    headSha: prData.headSha,
  });

  // On `pull_request_target` (which also fires for conflicting & fork PRs),
  // the workspace holds the trusted base branch, NOT the PR head — read PR
  // files strictly via the GitHub API instead of local disk.
  const isPullRequestTarget =
    github.context.eventName === "pull_request_target";
  const provider: CodebaseProvider = isPullRequestTarget
    ? remoteProvider
    : new HybridActionCodebaseProvider(
        new LocalFsCodebaseProvider({
          rootDir: workspaceDir,
          baseRef: prData.baseSha,
        }),
        remoteProvider
      );

  const repoFiles = await provider.listFiles();
  const hasCfg = repoFiles.length === 0 || repoFiles.includes(configPath);
  const rawCfgText = hasCfg ? await provider.readFile(configPath, "head") : null;
  const { config, warnings } = parseReviewBotConfig(rawCfgText, configPath);
  for (const w of warnings) core.warning(w);

  if (prData.isDraft && config.review.skipDrafts) {
    core.info(`PR #${pullNumber} is a draft and skipDrafts is enabled; skipping.`);
    return;
  }

  const sarifLogs: string[] = [];
  for (const sp of sarifPaths) {
    try {
      sarifLogs.push(await fs.readFile(path.resolve(workspaceDir, sp), "utf8"));
    } catch (err) {
      core.warning(
        `Could not read SARIF file '${sp}': ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const result = await runReviewPipeline({
    rawDiff: prData.rawDiff,
    provider,
    config,
    sarifLogs,
    existingFingerprints: prData.existingFingerprints,
    hasMergeConflict: prData.hasMergeConflict,
  });

  const totalFindings =
    result.inlineFindings.length + result.summaryFindings.length;
  core.setOutput("risk-level", result.risk.level);
  core.setOutput("risk-score", String(result.risk.score));
  core.setOutput("findings-count", String(totalFindings));
  core.setOutput("inline-count", String(result.inlineFindings.length));

  if (sarifOutput) {
    const outPath = path.resolve(workspaceDir, sarifOutput);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, formatSarifOutput(result), "utf8");
    core.info(`Wrote SARIF 2.1.0 report to ${outPath}`);
  }

  const summaryMd = formatSummaryComment(result, { commitSha: prData.headSha });
  await core.summary.addRaw(summaryMd, true).write();

  if (postReview) {
    const outcome = await publishPullRequestReview(octokit, {
      owner,
      repo,
      pullNumber,
      commitId: prData.headSha,
      result,
    });
    core.info(
      `Published review (event=${result.recommendedEvent}, inline=${outcome.postedInlineCount}, skipped=${outcome.skippedInlineCount}, summaryId=${outcome.summaryCommentId ?? "none"}).`
    );
  }

  if (failOnRaw) {
    const parsedSev = SeveritySchema.safeParse(failOnRaw);
    if (!parsedSev.success) {
      core.warning(`Ignoring invalid fail-on-severity '${failOnRaw}'.`);
    } else {
      const minRank = SEVERITY_RANK[parsedSev.data];
      const all = [...result.inlineFindings, ...result.summaryFindings];
      const breaching = all.filter((f) => SEVERITY_RANK[f.severity] >= minRank);
      if (breaching.length > 0) {
        core.setFailed(
          `Found ${breaching.length} finding(s) at or above '${parsedSev.data}' severity.`
        );
      }
    }
  }
}

runAction().catch((err) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
