import { matchesAnyGlob } from "../diff/filter.js";
import type { RawFinding } from "../types/review.js";
import type { AnalyzerContext } from "./types.js";

/**
 * Evaluates user-defined `.reviewbot.yml` rules:
 *  - Regex rules (with optional deterministic 1-click `replace` suggestions)
 *  - Tree-sitter S-expression AST query rules
 *  - Co-change rules (e.g., migrations must accompany schema docs)
 */
export async function runCustomRulesAnalyzer(
  ctx: AnalyzerContext
): Promise<RawFinding[]> {
  if (!ctx.config.review.analyzers.customRules) return [];

  const findings: RawFinding[] = [];
  const { regex: regexRules, ast: astRules, coChange: coChangeRules } =
    ctx.config.customRules;

  // 1. Custom regex rules on added lines
  for (const rule of regexRules) {
    let compiled: RegExp;
    try {
      // Avoid sticky/global state bugs across lines
      const safeFlags = rule.flags.replace(/[gy]/g, "");
      compiled = new RegExp(rule.pattern, safeFlags);
    } catch {
      continue;
    }

    for (const file of ctx.files) {
      if (file.diff.status === "deleted") continue;
      if (rule.files && !matchesAnyGlob(file.diff.path, rule.files)) continue;
      if (rule.excludeFiles && matchesAnyGlob(file.diff.path, rule.excludeFiles)) {
        continue;
      }

      for (const hunk of file.diff.hunks) {
        for (const line of hunk.lines) {
          if (line.type !== "add" || line.newLine === null) continue;
          if (!compiled.test(line.content)) continue;

          let suggestion: RawFinding["suggestion"];
          if (rule.replace !== undefined) {
            const replaced = line.content.replace(compiled, rule.replace);
            if (replaced !== line.content) {
              suggestion = {
                replacement: replaced,
                description: rule.description ?? `Apply custom rule ${rule.id}`,
              };
            }
          }

          findings.push({
            ruleId: `custom/${rule.id}`,
            category: "custom",
            severity: rule.severity,
            confidence: 0.95,
            path: file.diff.path,
            startLine: line.newLine,
            endLine: line.newLine,
            side: "RIGHT",
            title: rule.description ?? `Custom rule violation: \`${rule.id}\``,
            message: rule.message,
            suggestion,
            source: "custom-rules",
          });
        }
      }
    }
  }

  // 2. Custom Tree-sitter AST S-expression query rules
  for (const rule of astRules) {
    for (const file of ctx.files) {
      if (file.diff.status === "deleted" || !file.headContent) continue;
      if (!rule.languages.includes(file.language as never)) continue;
      if (rule.files && !matchesAnyGlob(file.diff.path, rule.files)) continue;

      let matches;
      try {
        matches = await ctx.astEngine.runQuery(
          file.diff.path,
          file.headContent,
          rule.query,
          rule.captureName
        );
      } catch {
        continue;
      }

      for (const m of matches) {
        if (!ctx.hunkIndex.hasAnyAddedLineInRange(file.diff.path, m.startLine, m.endLine)) {
          continue;
        }
        findings.push({
          ruleId: `custom/${rule.id}`,
          category: "custom",
          severity: rule.severity,
          confidence: 0.95,
          path: file.diff.path,
          startLine: m.startLine,
          endLine: m.endLine,
          side: "RIGHT",
          title: rule.description ?? `Custom AST rule violation: \`${rule.id}\``,
          message: rule.message,
          source: "custom-rules",
        });
      }
    }
  }

  // 3. Co-change rules across the full PR file list
  for (let i = 0; i < coChangeRules.length; i += 1) {
    const rule = coChangeRules[i]!;
    const triggerFiles = ctx.allChangedPaths.filter((p) =>
      matchesAnyGlob(p, [rule.whenChanged])
    );
    if (triggerFiles.length === 0) continue;

    const hasCompanion = ctx.allChangedPaths.some((p) =>
      matchesAnyGlob(p, rule.requireAlsoChanged)
    );
    if (!hasCompanion) {
      findings.push({
        ruleId: rule.id ? `custom/${rule.id}` : `custom/co-change-${i + 1}`,
        category: "custom",
        severity: rule.severity,
        confidence: 0.92,
        path: triggerFiles[0]!,
        title: `Co-change reminder: \`${rule.whenChanged}\` changed without \`${rule.requireAlsoChanged.join(", ")}\``,
        message:
          rule.message ??
          `Files matching \`${rule.whenChanged}\` were modified (${triggerFiles.slice(0, 3).join(", ")}), but no file matching \`${rule.requireAlsoChanged.join(", ")}\` was updated in this PR.`,
        source: "custom-rules",
      });
    }
  }

  return findings;
}
