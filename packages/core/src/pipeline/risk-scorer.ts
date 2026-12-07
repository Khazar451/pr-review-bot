import type { AnalyzedFileContext } from "../analyzers/types.js";
import { matchesAnyGlob } from "../diff/filter.js";
import type { ReviewBotConfig, Severity } from "../types/config.js";
import {
  SEVERITY_RANK,
  type Finding,
  type RiskAssessment,
  type RiskLevel,
  type WalkthroughEntry,
} from "../types/review.js";

/**
 * Builds an AST-driven file & symbol walkthrough table (zero LLM tokens).
 */
export function buildWalkthrough(
  files: readonly AnalyzedFileContext[],
  allFindings: readonly Finding[],
  config: ReviewBotConfig
): WalkthroughEntry[] {
  const findingsByPath = new Map<string, Finding[]>();
  for (const f of allFindings) {
    const list = findingsByPath.get(f.path) ?? [];
    list.push(f);
    findingsByPath.set(f.path, list);
  }

  return files.map((file) => {
    const fileFindings = findingsByPath.get(file.diff.path) ?? [];
    let highest: Severity | null = null;
    for (const f of fileFindings) {
      if (!highest || SEVERITY_RANK[f.severity] > SEVERITY_RANK[highest]) {
        highest = f.severity;
      }
    }

    return {
      path: file.diff.path,
      status: file.diff.status,
      language: file.language,
      additions: file.diff.additions,
      deletions: file.diff.deletions,
      symbols: file.symbolChanges,
      findingCount: fileFindings.length,
      highestSeverity: highest,
      isSensitive: matchesAnyGlob(file.diff.path, config.sensitivePaths),
    };
  });
}

/**
 * Computes a deterministic PR Risk Assessment (0–100 score + Low/Medium/High/Critical)
 * from security/correctness severity counts, breaking exports, sensitive paths,
 * and blast radius.
 */
export function computeRiskAssessment(
  allFindings: readonly Finding[],
  walkthrough: readonly WalkthroughEntry[],
  config: ReviewBotConfig
): RiskAssessment {
  let score = 0;
  const reasons: string[] = [];

  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };
  for (const f of allFindings) {
    counts[f.severity] += 1;
  }

  if (counts.critical > 0) {
    score += counts.critical * 35;
    reasons.push(`${counts.critical} critical finding(s)`);
  }
  if (counts.high > 0) {
    score += counts.high * 18;
    reasons.push(`${counts.high} high-severity finding(s)`);
  }
  if (counts.medium > 0) {
    score += counts.medium * 7;
    reasons.push(`${counts.medium} medium-severity finding(s)`);
  }
  if (counts.low > 0) {
    score += Math.min(12, counts.low * 2);
  }

  const sensitiveFiles = walkthrough.filter((w) => w.isSensitive);
  if (sensitiveFiles.length > 0) {
    score += 15;
    reasons.push(
      `Touches ${sensitiveFiles.length} sensitive path(s) (${sensitiveFiles
        .slice(0, 3)
        .map((f) => `\`${f.path}\``)
        .join(", ")})`
    );
  }

  const totalChangedLines = walkthrough.reduce(
    (sum, w) => sum + w.additions + w.deletions,
    0
  );
  if (totalChangedLines > config.thresholds.maxPrLines) {
    score += 10;
    reasons.push(`Large diff (${totalChangedLines} lines changed)`);
  }

  score = Math.min(100, score);

  let level: RiskLevel;
  if (counts.critical > 0 || score >= 70) {
    level = "critical";
  } else if (counts.high > 0 || score >= 40) {
    level = "high";
  } else if (score >= 15) {
    level = "medium";
  } else {
    level = "low";
  }

  if (reasons.length === 0) {
    reasons.push("No high-risk signals detected");
  }

  return { level, score, reasons };
}
