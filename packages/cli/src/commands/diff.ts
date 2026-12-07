import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  formatJsonOutput,
  formatSarifOutput,
  formatSummaryComment,
  formatTerminalOutput,
  LocalFsCodebaseProvider,
  parseReviewBotConfig,
  runReviewPipeline,
  SEVERITY_RANK,
  type ReviewResult,
  type Severity,
} from "@pr-review-bot/core";

const execFileAsync = promisify(execFile);

export type OutputFormat = "terminal" | "markdown" | "json" | "sarif";

export interface DiffCommandOptions {
  dir: string;
  staged: boolean;
  base?: string;
  diffFile?: string;
  configPath?: string;
  sarifFiles: string[];
  format: OutputFormat;
  failOn?: Severity;
  verbose: boolean;
  color: boolean;
}

export function renderResult(
  result: ReviewResult,
  format: OutputFormat,
  options: { color: boolean; verbose: boolean; commitSha?: string }
): string {
  switch (format) {
    case "json":
      return formatJsonOutput(result);
    case "sarif":
      return formatSarifOutput(result);
    case "markdown":
      return formatSummaryComment(result, { commitSha: options.commitSha });
    case "terminal":
    default:
      return formatTerminalOutput(result, {
        color: options.color,
        verbose: options.verbose,
      });
  }
}

export function shouldFailOnSeverity(
  result: ReviewResult,
  failOn?: Severity
): boolean {
  if (!failOn) return false;
  const threshold = SEVERITY_RANK[failOn];
  const all = [...result.inlineFindings, ...result.summaryFindings];
  return all.some((f) => SEVERITY_RANK[f.severity] >= threshold);
}

export async function readSarifFiles(paths: readonly string[]): Promise<string[]> {
  const logs: string[] = [];
  for (const p of paths) {
    const abs = path.resolve(p);
    const content = await fs.readFile(abs, "utf8");
    logs.push(content);
  }
  return logs;
}

export async function runDiffCommand(
  options: DiffCommandOptions
): Promise<{ output: string; exitCode: number; result: ReviewResult }> {
  const rootDir = path.resolve(options.dir);

  let rawDiff: string;
  let baseRef: string | undefined;

  if (options.diffFile) {
    rawDiff = await fs.readFile(path.resolve(options.diffFile), "utf8");
    baseRef = options.base;
  } else if (options.staged) {
    const { stdout } = await execFileAsync(
      "git",
      ["diff", "--cached", "--unified=3"],
      { cwd: rootDir, maxBuffer: 25 * 1024 * 1024 }
    );
    rawDiff = stdout;
    baseRef = "HEAD";
  } else if (options.base) {
    const { stdout } = await execFileAsync(
      "git",
      ["diff", "--unified=3", `${options.base}...HEAD`],
      { cwd: rootDir, maxBuffer: 25 * 1024 * 1024 }
    );
    rawDiff = stdout;
    baseRef = options.base;
  } else {
    const { stdout } = await execFileAsync(
      "git",
      ["diff", "--unified=3", "HEAD"],
      { cwd: rootDir, maxBuffer: 25 * 1024 * 1024 }
    );
    rawDiff = stdout;
    baseRef = "HEAD";
  }

  let explicitConfig;
  if (options.configPath) {
    const cfgText = await fs.readFile(path.resolve(options.configPath), "utf8");
    explicitConfig = parseReviewBotConfig(cfgText, options.configPath).config;
  }

  const sarifLogs = await readSarifFiles(options.sarifFiles);
  const provider = new LocalFsCodebaseProvider({ rootDir, baseRef });

  const result = await runReviewPipeline({
    rawDiff,
    provider,
    config: explicitConfig,
    configRef: "head",
    sarifLogs,
  });

  const output = renderResult(result, options.format, {
    color: options.color,
    verbose: options.verbose,
  });
  const exitCode = shouldFailOnSeverity(result, options.failOn) ? 1 : 0;

  return { output, exitCode, result };
}
