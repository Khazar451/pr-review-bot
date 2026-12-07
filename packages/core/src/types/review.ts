import type {
  FindingCategory,
  ReviewEvent,
  Severity,
} from "./config.js";
import type { HunkSide } from "./diff.js";

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

export interface CodeSuggestion {
  /** Exact replacement text for lines startLine..endLine on the RIGHT side */
  replacement: string;
  /** Short description of what the suggestion changes */
  description?: string;
}

export interface RawFinding {
  ruleId: string;
  category: FindingCategory;
  severity: Severity;
  /** Deterministic confidence between 0 and 1 */
  confidence: number;
  path: string;
  /** 1-based starting line; null/undefined for file-level or PR-level findings */
  startLine?: number;
  /** 1-based ending line; defaults to startLine if omitted */
  endLine?: number;
  /** Diff side (defaults to RIGHT) */
  side?: HunkSide;
  title: string;
  message: string;
  suggestion?: CodeSuggestion;
  /** Source analyzer name (e.g. "security", "correctness", "sarif:semgrep") */
  source: string;
}

export interface Finding extends RawFinding {
  /** Deterministic SHA-256 prefix fingerprint for deduplication & idempotent PR updates */
  fingerprint: string;
  side: HunkSide;
  /** True when the finding can be posted as a GitHub inline diff comment without 422 errors */
  isInlineAnchorable: boolean;
  /** Reason if demoted from inline to PR summary */
  demotionReason?: string;
}

export interface SuppressedFinding {
  finding: RawFinding;
  reason: string;
}

export interface WalkthroughSymbolChange {
  name: string;
  kind: "function" | "class" | "method" | "interface" | "type" | "variable";
  change: "added" | "modified" | "removed";
  exported: boolean;
  startLine?: number;
  endLine?: number;
  cyclomaticComplexity?: number;
}

export interface WalkthroughEntry {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  language: string;
  additions: number;
  deletions: number;
  symbols: WalkthroughSymbolChange[];
  findingCount: number;
  highestSeverity: Severity | null;
  isSensitive: boolean;
}

export type RiskLevel = "low" | "medium" | "high" | "critical";

export interface RiskAssessment {
  level: RiskLevel;
  score: number;
  reasons: string[];
}

export interface ReviewStats {
  filesAnalyzed: number;
  filesIgnored: number;
  totalAdditions: number;
  totalDeletions: number;
  rawFindingsCount: number;
  suppressedCount: number;
  deduplicatedCount: number;
  inlineCount: number;
  summaryOnlyCount: number;
  overflowCount: number;
  durationMs: number;
}

export interface ReviewResult {
  recommendedEvent: ReviewEvent;
  risk: RiskAssessment;
  walkthrough: WalkthroughEntry[];
  /** Findings validated against diff hunks and capped to maxInlineComments */
  inlineFindings: Finding[];
  /** Findings valid for the PR summary (PR-level, out-of-hunk, or overflow beyond cap) */
  summaryFindings: Finding[];
  /** Findings intentionally suppressed via inline comments or disabled rules */
  suppressedFindings: SuppressedFinding[];
  stats: ReviewStats;
}
