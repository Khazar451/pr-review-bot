import type { AstEngine } from "../context/ast-engine.js";
import type { DiffHunkIndex } from "../diff/hunk-index.js";
import type { ReviewBotConfig } from "../types/config.js";
import type {
  AstFileAnalysis,
  BreakingExportChange,
  CodebaseProvider,
  SupportedLanguage,
} from "../types/context.js";
import type { ParsedDiff, ParsedFileDiff } from "../types/diff.js";
import type { RawFinding, WalkthroughSymbolChange } from "../types/review.js";

export interface AnalyzedFileContext {
  diff: ParsedFileDiff;
  language: SupportedLanguage;
  headContent: string | null;
  baseContent: string | null;
  headAst: AstFileAnalysis | null;
  baseAst: AstFileAnalysis | null;
  symbolChanges: WalkthroughSymbolChange[];
  breakingExports: BreakingExportChange[];
  addedLineNumbers: Set<number>;
  isTestFile: boolean;
}

export interface AnalyzerContext {
  config: ReviewBotConfig;
  rawDiff: ParsedDiff;
  files: AnalyzedFileContext[];
  hunkIndex: DiffHunkIndex;
  astEngine: AstEngine;
  provider: CodebaseProvider;
  /** All repo-relative file paths at head (from provider.listFiles()) */
  repoFiles: string[];
  /** Unfiltered list of all paths touched in the PR (includes lockfiles) */
  allChangedPaths: string[];
}

export type AnalyzerFn = (ctx: AnalyzerContext) => Promise<RawFinding[]> | RawFinding[];

const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:__tests__|tests?|spec|specs)\//i,
  /\.(?:test|spec)\.[jt]sx?$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /_test\.(?:go|py|rs)$/i,
  /Test\.java$/,
];

export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return TEST_FILE_PATTERNS.some((re) => re.test(normalized));
}
