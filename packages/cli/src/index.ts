#!/usr/bin/env node
import { parseArgs } from "node:util";
import { SeveritySchema, type Severity } from "@pr-review-bot/core";
import { runDiffCommand, type OutputFormat } from "./commands/diff.js";
import { runPrCommand } from "./commands/pr.js";

const HELP_TEXT = `pr-review — Zero-token deterministic AST, security, and rule-based PR review bot

Usage:
  pr-review diff [options]               Review local git diff or patch file
  pr-review pr <owner/repo#num> [opts]   Review a GitHub Pull Request

Options:
  --dir <path>           Repository directory for 'diff' (default: ".")
  --staged               Review staged changes (git diff --cached)
  --base <ref>           Compare HEAD against base ref (e.g. main, origin/main)
  --diff-file <path>     Review a unified diff/patch file directly
  --config <path>        Path to .reviewbot.yml config file
  --sarif <path>         Import external SARIF 2.1.0 file (repeatable)
  --format <fmt>         Output format: terminal | markdown | json | sarif (default: terminal)
  --fail-on <severity>   Exit with code 1 if any finding >= critical|high|medium|low
  --post                 Publish non-blocking COMMENT review to GitHub PR ('pr' command)
  --token <token>        GitHub token override (defaults to GITHUB_TOKEN env var)
  --verbose              Include AST symbol walkthrough & suppressed findings
  --no-color             Disable ANSI colors in terminal output
  -h, --help             Show this help message
`;

function parseOutputFormat(raw: string | undefined): OutputFormat {
  if (!raw || raw === "terminal") return "terminal";
  if (raw === "markdown" || raw === "json" || raw === "sarif") return raw;
  throw new Error(
    `Invalid --format '${raw}'. Expected: terminal, markdown, json, or sarif.`
  );
}

function parseSeverity(raw: string | undefined): Severity | undefined {
  if (!raw) return undefined;
  const parsed = SeveritySchema.safeParse(raw.toLowerCase());
  if (!parsed.success) {
    throw new Error(
      `Invalid --fail-on '${raw}'. Expected: critical, high, medium, or low.`
    );
  }
  return parsed.data;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const command = argv[0];
  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    options: {
      dir: { type: "string", default: "." },
      staged: { type: "boolean", default: false },
      base: { type: "string" },
      "diff-file": { type: "string" },
      config: { type: "string" },
      sarif: { type: "string", multiple: true, default: [] },
      format: { type: "string", default: "terminal" },
      "fail-on": { type: "string" },
      post: { type: "boolean", default: false },
      token: { type: "string" },
      verbose: { type: "boolean", default: false },
      "no-color": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const format = parseOutputFormat(values.format);
  const failOn = parseSeverity(values["fail-on"]);
  const color = !values["no-color"] && Boolean(process.stdout.isTTY);

  if (command === "diff") {
    const res = await runDiffCommand({
      dir: values.dir ?? ".",
      staged: Boolean(values.staged),
      base: values.base,
      diffFile: values["diff-file"],
      configPath: values.config,
      sarifFiles: values.sarif ?? [],
      format,
      failOn,
      verbose: Boolean(values.verbose),
      color,
    });
    process.stdout.write(`${res.output}\n`);
    process.exitCode = res.exitCode;
    return;
  }

  if (command === "pr") {
    const target = positionals[0];
    if (!target) {
      throw new Error("Missing PR target. Usage: pr-review pr owner/repo#123");
    }
    const res = await runPrCommand({
      target,
      token: values.token,
      post: Boolean(values.post),
      configPath: values.config,
      sarifFiles: values.sarif ?? [],
      format,
      failOn,
      verbose: Boolean(values.verbose),
      color,
    });
    process.stdout.write(`${res.output}\n`);
    process.exitCode = res.exitCode;
    return;
  }

  throw new Error(`Unknown command '${command}'. Run 'pr-review --help' for usage.`);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exitCode = 2;
});
