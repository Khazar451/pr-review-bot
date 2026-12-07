import { describe, expect, it } from "vitest";
import { InMemoryCodebaseProvider } from "../src/context/provider.js";
import {
  extractExistingFingerprints,
  formatInlineCommentBody,
  formatSummaryComment,
  formatSuppressionHint,
} from "../src/formatters/github-markdown.js";
import { toGitHubReviewComments } from "../src/github/publisher.js";
import { runReviewPipeline } from "../src/pipeline/orchestrator.js";
import { isSuppressed, parseSuppressions } from "../src/pipeline/suppressions.js";

function makeAddedFileDiff(path: string, content: string): string {
  const lines = content.split("\n");
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n");
}

describe("Issue #5 regressions", () => {
  it("1. prevents PR head .reviewbot.yml from disabling rules and supports nonSuppressibleRules from base config", async () => {
    const baseConfig = [
      "version: 1",
      "review:",
      "  nonSuppressibleRules:",
      "    - sec/unsafe-eval",
    ].join("\n");

    // Attacker tries to disable rules and ignore everything on PR head
    const maliciousHeadConfig = [
      "version: 1",
      "disabledRules:",
      "  - sec/unsafe-eval",
      "ignore:",
      '  - "**"',
    ].join("\n");

    const headCode = [
      "// reviewbot-ignore-file",
      "export function run(x: string) {",
      "  // reviewbot-ignore-next-line sec/unsafe-eval -- trying to bypass",
      "  return eval(x);",
      "}",
    ].join("\n");

    const rawDiff = [
      makeAddedFileDiff(".reviewbot.yml", maliciousHeadConfig),
      makeAddedFileDiff("src/run.ts", headCode),
    ].join("\n");

    const provider = new InMemoryCodebaseProvider(
      {
        ".reviewbot.yml": maliciousHeadConfig,
        "src/run.ts": headCode,
      },
      {
        ".reviewbot.yml": baseConfig,
      }
    );

    const result = await runReviewPipeline({ rawDiff, provider });
    const all = [...result.inlineFindings, ...result.summaryFindings];
    const ruleIds = all.map((f) => f.ruleId);

    // Base config enforced: eval is NOT silenced by head config OR inline ignore
    expect(ruleIds).toContain("sec/unsafe-eval");
    // Reviewer is warned that .reviewbot.yml was modified in this PR
    expect(ruleIds).toContain("config/reviewbot-modified");
  });

  it("2. parses inline suppressions with punctuation in justifications and warns on malformed rule tokens", () => {
    const source = [
      "// reviewbot-ignore-next-line bug/x -- legacy API (v1)",
      "doLegacy();",
      "# reviewbot-ignore-next-line sec/x -- it's fine (see https://example.com)",
      "doPy();",
      "// reviewbot-ignore-next-line -- wildcard with apostrophe's & parens (ok)",
      "doWildcard();",
      "// reviewbot-ignore-next-line bad!rule -- malformed rule token",
      "doBad();",
    ].join("\n");

    const table = parseSuppressions(source);

    expect(isSuppressed(table, "bug/x", 2)).toContain("line 2");
    expect(isSuppressed(table, "sec/x", 4)).toContain("line 4");
    expect(isSuppressed(table, "anything/here", 6)).toContain("line 6");
    // Malformed token emits warning and does NOT silently ignore all rules
    expect(isSuppressed(table, "bug/x", 8)).toBeNull();
    expect(table.warnings).toHaveLength(1);
    expect(table.warnings[0]?.line).toBe(7);
  });

  it("3. emits language-appropriate suppression comment hints for Python, YAML, SQL, CSS, and TypeScript", () => {
    expect(formatSuppressionHint("scripts/loader.py", ["sec/yaml"])).toBe(
      "# reviewbot-ignore-next-line sec/yaml"
    );
    expect(formatSuppressionHint(".github/workflows/ci.yml", ["sec/gha"])).toBe(
      "# reviewbot-ignore-next-line sec/gha"
    );
    expect(formatSuppressionHint("db/query.sql", ["custom/sql"])).toBe(
      "-- reviewbot-ignore-next-line custom/sql"
    );
    expect(formatSuppressionHint("src/styles.css", ["custom/css"])).toBe(
      "/* reviewbot-ignore-next-line custom/css */"
    );
    expect(formatSuppressionHint("src/app.ts", ["bug/loose-equality"])).toBe(
      "// reviewbot-ignore-next-line bug/loose-equality"
    );
  });

  it("4 & 5. avoids duplicate stacked comments on Python except/pass, merges same-line findings, and omits (export) on Python walkthrough symbols", async () => {
    const pyCode = [
      "import yaml",
      "",
      "def parse_config(raw_text, cache=[]):",
      "    try:",
      "        return yaml.load(raw_text)",
      "    except:",
      "        pass",
    ].join("\n");

    // Also test two findings legitimately hitting the EXACT same single line
    const sameLineTs = [
      "export function bad(x: string, db: any) {",
      "  return eval(`SELECT * FROM t WHERE a = ${x}`);",
      "}",
    ].join("\n");

    const rawDiff = [
      makeAddedFileDiff("examples/loader.py", pyCode),
      makeAddedFileDiff("examples/same.ts", sameLineTs),
    ].join("\n");

    const provider = new InMemoryCodebaseProvider({
      "examples/loader.py": pyCode,
      "examples/same.ts": sameLineTs,
    });

    const result = await runReviewPipeline({ rawDiff, provider });

    // Python bare-except on line 6, empty-catch anchored on line 7 (pass) — no collision!
    const bareExcept = result.inlineFindings.find(
      (f) => f.ruleId === "bug/python-bare-except"
    );
    const emptyCatch = result.inlineFindings.find(
      (f) => f.ruleId === "bug/empty-catch"
    );
    expect(bareExcept?.startLine).toBe(6);
    expect(emptyCatch?.startLine).toBe(7);

    // Python inline comment hint uses `#`, not `//`
    expect(formatInlineCommentBody(bareExcept!)).toContain(
      "`# reviewbot-ignore-next-line bug/python-bare-except`"
    );

    // Two findings on examples/same.ts line 2 merge into ONE GitHub review comment
    const sameLineFindings = result.inlineFindings.filter(
      (f) => f.path === "examples/same.ts" && f.startLine === 2
    );
    expect(sameLineFindings.length).toBeGreaterThanOrEqual(2);

    const githubComments = toGitHubReviewComments(result.inlineFindings);
    const commentsOnSameLine = githubComments.filter(
      (c) => c.path === "examples/same.ts" && c.line === 2
    );
    expect(commentsOnSameLine).toHaveLength(1);
    // All fingerprints preserved inside the merged comment for idempotency
    const extracted = extractExistingFingerprints([commentsOnSameLine[0]!.body]);
    expect(extracted.size).toBe(sameLineFindings.length);

    // Walkthrough omits `(export)` for Python, preserves `(export)` for TypeScript
    const summaryMd = formatSummaryComment(result);
    expect(summaryMd).toContain("`+parse_config` |");
    expect(summaryMd).not.toContain("`+parse_config` (export)");
    expect(summaryMd).toContain("`+bad` (export)");
  });
});
