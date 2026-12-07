import type { Severity } from "../types/config.js";
import type { Finding, ReviewResult } from "../types/review.js";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
};

function colorSeverity(severity: Severity, useColor: boolean): string {
  const label = severity.toUpperCase().padEnd(8);
  if (!useColor) return `[${label.trim()}]`;
  switch (severity) {
    case "critical":
      return `${ANSI.bold}${ANSI.red}${label}${ANSI.reset}`;
    case "high":
      return `${ANSI.red}${label}${ANSI.reset}`;
    case "medium":
      return `${ANSI.yellow}${label}${ANSI.reset}`;
    case "low":
      return `${ANSI.blue}${label}${ANSI.reset}`;
  }
}

export function formatTerminalOutput(
  result: ReviewResult,
  options: { color?: boolean; verbose?: boolean } = {}
): string {
  const c = options.color ?? true;
  const bold = (s: string) => (c ? `${ANSI.bold}${s}${ANSI.reset}` : s);
  const dim = (s: string) => (c ? `${ANSI.dim}${s}${ANSI.reset}` : s);
  const cyan = (s: string) => (c ? `${ANSI.cyan}${s}${ANSI.reset}` : s);
  const green = (s: string) => (c ? `${ANSI.green}${s}${ANSI.reset}` : s);

  const lines: string[] = [];
  lines.push(
    bold("PR Review Bot (Zero-Token Deterministic AST Engine)"),
    dim(
      `Risk: ${result.risk.level.toUpperCase()} (${result.risk.score}/100) · ` +
        `Files: ${result.stats.filesAnalyzed} analyzed (${result.stats.filesIgnored} ignored) · ` +
        `+${result.stats.totalAdditions}/-${result.stats.totalDeletions} · ` +
        `${result.stats.durationMs}ms · 0 LLM tokens`
    ),
    ""
  );

  const allFindings: Finding[] = [
    ...result.inlineFindings,
    ...result.summaryFindings,
  ];

  if (allFindings.length === 0) {
    lines.push(green("✓ No issues found."));
  } else {
    for (const f of allFindings) {
      const loc = f.startLine
        ? `${f.path}:${f.startLine}${f.endLine && f.endLine !== f.startLine ? `-${f.endLine}` : ""}`
        : f.path;
      const scopeTag = f.isInlineAnchorable ? "" : dim(" [summary]");
      lines.push(
        `${colorSeverity(f.severity, c)} ${cyan(loc)} ${dim(`(${f.ruleId})`)}${scopeTag}`,
        `  ${bold(f.title)}`,
        `  ${f.message}`
      );
      if (f.suggestion) {
        lines.push(`  ${green("Suggested fix:")} ${f.suggestion.replacement || "<remove line>"}`);
      }
      lines.push("");
    }
  }

  if (options.verbose) {
    lines.push(bold("AST Symbol Walkthrough:"));
    for (const entry of result.walkthrough) {
      const syms =
        entry.symbols.length > 0
          ? entry.symbols.map((s) => `${s.change}:${s.name}`).join(", ")
          : "none";
      lines.push(
        `  - ${entry.path} (${entry.language}, +${entry.additions}/-${entry.deletions}) -> ${syms}`
      );
    }
    if (result.suppressedFindings.length > 0) {
      lines.push("", bold(`Suppressed (${result.suppressedFindings.length}):`));
      for (const s of result.suppressedFindings) {
        lines.push(
          `  - ${s.finding.ruleId} at ${s.finding.path}:${s.finding.startLine ?? "-"} (${s.reason})`
        );
      }
    }
  }

  return lines.join("\n");
}

export function formatJsonOutput(result: ReviewResult): string {
  return JSON.stringify(result, null, 2);
}
