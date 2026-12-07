import type { Severity } from "../types/config.js";
import type {
  Finding,
  ReviewResult,
  RiskLevel,
  WalkthroughEntry,
} from "../types/review.js";

export const SUMMARY_COMMENT_MARKER = "<!-- pr-review-bot:summary -->";
const FINGERPRINT_MARKER_RE = /<!--\s*pr-review-bot:fp:([a-f0-9]{16})\s*-->/g;

const SEVERITY_BADGE: Record<Severity, string> = {
  critical: "🔴 **CRITICAL**",
  high: "🟠 **HIGH**",
  medium: "🟡 **MEDIUM**",
  low: "🔵 **LOW**",
};

const RISK_BADGE: Record<RiskLevel, string> = {
  critical: "🔴 Critical",
  high: "🟠 High",
  medium: "🟡 Medium",
  low: "🟢 Low",
};

/**
 * Extracts previously posted finding fingerprints from existing GitHub review
 * comments so incremental `synchronize` runs avoid posting duplicate threads.
 */
export function extractExistingFingerprints(
  commentBodies: readonly string[]
): Set<string> {
  const out = new Set<string>();
  for (const body of commentBodies) {
    FINGERPRINT_MARKER_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FINGERPRINT_MARKER_RE.exec(body)) !== null) {
      if (match[1]) out.add(match[1]);
    }
  }
  return out;
}

/**
 * Renders a single inline GitHub pull request review comment with severity
 * badge, rule ID, optional 1-click GitHub ```suggestion block, and hidden
 * deduplication fingerprint.
 */
export function formatInlineCommentBody(finding: Finding): string {
  const lines: string[] = [
    `${SEVERITY_BADGE[finding.severity]} · \`${finding.ruleId}\` — **${finding.title}**`,
    "",
    finding.message,
  ];

  if (finding.suggestion) {
    lines.push(
      "",
      "```suggestion",
      finding.suggestion.replacement,
      "```"
    );
  }

  lines.push(
    "",
    `<sub>Suppress intentionally with \`// reviewbot-ignore-next-line ${finding.ruleId}\`</sub>`,
    `<!-- pr-review-bot:fp:${finding.fingerprint} -->`
  );

  return lines.join("\n");
}

function formatSymbolsCell(entry: WalkthroughEntry): string {
  if (entry.symbols.length === 0) return "_No structural symbol changes_";
  const parts = entry.symbols.slice(0, 6).map((s) => {
    const icon = s.change === "added" ? "+" : s.change === "removed" ? "-" : "~";
    const exp = s.exported ? " (export)" : "";
    return `\`${icon}${s.name}\`${exp}`;
  });
  if (entry.symbols.length > 6) {
    parts.push(`_+${entry.symbols.length - 6} more_`);
  }
  return parts.join(", ");
}

/**
 * Renders the sticky PR Walkthrough & Summary Markdown comment (with embedded
 * marker for idempotent updates across pushes).
 */
export function formatSummaryComment(
  result: ReviewResult,
  meta?: { commitSha?: string }
): string {
  const allFindings = [...result.inlineFindings, ...result.summaryFindings];
  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const f of allFindings) counts[f.severity] += 1;

  const lines: string[] = [
    SUMMARY_COMMENT_MARKER,
    "## Deterministic PR Review Summary",
    "",
    `| Risk Level | Score | Findings | Files Analyzed | Runtime | Mode |`,
    `| :--- | :---: | :--- | :---: | :---: | :--- |`,
    `| ${RISK_BADGE[result.risk.level]} | **${result.risk.score}/100** | 🔴 ${counts.critical} · 🟠 ${counts.high} · 🟡 ${counts.medium} · 🔵 ${counts.low} | ${result.stats.filesAnalyzed} (${result.stats.filesIgnored} ignored) | ${result.stats.durationMs}ms | Zero-Token AST |`,
    "",
  ];

  if (result.risk.reasons.length > 0) {
    lines.push(`**Risk drivers:** ${result.risk.reasons.join(" · ")}`, "");
  }

  // AST File & Symbol Walkthrough
  if (result.walkthrough.length > 0) {
    lines.push(
      "### File & Symbol Walkthrough",
      "",
      "| File | Change | Symbols Touched | Findings |",
      "| :--- | :---: | :--- | :---: |"
    );
    for (const entry of result.walkthrough.slice(0, 30)) {
      const sensitiveTag = entry.isSensitive ? " ⚠️" : "";
      const delta = `+${entry.additions} / -${entry.deletions}`;
      const fBadge =
        entry.findingCount === 0
          ? "✅ 0"
          : `${entry.findingCount} (${entry.highestSeverity})`;
      lines.push(
        `| \`${entry.path}\`${sensitiveTag} | ${entry.status} (${delta}) | ${formatSymbolsCell(entry)} | ${fBadge} |`
      );
    }
    if (result.walkthrough.length > 30) {
      lines.push(
        `| _+${result.walkthrough.length - 30} additional files_ | | | |`
      );
    }
    lines.push("");
  }

  // Summary-only / Out-of-diff / Overflow findings
  if (result.summaryFindings.length > 0) {
    lines.push("### Additional & PR-Level Findings", "");
    for (const f of result.summaryFindings) {
      const loc = f.startLine ? `\`${f.path}:${f.startLine}\`` : `\`${f.path}\``;
      lines.push(
        `- ${SEVERITY_BADGE[f.severity]} \`${f.ruleId}\` (${loc}): **${f.title}** — ${f.message}`
      );
    }
    lines.push("");
  } else if (allFindings.length === 0) {
    lines.push(
      "> ✅ **No issues detected** across security, correctness, architecture, test, and custom rules.",
      ""
    );
  }

  const shaNote = meta?.commitSha
    ? ` · Commit \`${meta.commitSha.slice(0, 7)}\``
    : "";
  lines.push(
    "<details>",
    "<summary>Review Telemetry (0 LLM tokens used)</summary>",
    "",
    `- Raw candidates: **${result.stats.rawFindingsCount}**`,
    `- Inline comments posted: **${result.stats.inlineCount}**`,
    `- Summary / PR-level findings: **${result.stats.summaryOnlyCount}** (overflow: ${result.stats.overflowCount})`,
    `- Suppressed via rules / inline ignore: **${result.stats.suppressedCount}**`,
    `- Deduplicated: **${result.stats.deduplicatedCount}**`,
    `- Review verdict: \`${result.recommendedEvent}\`${shaNote}`,
    "",
    "</details>"
  );

  return lines.join("\n");
}
