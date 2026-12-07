import * as posixPath from "node:path/posix";
import { matchesAnyGlob } from "../diff/filter.js";
import type { RawFinding } from "../types/review.js";
import type { AnalyzedFileContext, AnalyzerContext } from "./types.js";

function resolveImportTarget(fromFile: string, importSpec: string): string {
  if (importSpec.startsWith("./") || importSpec.startsWith("../")) {
    const dir = posixPath.dirname(fromFile.replace(/\\/g, "/"));
    return posixPath.normalize(posixPath.join(dir, importSpec));
  }
  return importSpec;
}

function checkSymbolMetrics(
  ctx: AnalyzerContext,
  file: AnalyzedFileContext
): RawFinding[] {
  const findings: RawFinding[] = [];
  if (!file.headAst) return findings;

  const {
    maxCyclomaticComplexity,
    maxNestingDepth,
    maxFunctionLines,
    maxFunctionParams,
  } = ctx.config.thresholds;

  for (const sym of file.headAst.symbols) {
    if (sym.kind !== "function" && sym.kind !== "method") continue;
    // Only evaluate functions that were added or touched in this PR
    const touched =
      file.diff.status === "added" ||
      ctx.hunkIndex.hasAnyAddedLineInRange(
        file.diff.path,
        sym.startLine,
        sym.endLine
      );
    if (!touched) continue;

    // Anchor on the signature line if it's in a hunk, otherwise first added line inside function
    const anchorLine = ctx.hunkIndex.isValidLine(
      file.diff.path,
      "RIGHT",
      sym.startLine
    )
      ? sym.startLine
      : ctx.hunkIndex
          .getAddedLines(file.diff.path)
          .find((ln) => ln >= sym.startLine && ln <= sym.endLine) ??
        sym.startLine;

    if (sym.cyclomaticComplexity > maxCyclomaticComplexity) {
      findings.push({
        ruleId: "arch/high-complexity",
        category: "architecture",
        severity:
          sym.cyclomaticComplexity > maxCyclomaticComplexity * 1.5
            ? "high"
            : "medium",
        confidence: 0.92,
        path: file.diff.path,
        startLine: anchorLine,
        endLine: anchorLine,
        side: "RIGHT",
        title: `High cyclomatic complexity in \`${sym.name}\` (${sym.cyclomaticComplexity} > ${maxCyclomaticComplexity})`,
        message: `\`${sym.name}\` has a cyclomatic complexity of **${sym.cyclomaticComplexity}** (threshold: ${maxCyclomaticComplexity}). Consider extracting cohesive helper functions or early returns to simplify branching.`,
        source: "architecture",
      });
    }

    if (sym.maxNestingDepth > maxNestingDepth) {
      findings.push({
        ruleId: "arch/deep-nesting",
        category: "architecture",
        severity: "medium",
        confidence: 0.9,
        path: file.diff.path,
        startLine: anchorLine,
        endLine: anchorLine,
        side: "RIGHT",
        title: `Deep control-flow nesting in \`${sym.name}\` (depth ${sym.maxNestingDepth} > ${maxNestingDepth})`,
        message: `\`${sym.name}\` nests control structures **${sym.maxNestingDepth}** levels deep (threshold: ${maxNestingDepth}). Flatten with guard clauses / early returns or extract inner blocks.`,
        source: "architecture",
      });
    }

    if (sym.bodyLines > maxFunctionLines) {
      findings.push({
        ruleId: "arch/long-function",
        category: "architecture",
        severity: "low",
        confidence: 0.85,
        path: file.diff.path,
        startLine: anchorLine,
        endLine: anchorLine,
        side: "RIGHT",
        title: `Long function \`${sym.name}\` (${sym.bodyLines} lines > ${maxFunctionLines})`,
        message: `\`${sym.name}\` spans **${sym.bodyLines}** lines (threshold: ${maxFunctionLines}). Breaking it into smaller focused units improves readability and unit testability.`,
        source: "architecture",
      });
    }

    if (sym.paramCount > maxFunctionParams) {
      findings.push({
        ruleId: "arch/too-many-params",
        category: "architecture",
        severity: "low",
        confidence: 0.88,
        path: file.diff.path,
        startLine: anchorLine,
        endLine: anchorLine,
        side: "RIGHT",
        title: `\`${sym.name}\` accepts ${sym.paramCount} parameters (threshold: ${maxFunctionParams})`,
        message: `Functions with more than ${maxFunctionParams} positional parameters are error-prone at call sites. Consider grouping related arguments into a typed options object / struct.`,
        source: "architecture",
      });
    }
  }

  return findings;
}

function checkBreakingExports(file: AnalyzedFileContext): RawFinding[] {
  const findings: RawFinding[] = [];
  for (const brk of file.breakingExports) {
    if (brk.changeType === "removed") {
      findings.push({
        ruleId: "arch/breaking-export-removed",
        category: "architecture",
        severity: "high",
        confidence: 0.9,
        path: file.diff.path,
        title: `Exported ${brk.kind} \`${brk.symbolName}\` was removed`,
        message: `\`${brk.symbolName}\` was exported in the base revision of \`${file.diff.path}\` and is no longer present. Verify all downstream callers or document this as a breaking API change.`,
        source: "architecture",
      });
    } else if (brk.changeType === "added-required-params") {
      findings.push({
        ruleId: "arch/breaking-export-signature",
        category: "architecture",
        severity: "high",
        confidence: 0.88,
        path: file.diff.path,
        startLine: brk.headStartLine,
        endLine: brk.headStartLine,
        side: "RIGHT",
        title: `Exported ${brk.kind} \`${brk.symbolName}\` added required parameter(s)`,
        message: `Required parameters increased from **${brk.baseRequiredParams}** to **${brk.headRequiredParams}**. Consider making the new parameter optional with a safe default to preserve backwards compatibility.`,
        source: "architecture",
      });
    }
  }
  return findings;
}

function checkForbiddenImports(
  ctx: AnalyzerContext,
  file: AnalyzedFileContext
): RawFinding[] {
  const findings: RawFinding[] = [];
  const rules = ctx.config.customRules.forbiddenImports;
  if (rules.length === 0 || !file.headAst) return findings;

  for (const rule of rules) {
    if (!matchesAnyGlob(file.diff.path, [rule.from])) continue;

    for (const imp of file.headAst.imports) {
      if (!file.addedLineNumbers.has(imp.line)) continue;
      const resolved = resolveImportTarget(file.diff.path, imp.source);
      const violated =
        matchesAnyGlob(resolved, rule.cannotImport) ||
        matchesAnyGlob(imp.source, rule.cannotImport);
      if (violated) {
        findings.push({
          ruleId: rule.id ? `arch/${rule.id}` : "arch/forbidden-import",
          category: "architecture",
          severity: rule.severity,
          confidence: 0.96,
          path: file.diff.path,
          startLine: imp.line,
          endLine: imp.line,
          side: "RIGHT",
          title: `Architectural boundary violation: forbidden import \`${imp.source}\``,
          message:
            rule.message ??
            `Files matching \`${rule.from}\` are not allowed to import from \`${rule.cannotImport.join(", ")}\` (resolved: \`${resolved}\`).`,
          source: "architecture",
        });
      }
    }
  }

  return findings;
}

const JS_LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);

function checkPrHygiene(ctx: AnalyzerContext): RawFinding[] {
  const findings: RawFinding[] = [];

  // 1. Lockfile synchronization check for package.json dependency edits
  const changedSet = new Set(ctx.allChangedPaths.map((p) => p.replace(/\\/g, "/")));
  const hasAnyLockfileChanged = ctx.allChangedPaths.some((p) => {
    const base = posixPath.basename(p.replace(/\\/g, "/"));
    return JS_LOCKFILES.has(base);
  });

  for (const file of ctx.files) {
    if (posixPath.basename(file.diff.path) !== "package.json") continue;
    const touchedDeps = file.diff.hunks.some((h) =>
      h.lines.some(
        (l) =>
          (l.type === "add" || l.type === "delete") &&
          /"(?:dependencies|devDependencies|peerDependencies|optionalDependencies)"|"\^|\~|\d+\.\d+\.\d+/.test(
            l.content
          )
      )
    );
    const repoHasLockfile = ctx.repoFiles.some((p) =>
      JS_LOCKFILES.has(posixPath.basename(p))
    );
    if (touchedDeps && repoHasLockfile && !hasAnyLockfileChanged) {
      findings.push({
        ruleId: "arch/lockfile-out-of-sync",
        category: "architecture",
        severity: "medium",
        confidence: 0.85,
        path: file.diff.path,
        title: "`package.json` dependencies changed without updating the lockfile",
        message:
          "Dependency declarations were modified in `package.json`, but no lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, or `bun.lock`) was updated in this PR.",
        source: "architecture",
      });
    }
  }

  // 2. PR blast-radius / size warning
  const totalLines = ctx.files.reduce(
    (sum, f) => sum + f.diff.additions + f.diff.deletions,
    0
  );
  if (
    totalLines > ctx.config.thresholds.maxPrLines ||
    ctx.files.length > ctx.config.thresholds.maxPrFiles
  ) {
    const firstPath = ctx.files[0]?.diff.path ?? Array.from(changedSet)[0] ?? "";
    findings.push({
      ruleId: "arch/large-pr",
      category: "architecture",
      severity: "low",
      confidence: 0.95,
      path: firstPath,
      title: `Large PR (${ctx.files.length} files, ${totalLines} changed lines)`,
      message: `This PR modifies **${ctx.files.length} source files** and **${totalLines} lines** (thresholds: ${ctx.config.thresholds.maxPrFiles} files / ${ctx.config.thresholds.maxPrLines} lines). Splitting large changes into focused PRs speeds up review and lowers rollback risk.`,
      source: "architecture",
    });
  }

  return findings;
}

/**
 * Deterministic Architecture, Complexity, Breaking-Export, Import-Boundary,
 * and PR Hygiene Analyzer.
 */
export function runArchitectureAnalyzer(ctx: AnalyzerContext): RawFinding[] {
  if (!ctx.config.review.analyzers.architecture) return [];

  const findings: RawFinding[] = [];
  for (const file of ctx.files) {
    if (file.diff.status !== "deleted") {
      findings.push(...checkSymbolMetrics(ctx, file));
      findings.push(...checkForbiddenImports(ctx, file));
    }
    findings.push(...checkBreakingExports(file));
  }
  findings.push(...checkPrHygiene(ctx));

  return findings;
}
