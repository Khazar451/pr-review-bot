import { runArchitectureAnalyzer } from "../analyzers/architecture.js";
import { runCorrectnessAnalyzer } from "../analyzers/correctness.js";
import { runCustomRulesAnalyzer } from "../analyzers/custom-rules.js";
import { parseSarifFindings } from "../analyzers/sarif.js";
import { runSecurityAnalyzer } from "../analyzers/security.js";
import { runTestsAnalyzer } from "../analyzers/tests.js";
import {
  isTestFilePath,
  type AnalyzedFileContext,
  type AnalyzerContext,
} from "../analyzers/types.js";
import {
  detectLanguage,
  getDefaultAstEngine,
  type AstEngine,
} from "../context/ast-engine.js";
import { parseReviewBotConfig } from "../context/config-loader.js";
import { CachedCodebaseProvider } from "../context/provider.js";
import { computeSymbolDiff } from "../context/symbol-diff.js";
import { filterDiffFiles } from "../diff/filter.js";
import { DiffHunkIndex } from "../diff/hunk-index.js";
import { parseUnifiedDiff } from "../diff/parser.js";
import type { ReviewBotConfig, ReviewEvent } from "../types/config.js";
import type { CodebaseProvider } from "../types/context.js";
import type { RawFinding, ReviewResult } from "../types/review.js";
import { validateAndPartitionFindings } from "./anchor-validator.js";
import { buildWalkthrough, computeRiskAssessment } from "./risk-scorer.js";
import { parseSuppressions, type SuppressionTable } from "./suppressions.js";

export interface ReviewPipelineOptions {
  /** Raw unified diff string (e.g., from git diff or GitHub PR diff API) */
  rawDiff: string;
  /** Codebase provider for reading base/head files and listing repo paths */
  provider: CodebaseProvider;
  /** Optional explicit config override; if omitted, loads `.reviewbot.yml` from provider */
  config?: ReviewBotConfig;
  /**
   * Which revision to read `.reviewbot.yml` from when `config` is omitted.
   * Defaults to `"base"` so PR authors cannot weaken or disable rules on their own PR.
   */
  configRef?: "base" | "head";
  /** Optional custom path to `.reviewbot.yml` inside repo */
  configPath?: string;
  /** Optional SARIF 2.1.0 JSON payloads from external linters/SAST tools */
  sarifLogs?: string[];
  /** Optional fingerprints of already-posted bot comments to prevent duplicates */
  existingFingerprints?: ReadonlySet<string>;
  /** Set true when GitHub reports merge conflicts against the base branch */
  hasMergeConflict?: boolean;
  /** Optional AstEngine instance (defaults to shared lazy WASM engine) */
  astEngine?: AstEngine;
}

/**
 * Runs the complete zero-token, 100% deterministic PR Review pipeline:
 * 1. Parse unified diff & build exact hunk coordinate index
 * 2. Load `.reviewbot.yml` from trusted base ref & filter ignored/binary files
 * 3. Parse base & head files via WebAssembly Tree-sitter AST engine
 * 4. Execute all enabled deterministic analyzers + SARIF ingestion in parallel
 * 5. Apply inline suppressions, deduplication, hunk-anchor validation & noise cap
 * 6. Compute deterministic PR Risk Assessment & AST Symbol Walkthrough
 */
export async function runReviewPipeline(
  options: ReviewPipelineOptions
): Promise<ReviewResult> {
  const startedAt = performance.now();
  const cachedProvider =
    options.provider instanceof CachedCodebaseProvider
      ? options.provider
      : new CachedCodebaseProvider(options.provider);
  const astEngine = options.astEngine ?? getDefaultAstEngine();
  const configRef = options.configRef ?? "base";

  const repoFiles = await cachedProvider.listFiles();
  const repoFileSet = new Set(repoFiles);

  // 1. Load configuration (explicit override or repo `.reviewbot.yml` from trusted base ref)
  const cfgPath = options.configPath ?? ".reviewbot.yml";
  let config: ReviewBotConfig;
  if (options.config) {
    config = options.config;
  } else {
    let yamlText: string | null = null;
    if (
      configRef === "base" ||
      repoFileSet.size === 0 ||
      repoFileSet.has(cfgPath)
    ) {
      yamlText = await cachedProvider.readFile(cfgPath, configRef);
    }
    if (
      yamlText === null &&
      cfgPath === ".reviewbot.yml" &&
      (configRef === "base" ||
        repoFileSet.size === 0 ||
        repoFileSet.has(".reviewbot.yaml"))
    ) {
      yamlText = await cachedProvider.readFile(".reviewbot.yaml", configRef);
    }
    config = parseReviewBotConfig(yamlText, cfgPath).config;
  }

  // 2. Parse diff, index hunks, and filter ignored files
  const parsedDiff = parseUnifiedDiff(options.rawDiff);
  const hunkIndex = new DiffHunkIndex(parsedDiff);
  const allChangedPaths = parsedDiff.files.map((f) => f.path);
  const { included, ignored } = filterDiffFiles(parsedDiff.files, config.ignore);

  // 3. Build per-file AST + base/head symbol diff context in parallel
  const analyzedFiles = await Promise.all(
    included.map(async (fileDiff): Promise<AnalyzedFileContext> => {
      const language = detectLanguage(fileDiff.path);
      const [headContent, baseContent] = await Promise.all([
        fileDiff.status === "deleted"
          ? Promise.resolve(null)
          : cachedProvider.readFile(fileDiff.path, "head"),
        fileDiff.status === "added"
          ? Promise.resolve(null)
          : cachedProvider.readFile(fileDiff.oldPath ?? fileDiff.path, "base"),
      ]);

      const [headAst, baseAst] = await Promise.all([
        headContent !== null
          ? astEngine.analyzeFile(fileDiff.path, headContent)
          : Promise.resolve(null),
        baseContent !== null
          ? astEngine.analyzeFile(fileDiff.oldPath ?? fileDiff.path, baseContent)
          : Promise.resolve(null),
      ]);

      const { changes, breakingExports } = computeSymbolDiff(
        fileDiff,
        hunkIndex,
        baseAst,
        headAst
      );

      return {
        diff: fileDiff,
        language,
        headContent,
        baseContent,
        headAst,
        baseAst,
        symbolChanges: changes,
        breakingExports,
        addedLineNumbers: new Set(hunkIndex.getAddedLines(fileDiff.path)),
        isTestFile: isTestFilePath(fileDiff.path),
      };
    })
  );

  // Parse inline `reviewbot-ignore` suppressions per file and flag malformed directives
  const suppressionsByFile = new Map<string, SuppressionTable>();
  const suppressionWarningFindings: RawFinding[] = [];
  for (const f of analyzedFiles) {
    if (!f.headContent) continue;
    const table = parseSuppressions(f.headContent);
    suppressionsByFile.set(f.diff.path, table);
    for (const w of table.warnings) {
      if (!f.addedLineNumbers.has(w.line)) continue;
      suppressionWarningFindings.push({
        ruleId: "config/invalid-suppression",
        category: "custom",
        severity: "low",
        confidence: 0.95,
        path: f.diff.path,
        startLine: w.line,
        endLine: w.line,
        side: "RIGHT",
        title: "Malformed `reviewbot-ignore` directive",
        message: w.reason,
        source: "suppressions",
      });
    }
  }

  // Flag PRs that modify `.reviewbot.yml` when enforcing base-branch config
  const configModifiedFindings: RawFinding[] = [];
  if (configRef === "base") {
    const modifiedCfg = allChangedPaths.find(
      (p) => p === cfgPath || p === ".reviewbot.yml" || p === ".reviewbot.yaml"
    );
    if (modifiedCfg) {
      configModifiedFindings.push({
        ruleId: "config/reviewbot-modified",
        category: "architecture",
        severity: "low",
        confidence: 1,
        path: modifiedCfg,
        title: `Review bot configuration \`${modifiedCfg}\` modified in this PR`,
        message:
          "To prevent self-silencing, this review used the trusted **base branch** configuration. Review changes to `.reviewbot.yml` carefully before merging.",
        source: "config",
      });
    }
  }

  // 4. Run all deterministic analyzers in parallel
  const analyzerCtx: AnalyzerContext = {
    config,
    rawDiff: parsedDiff,
    files: analyzedFiles,
    hunkIndex,
    astEngine,
    provider: cachedProvider,
    repoFiles,
    allChangedPaths,
  };

  const [secFindings, bugFindings, archFindings, testFindings, customFindings] =
    await Promise.all([
      Promise.resolve(runSecurityAnalyzer(analyzerCtx)),
      runCorrectnessAnalyzer(analyzerCtx),
      Promise.resolve(runArchitectureAnalyzer(analyzerCtx)),
      runTestsAnalyzer(analyzerCtx),
      runCustomRulesAnalyzer(analyzerCtx),
    ]);

  const sarifFindings: RawFinding[] = [];
  for (const sarifJson of options.sarifLogs ?? []) {
    const parsed = parseSarifFindings(sarifJson);
    sarifFindings.push(...parsed.findings);
  }

  const mergeConflictFindings: RawFinding[] = options.hasMergeConflict
    ? [
        {
          ruleId: "git/merge-conflict",
          category: "correctness",
          severity: "critical",
          confidence: 1,
          path: allChangedPaths[0] ?? "(pull-request)",
          title: "Pull request has Git merge conflicts with the base branch",
          message:
            "This branch cannot be cleanly merged into the base branch (`mergeable_state: dirty`). Rebase or merge the base branch and resolve conflicts before merging.",
          source: "git",
        },
      ]
    : [];

  const rawFindings: RawFinding[] = [
    ...mergeConflictFindings,
    ...configModifiedFindings,
    ...suppressionWarningFindings,
    ...secFindings,
    ...bugFindings,
    ...archFindings,
    ...testFindings,
    ...customFindings,
    ...sarifFindings,
  ];

  // 5. Filter suppressions, deduplicate, validate diff hunk anchors, cap noise
  const validation = validateAndPartitionFindings(
    rawFindings,
    hunkIndex,
    suppressionsByFile,
    config,
    options.existingFingerprints
  );

  const allActiveFindings = [
    ...validation.inlineFindings,
    ...validation.summaryFindings,
  ];

  // 6. Build deterministic AST walkthrough & PR Risk Assessment
  const walkthrough = buildWalkthrough(analyzedFiles, allActiveFindings, config);
  const risk = computeRiskAssessment(allActiveFindings, walkthrough, config);

  // Non-blocking COMMENT by default; only REQUEST_CHANGES if explicitly enabled
  const hasCritical = allActiveFindings.some((f) => f.severity === "critical");
  let recommendedEvent: ReviewEvent = config.review.event;
  if (config.review.requestChangesOnCritical && hasCritical) {
    recommendedEvent = "REQUEST_CHANGES";
  }

  const durationMs = Math.max(1, Math.round(performance.now() - startedAt));

  return {
    recommendedEvent,
    risk,
    walkthrough,
    inlineFindings: validation.inlineFindings,
    summaryFindings: validation.summaryFindings,
    suppressedFindings: validation.suppressedFindings,
    stats: {
      filesAnalyzed: analyzedFiles.length,
      filesIgnored: ignored.length,
      totalAdditions: parsedDiff.totalAdditions,
      totalDeletions: parsedDiff.totalDeletions,
      rawFindingsCount: rawFindings.length,
      suppressedCount: validation.suppressedFindings.length,
      deduplicatedCount: validation.deduplicatedCount,
      inlineCount: validation.inlineFindings.length,
      summaryOnlyCount: validation.summaryFindings.length,
      overflowCount: validation.overflowCount,
      durationMs,
    },
  };
}
