import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Octokit } from "@octokit/rest";
import {
  fetchPullRequestReviewData,
  GitHubApiCodebaseProvider,
  parseReviewBotConfig,
  publishPullRequestReview,
  runReviewPipeline,
  type ReviewResult,
  type Severity,
} from "@pr-review-bot/core";
import {
  readSarifFiles,
  renderResult,
  shouldFailOnSeverity,
  type OutputFormat,
} from "./diff.js";

export interface PrCommandOptions {
  target: string;
  token?: string;
  post: boolean;
  configPath?: string;
  sarifFiles: string[];
  format: OutputFormat;
  failOn?: Severity;
  verbose: boolean;
  color: boolean;
}

export function parsePrTarget(
  target: string
): { owner: string; repo: string; pullNumber: number } | null {
  // Supports "owner/repo#123" or full GitHub URL "https://github.com/owner/repo/pull/123"
  const shortMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(
    target.trim()
  );
  if (shortMatch?.[1] && shortMatch[2] && shortMatch[3]) {
    return {
      owner: shortMatch[1],
      repo: shortMatch[2],
      pullNumber: Number.parseInt(shortMatch[3], 10),
    };
  }
  const urlMatch =
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/.exec(
      target.trim()
    );
  if (urlMatch?.[1] && urlMatch[2] && urlMatch[3]) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      pullNumber: Number.parseInt(urlMatch[3], 10),
    };
  }
  return null;
}

export async function runPrCommand(
  options: PrCommandOptions
): Promise<{ output: string; exitCode: number; result: ReviewResult }> {
  const ref = parsePrTarget(options.target);
  if (!ref) {
    throw new Error(
      `Invalid PR target '${options.target}'. Expected format: owner/repo#123 or https://github.com/owner/repo/pull/123`
    );
  }

  const token = options.token ?? process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error(
      "Missing GitHub token. Set GITHUB_TOKEN or pass --token <token>."
    );
  }

  const octokit = new Octokit({ auth: token });
  const prData = await fetchPullRequestReviewData(octokit, ref);

  let explicitConfig;
  if (options.configPath) {
    const cfgText = await fs.readFile(path.resolve(options.configPath), "utf8");
    explicitConfig = parseReviewBotConfig(cfgText, options.configPath).config;
  }

  const sarifLogs = await readSarifFiles(options.sarifFiles);
  const provider = new GitHubApiCodebaseProvider({
    octokit,
    owner: ref.owner,
    repo: ref.repo,
    baseSha: prData.baseSha,
    headSha: prData.headSha,
  });

  const result = await runReviewPipeline({
    rawDiff: prData.rawDiff,
    provider,
    config: explicitConfig,
    sarifLogs,
    existingFingerprints: prData.existingFingerprints,
    hasMergeConflict: prData.hasMergeConflict,
  });

  if (options.post) {
    await publishPullRequestReview(octokit, {
      owner: ref.owner,
      repo: ref.repo,
      pullNumber: ref.pullNumber,
      commitId: prData.headSha,
      result,
    });
  }

  const output = renderResult(result, options.format, {
    color: options.color,
    verbose: options.verbose,
    commitSha: prData.headSha,
  });
  const exitCode = shouldFailOnSeverity(result, options.failOn) ? 1 : 0;

  return { output, exitCode, result };
}
