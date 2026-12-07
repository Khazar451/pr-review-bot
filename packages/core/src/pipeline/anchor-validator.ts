import { createHash } from "node:crypto";
import type { DiffHunkIndex } from "../diff/hunk-index.js";
import type { ReviewBotConfig } from "../types/config.js";
import {
  SEVERITY_RANK,
  type Finding,
  type RawFinding,
  type SuppressedFinding,
} from "../types/review.js";
import { isSuppressed, type SuppressionTable } from "./suppressions.js";

export function computeFindingFingerprint(finding: RawFinding): string {
  const payload = [
    finding.ruleId,
    finding.path,
    finding.side ?? "RIGHT",
    finding.startLine ?? 0,
    finding.endLine ?? finding.startLine ?? 0,
    finding.title.toLowerCase().trim(),
  ].join("|");
  return createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export interface ValidationPipelineOutput {
  inlineFindings: Finding[];
  summaryFindings: Finding[];
  suppressedFindings: SuppressedFinding[];
  deduplicatedCount: number;
  overflowCount: number;
}

/**
 * Deterministic Noise Filter, Deduplicator, and GitHub Diff-Hunk Anchor Validator.
 * Guarantees that every entry in `inlineFindings` is strictly inside a single
 * PR diff hunk and has a valid GitHub ```suggestion block (if present),
 * eliminating 422 Unprocessable Entity errors from `pulls.createReview`.
 */
export function validateAndPartitionFindings(
  rawFindings: readonly RawFinding[],
  hunkIndex: DiffHunkIndex,
  suppressionsByFile: ReadonlyMap<string, SuppressionTable>,
  config: ReviewBotConfig,
  existingFingerprints: ReadonlySet<string> = new Set()
): ValidationPipelineOutput {
  const disabledSet = new Set(config.disabledRules);
  const nonSuppressibleSet = new Set(config.review.nonSuppressibleRules);
  const minRank = SEVERITY_RANK[config.review.minSeverity];
  const suppressedFindings: SuppressedFinding[] = [];
  const seenKeys = new Set<string>();
  const validated: Finding[] = [];
  let deduplicatedCount = 0;

  for (const raw of rawFindings) {
    // 1. Disabled rule check
    if (disabledSet.has(raw.ruleId)) {
      suppressedFindings.push({
        finding: raw,
        reason: `Rule '${raw.ruleId}' is disabled in configuration`,
      });
      continue;
    }

    // 2. Inline suppression comment check (respecting base config policy)
    if (
      config.review.allowInlineSuppressions &&
      !nonSuppressibleSet.has(raw.ruleId)
    ) {
      const suppReason = isSuppressed(
        suppressionsByFile.get(raw.path),
        raw.ruleId,
        raw.startLine,
        raw.endLine
      );
      if (suppReason) {
        suppressedFindings.push({ finding: raw, reason: suppReason });
        continue;
      }
    }

    // 3. Minimum severity threshold
    if (SEVERITY_RANK[raw.severity] < minRank) {
      suppressedFindings.push({
        finding: raw,
        reason: `Below minSeverity threshold (${config.review.minSeverity})`,
      });
      continue;
    }

    // 4. For external SARIF findings, drop anything not touching a changed PR file
    if (raw.category === "sarif" && !hunkIndex.hasFile(raw.path)) {
      suppressedFindings.push({
        finding: raw,
        reason: `SARIF finding targets untouched file '${raw.path}'`,
      });
      continue;
    }

    const side = raw.side ?? "RIGHT";
    const startLine = raw.startLine;
    const endLine = raw.endLine ?? raw.startLine;
    const fingerprint = computeFindingFingerprint(raw);

    // 5. Deduplicate within this run AND against previously posted review threads
    const dedupeKey = `${raw.ruleId}|${raw.path}|${startLine ?? 0}|${endLine ?? 0}`;
    if (seenKeys.has(dedupeKey) || existingFingerprints.has(fingerprint)) {
      deduplicatedCount += 1;
      continue;
    }
    seenKeys.add(dedupeKey);

    // 6. Validate inline diff-hunk anchor
    let isInlineAnchorable = false;
    let demotionReason: string | undefined;
    let suggestion = config.review.enableSuggestions ? raw.suggestion : undefined;

    if (startLine !== undefined && endLine !== undefined) {
      const check = hunkIndex.isValidRange(raw.path, side, startLine, endLine);
      if (check.valid) {
        // For SARIF results, require touching an added line so legacy context lines don't spam
        if (
          raw.category === "sarif" &&
          side === "RIGHT" &&
          !hunkIndex.hasAnyAddedLineInRange(raw.path, startLine, endLine)
        ) {
          suppressedFindings.push({
            finding: raw,
            reason: `SARIF finding on unchanged line ${startLine}`,
          });
          continue;
        }
        isInlineAnchorable = true;
      } else {
        demotionReason = check.reason;
        suggestion = undefined;
      }
    } else {
      demotionReason = "File-level or PR-level finding";
      suggestion = undefined;
    }

    // 7. Sanitize suggestion block against exact hunk lines
    if (isInlineAnchorable && suggestion && startLine !== undefined && endLine !== undefined) {
      const sugCheck = hunkIndex.validateSuggestion(
        raw.path,
        side,
        startLine,
        endLine,
        suggestion.replacement
      );
      if (!sugCheck.valid) {
        suggestion = undefined;
      }
    }

    validated.push({
      ...raw,
      side,
      startLine,
      endLine,
      suggestion,
      fingerprint,
      isInlineAnchorable,
      demotionReason,
    });
  }

  // Deterministic ordering: highest severity -> highest confidence -> path -> startLine
  validated.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    return (a.startLine ?? 0) - (b.startLine ?? 0);
  });

  const inlineCandidates = validated.filter((f) => f.isInlineAnchorable);
  const summaryOnly = validated.filter((f) => !f.isInlineAnchorable);

  const cap = config.review.maxInlineComments;
  const inlineFindings = inlineCandidates.slice(0, cap);
  const overflow = inlineCandidates.slice(cap).map((f) => ({
    ...f,
    isInlineAnchorable: false,
    demotionReason: `Exceeded maxInlineComments cap (${cap})`,
  }));

  return {
    inlineFindings,
    summaryFindings: [...summaryOnly, ...overflow],
    suppressedFindings,
    deduplicatedCount,
    overflowCount: overflow.length,
  };
}
