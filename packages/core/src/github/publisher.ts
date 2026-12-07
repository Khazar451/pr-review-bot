import type { Octokit } from "@octokit/rest";
import {
  extractExistingFingerprints,
  formatGroupedInlineCommentBody,
  formatInlineCommentBody,
  formatSummaryComment,
  SUMMARY_COMMENT_MARKER,
} from "../formatters/github-markdown.js";
import type { Finding, ReviewResult } from "../types/review.js";

export interface PullRequestRef {
  owner: string;
  repo: string;
  pullNumber: number;
}

export interface PullRequestReviewData {
  baseSha: string;
  headSha: string;
  isDraft: boolean;
  hasMergeConflict: boolean;
  title: string;
  rawDiff: string;
  existingFingerprints: Set<string>;
}

type RestOctokit = Pick<Octokit, "rest">;

/**
 * Fetches PR metadata, raw unified diff, and fingerprints of previously posted
 * bot review comments to support idempotent incremental reviews.
 */
export async function fetchPullRequestReviewData(
  octokit: RestOctokit,
  ref: PullRequestRef
): Promise<PullRequestReviewData> {
  const [{ data: initialPr }, diffResp, existingReviewComments] =
    await Promise.all([
      octokit.rest.pulls.get({
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pullNumber,
      }),
      octokit.rest.pulls.get({
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pullNumber,
        mediaType: { format: "diff" },
      }),
      octokit.rest.pulls
        .listReviewComments({
          owner: ref.owner,
          repo: ref.repo,
          pull_number: ref.pullNumber,
          per_page: 100,
        })
        .then((r) => r.data)
        .catch(() => []),
    ]);

  let pr = initialPr;
  // GitHub computes `mergeable` asynchronously on newly opened/updated PRs
  if (pr.mergeable === null && pr.state === "open") {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const refreshed = await octokit.rest.pulls
      .get({
        owner: ref.owner,
        repo: ref.repo,
        pull_number: ref.pullNumber,
      })
      .then((r) => r.data)
      .catch(() => pr);
    pr = refreshed;
  }

  const rawDiff =
    typeof diffResp.data === "string"
      ? diffResp.data
      : String(diffResp.data ?? "");

  const existingFingerprints = extractExistingFingerprints(
    existingReviewComments.map((c) => c.body ?? "")
  );

  const hasMergeConflict =
    pr.mergeable === false || pr.mergeable_state === "dirty";

  return {
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
    isDraft: Boolean(pr.draft),
    hasMergeConflict,
    title: pr.title,
    rawDiff,
    existingFingerprints,
  };
}

export interface GitHubReviewCommentPayload {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  start_line?: number;
  start_side?: "LEFT" | "RIGHT";
  body: string;
}

/**
 * Converts a validated inline Finding into the exact GitHub REST API payload
 * expected by `POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews`.
 */
export function toGitHubReviewComment(
  finding: Finding
): GitHubReviewCommentPayload | null {
  if (!finding.isInlineAnchorable || finding.startLine === undefined) {
    return null;
  }
  const startLine = finding.startLine;
  const endLine = finding.endLine ?? startLine;
  const side = finding.side;

  const payload: GitHubReviewCommentPayload = {
    path: finding.path,
    line: endLine,
    side,
    body: formatInlineCommentBody(finding),
  };

  if (endLine > startLine) {
    payload.start_line = startLine;
    payload.start_side = side;
  }

  return payload;
}

/**
 * Converts validated inline findings into GitHub review comment payloads,
 * merging multiple findings that target the exact same `(path, side, startLine, endLine)`
 * into one single comment thread to avoid stacked duplicate comments on the same line.
 */
export function toGitHubReviewComments(
  findings: readonly Finding[]
): GitHubReviewCommentPayload[] {
  const grouped = new Map<string, Finding[]>();
  for (const f of findings) {
    if (!f.isInlineAnchorable || f.startLine === undefined) continue;
    const endLine = f.endLine ?? f.startLine;
    const key = `${f.path}|${f.side}|${f.startLine}|${endLine}`;
    const list = grouped.get(key) ?? [];
    list.push(f);
    grouped.set(key, list);
  }

  const payloads: GitHubReviewCommentPayload[] = [];
  for (const group of grouped.values()) {
    const first = group[0]!;
    const startLine = first.startLine!;
    const endLine = first.endLine ?? startLine;
    const side = first.side;
    const payload: GitHubReviewCommentPayload = {
      path: first.path,
      line: endLine,
      side,
      body: formatGroupedInlineCommentBody(group),
    };
    if (endLine > startLine) {
      payload.start_line = startLine;
      payload.start_side = side;
    }
    payloads.push(payload);
  }

  return payloads;
}

export interface PublishReviewOptions extends PullRequestRef {
  commitId: string;
  result: ReviewResult;
  /** Upsert the sticky PR walkthrough summary comment (default true) */
  updateSummary?: boolean;
}

export interface PublishReviewOutcome {
  summaryCommentId: number | null;
  reviewId: number | null;
  postedInlineCount: number;
  skippedInlineCount: number;
}

/**
 * Publishes a review to GitHub:
 * 1. Upserts the sticky summary walkthrough comment (`<!-- pr-review-bot:summary -->`)
 * 2. Posts validated inline comments (merged per line range) via a single atomic
 *    `pulls.createReview` (defaults to non-blocking `COMMENT`). Falls back gracefully
 *    if GitHub rejects an individual line due to concurrent pushes.
 */
export async function publishPullRequestReview(
  octokit: RestOctokit,
  options: PublishReviewOptions
): Promise<PublishReviewOutcome> {
  const { owner, repo, pullNumber, commitId, result } = options;
  const updateSummary = options.updateSummary ?? true;

  let summaryCommentId: number | null = null;
  if (updateSummary) {
    const summaryBody = formatSummaryComment(result, { commitSha: commitId });
    const { data: issueComments } = await octokit.rest.issues.listComments({
      owner,
      repo,
      issue_number: pullNumber,
      per_page: 100,
    });
    const existing = issueComments.find((c) =>
      (c.body ?? "").includes(SUMMARY_COMMENT_MARKER)
    );

    if (existing) {
      const updated = await octokit.rest.issues.updateComment({
        owner,
        repo,
        comment_id: existing.id,
        body: summaryBody,
      });
      summaryCommentId = updated.data.id;
    } else {
      const created = await octokit.rest.issues.createComment({
        owner,
        repo,
        issue_number: pullNumber,
        body: summaryBody,
      });
      summaryCommentId = created.data.id;
    }
  }

  const comments = toGitHubReviewComments(result.inlineFindings);

  if (comments.length === 0) {
    return {
      summaryCommentId,
      reviewId: null,
      postedInlineCount: 0,
      skippedInlineCount: 0,
    };
  }

  const reviewBody = `Found **${comments.length}** inline finding(s) (Risk: **${result.risk.level.toUpperCase()}**, ${result.risk.score}/100). See the summary comment for the full AST walkthrough.`;

  try {
    const review = await octokit.rest.pulls.createReview({
      owner,
      repo,
      pull_number: pullNumber,
      commit_id: commitId,
      event: result.recommendedEvent,
      body: reviewBody,
      comments,
    });
    return {
      summaryCommentId,
      reviewId: review.data.id,
      postedInlineCount: comments.length,
      skippedInlineCount: 0,
    };
  } catch {
    // Graceful fallback: attempt individual inline comments so one stale hunk
    // never discards valid findings
    let posted = 0;
    let skipped = 0;
    for (const comment of comments) {
      try {
        await octokit.rest.pulls.createReviewComment({
          owner,
          repo,
          pull_number: pullNumber,
          commit_id: commitId,
          path: comment.path,
          line: comment.line,
          side: comment.side,
          ...(comment.start_line !== undefined
            ? {
                start_line: comment.start_line,
                start_side: comment.start_side,
              }
            : {}),
          body: comment.body,
        });
        posted += 1;
      } catch {
        skipped += 1;
      }
    }
    return {
      summaryCommentId,
      reviewId: null,
      postedInlineCount: posted,
      skippedInlineCount: skipped,
    };
  }
}
