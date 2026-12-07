import * as path from "node:path";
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

const HASH_COMMENT_EXTS = new Set([
  ".py",
  ".pyi",
  ".yml",
  ".yaml",
  ".sh",
  ".bash",
  ".zsh",
  ".rb",
  ".toml",
  ".pl",
  ".r",
  ".tf",
  ".ini",
]);

const HASH_COMMENT_BASENAMES = new Set(["dockerfile", "makefile", "gemfile", "rakefile"]);

const DASH_COMMENT_EXTS = new Set([".sql", ".lua", ".hs"]);
const BLOCK_COMMENT_EXTS = new Set([".css", ".scss", ".less"]);
const HTML_COMMENT_EXTS = new Set([".html", ".htm", ".xml", ".svg", ".md", ".vue"]);

/**
 * Formats a language-appropriate `reviewbot-ignore-next-line` hint matching
 * the target file's native comment syntax.
 */
export function formatSuppressionHint(
  filePath: string,
  ruleIds: readonly string[]
): string {
  const ext = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath).toLowerCase();
  const rulesText = ruleIds.join(", ");

  if (HASH_COMMENT_EXTS.has(ext) || HASH_COMMENT_BASENAMES.has(base)) {
    return `# reviewbot-ignore-next-line ${rulesText}`;
  }
  if (DASH_COMMENT_EXTS.has(ext)) {
    return `-- reviewbot-ignore-next-line ${rulesText}`;
  }
  if (BLOCK_COMMENT_EXTS.has(ext)) {
    return `/* reviewbot-ignore-next-line ${rulesText} */`;
  }
  if (HTML_COMMENT_EXTS.has(ext)) {
    return `<!-- reviewbot-ignore-next-line ${rulesText} -->`;
  }
  return `// reviewbot-ignore-next-line ${rulesText}`;
}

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
 * badge, rule ID, optional 1-click GitHub ```suggestion block, language-aware
 * suppression hint, and hidden deduplication fingerprint.
 */
export function formatInlineCommentBody(finding: Finding): string {
  return formatGroupedInlineCommentBody([finding]);
}

/**
 * Renders one or more findings sharing the exact same `(path, side, startLine, endLine)`
 * as a single consolidated GitHub review comment so stacked threads never appear
 * on the same line.
 */
export function formatGroupedInlineCommentBody(
  findings: readonly Finding[]
): string {
  if (findings.length === 0) return "";

  const first = findings[0]!;
  const sections: string[] = [];
  const withSuggestions = findings.filter((f) => f.suggestion !== undefined);
  const canRenderSingleSuggestion = withSuggestions.length === 1;

  for (const finding of findings) {
    const part: string[] = [
      `${SEVERITY_BADGE[finding.severity]} · \`${finding.ruleId}\` — **${finding.title}**`,
      "",
      finding.message,
    ];
    if (canRenderSingleSuggestion && finding.suggestion) {
      part.push("", "```suggestion", finding.suggestion.replacement, "```");
    }
    sections.push(part.join("\n"));
  }

  const uniqueRuleIds = Array.from(new Set(findings.map((f) => f.ruleId)));
  const hint = formatSuppressionHint(first.path, uniqueRuleIds);
  const fpMarkers = findings.map((f) => `<!-- pr-review-bot:fp:${f.fingerprint} -->`);

  return [
    sections.join("\n\n---\n\n"),
    "",
    `<sub>Suppress intentionally with \`${hint}\`</sub>`,
    ...fpMarkers,
  ].join("\n");
}

function formatVisibilitySuffix(language: string, exported: boolean): string {
  if (!exported) return "";
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
      return " (export)";
    case "rust":
      return " (pub)";
    case "java":
      return " (public)";
    default:
      // In Python and Go, module/package visibility is convention-based rather than an `export` keyword
      return "";
  }
}

function formatSymbolsCell(entry: WalkthroughEntry): string {
  if (entry.symbols.length === 0) return "_No structural symbol changes_";
  const parts = entry.symbols.slice(0, 6).map((s) => {
    const icon = s.change === "added" ? "+" : s.change === "removed" ? "-" : "~";
    const vis = formatVisibilitySuffix(entry.language, s.exported);
    return `\`${icon}${s.name}\`${vis}`;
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
    `- Inline findings: **${result.stats.inlineCount}**`,
    `- Summary / PR-level findings: **${result.stats.summaryOnlyCount}** (overflow: ${result.stats.overflowCount})`,
    `- Suppressed via rules / inline ignore: **${result.stats.suppressedCount}**`,
    `- Deduplicated: **${result.stats.deduplicatedCount}**`,
    `- Review verdict: \`${result.recommendedEvent}\`${shaNote}`,
    "",
    "</details>"
  );

  return lines.join("\n");
}
