import type { DiffHunkIndex } from "../diff/hunk-index.js";
import type {
  AstFileAnalysis,
  AstSymbol,
  BreakingExportChange,
} from "../types/context.js";
import type { ParsedFileDiff } from "../types/diff.js";
import type { WalkthroughSymbolChange } from "../types/review.js";

function symbolKey(sym: AstSymbol): string {
  return `${sym.kind}:${sym.name}`;
}

/**
 * Computes exact AST symbol changes (added, modified, removed) between base and
 * head revisions of a file, scoped to the PR diff hunks, and flags breaking
 * changes to exported APIs.
 */
export function computeSymbolDiff(
  fileDiff: ParsedFileDiff,
  hunkIndex: DiffHunkIndex,
  baseAst: AstFileAnalysis | null,
  headAst: AstFileAnalysis | null
): {
  changes: WalkthroughSymbolChange[];
  breakingExports: BreakingExportChange[];
} {
  const changes: WalkthroughSymbolChange[] = [];
  const breakingExports: BreakingExportChange[] = [];

  const baseSymbols = baseAst?.symbols ?? [];
  const headSymbols = headAst?.symbols ?? [];

  const baseByKey = new Map<string, AstSymbol>();
  for (const sym of baseSymbols) {
    baseByKey.set(symbolKey(sym), sym);
  }

  const headByKey = new Map<string, AstSymbol>();
  for (const sym of headSymbols) {
    headByKey.set(symbolKey(sym), sym);
  }

  // Check added and modified symbols in head
  for (const [key, headSym] of headByKey) {
    const baseSym = baseByKey.get(key);
    if (!baseSym) {
      // Newly added symbol (only include if file was added or touched in diff)
      const touched =
        fileDiff.status === "added" ||
        hunkIndex.hasAnyAddedLineInRange(
          fileDiff.path,
          headSym.startLine,
          headSym.endLine
        );
      if (touched) {
        changes.push({
          name: headSym.name,
          kind: headSym.kind,
          change: "added",
          exported: headSym.exported,
          startLine: headSym.startLine,
          endLine: headSym.endLine,
          cyclomaticComplexity: headSym.cyclomaticComplexity,
        });
      }
      continue;
    }

    // Existing symbol: check if any hunk touched its range
    const modifiedInHead = hunkIndex.hasAnyAddedLineInRange(
      fileDiff.path,
      headSym.startLine,
      headSym.endLine
    );
    const complexityOrSizeChanged =
      baseSym.bodyLines !== headSym.bodyLines ||
      baseSym.paramCount !== headSym.paramCount ||
      baseSym.cyclomaticComplexity !== headSym.cyclomaticComplexity;

    if (modifiedInHead || complexityOrSizeChanged) {
      changes.push({
        name: headSym.name,
        kind: headSym.kind,
        change: "modified",
        exported: headSym.exported,
        startLine: headSym.startLine,
        endLine: headSym.endLine,
        cyclomaticComplexity: headSym.cyclomaticComplexity,
      });
    }

    // Breaking export signature check: exported function/method increased required params
    if (
      baseSym.exported &&
      headSym.exported &&
      (headSym.kind === "function" || headSym.kind === "method") &&
      headSym.requiredParamCount > baseSym.requiredParamCount
    ) {
      breakingExports.push({
        path: fileDiff.path,
        symbolName: headSym.name,
        kind: headSym.kind,
        changeType: "added-required-params",
        baseRequiredParams: baseSym.requiredParamCount,
        headRequiredParams: headSym.requiredParamCount,
        headStartLine: headSym.startLine,
      });
    }
  }

  // Check removed symbols (present in base, missing from head)
  for (const [key, baseSym] of baseByKey) {
    if (headByKey.has(key)) continue;
    changes.push({
      name: baseSym.name,
      kind: baseSym.kind,
      change: "removed",
      exported: baseSym.exported,
    });
    if (baseSym.exported) {
      breakingExports.push({
        path: fileDiff.path,
        symbolName: baseSym.name,
        kind: baseSym.kind,
        changeType: "removed",
      });
    }
  }

  // Sort deterministically: startLine ascending, removed symbols last
  changes.sort((a, b) => {
    const aLine = a.startLine ?? Number.MAX_SAFE_INTEGER;
    const bLine = b.startLine ?? Number.MAX_SAFE_INTEGER;
    if (aLine !== bLine) return aLine - bLine;
    return a.name.localeCompare(b.name);
  });

  return { changes, breakingExports };
}
