import { describe, expect, it } from "vitest";
import { InMemoryCodebaseProvider } from "../src/context/provider.js";
import {
  extractExistingFingerprints,
  formatInlineCommentBody,
  formatSummaryComment,
  SUMMARY_COMMENT_MARKER,
} from "../src/formatters/github-markdown.js";
import { formatSarifOutput } from "../src/formatters/sarif-output.js";
import { formatTerminalOutput } from "../src/formatters/terminal.js";
import { runReviewPipeline } from "../src/pipeline/orchestrator.js";

describe("Full Zero-Token Review Pipeline E2E", () => {
  it("runs architecture, tests, custom rules, SARIF import, deduplication, and formatters end-to-end", async () => {
    const configYaml = `
version: 1
review:
  event: COMMENT
  maxInlineComments: 15
thresholds:
  maxCyclomaticComplexity: 4
  minLinesForTestRequirement: 5
customRules:
  regex:
    - id: no-moment
      description: Ban moment.js
      message: Use date-fns instead of moment.js
      severity: medium
      files: ["src/**/*.ts"]
      pattern: "from ['\\"]moment['\\"]"
      replace: "from 'date-fns'"
  ast:
    - id: no-alert
      description: Disallow browser alert()
      message: Use toast notifications instead of alert()
      severity: medium
      languages: ["typescript"]
      query: '(call_expression function: (identifier) @fn (#eq? @fn "alert")) @match'
  forbiddenImports:
    - from: "src/domain/**"
      cannotImport: ["src/infra/**"]
  coChange:
    - whenChanged: "db/migrations/**"
      requireAlsoChanged: ["docs/schema.md"]
`;

    const baseDomain = [
      "export function legacyExport() {",
      "  return 1;",
      "}",
    ].join("\n");

    const headDomain = [
      'import moment from "moment";',
      'import { db } from "../infra/db.js";',
      "export function complexCalc(a: number, b: number, c: number) {",
      "  alert('hi');",
      "  if (a > 0 && b > 0) {",
      "    if (c > 0 || a > 5) {",
      "      return db(moment(a));",
      "    }",
      "  }",
      "  return 0;",
      "}",
    ].join("\n");

    const headTest = [
      "describe.only('suite', () => {",
      "  it('empty test', () => {});",
      "});",
    ].join("\n");

    const migrationSql = "ALTER TABLE users ADD COLUMN role TEXT;\n";

    const diff = [
      "diff --git a/src/domain/calc.ts b/src/domain/calc.ts",
      "--- a/src/domain/calc.ts",
      "+++ b/src/domain/calc.ts",
      "@@ -1,3 +1,11 @@",
      "-export function legacyExport() {",
      "-  return 1;",
      "-}",
      '+import moment from "moment";',
      '+import { db } from "../infra/db.js";',
      "+export function complexCalc(a: number, b: number, c: number) {",
      "+  alert('hi');",
      "+  if (a > 0 && b > 0) {",
      "+    if (c > 0 || a > 5) {",
      "+      return db(moment(a));",
      "+    }",
      "+  }",
      "+  return 0;",
      "+}",
      "diff --git a/src/ui/widget.test.ts b/src/ui/widget.test.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/ui/widget.test.ts",
      "@@ -0,0 +1,3 @@",
      "+describe.only('suite', () => {",
      "+  it('empty test', () => {});",
      "+});",
      "diff --git a/db/migrations/002_role.sql b/db/migrations/002_role.sql",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/db/migrations/002_role.sql",
      "@@ -0,0 +1,1 @@",
      "+ALTER TABLE users ADD COLUMN role TEXT;",
    ].join("\n");

    const externalSarif = JSON.stringify({
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "Semgrep" } },
          results: [
            {
              ruleId: "ts.custom.audit",
              level: "warning",
              message: { text: "External SAST alert on added line" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: "src/domain/calc.ts" },
                    region: { startLine: 7, endLine: 7 },
                  },
                },
              ],
            },
            {
              ruleId: "ts.untouched",
              level: "error",
              message: { text: "Should be ignored because file is untouched" },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri: "src/other.ts" },
                    region: { startLine: 1, endLine: 1 },
                  },
                },
              ],
            },
          ],
        },
      ],
    });

    const provider = new InMemoryCodebaseProvider(
      {
        ".reviewbot.yml": configYaml,
        "src/domain/calc.ts": headDomain,
        "src/ui/widget.test.ts": headTest,
        "db/migrations/002_role.sql": migrationSql,
      },
      {
        ".reviewbot.yml": configYaml,
        "src/domain/calc.ts": baseDomain,
      }
    );

    const result = await runReviewPipeline({
      rawDiff: diff,
      provider,
      sarifLogs: [externalSarif],
    });

    const all = [...result.inlineFindings, ...result.summaryFindings];
    const ruleIds = all.map((f) => f.ruleId);

    expect(ruleIds).toContain("arch/high-complexity");
    expect(ruleIds).toContain("arch/breaking-export-removed");
    expect(ruleIds).toContain("arch/forbidden-import");
    expect(ruleIds).toContain("test/only-focused");
    expect(ruleIds).toContain("test/empty-test");
    expect(ruleIds).toContain("test/missing-companion-test");
    expect(ruleIds).toContain("custom/no-moment");
    expect(ruleIds).toContain("custom/no-alert");
    expect(ruleIds).toContain("custom/co-change-1");
    expect(ruleIds).toContain("sarif/semgrep/ts.custom.audit");
    expect(ruleIds).not.toContain("sarif/semgrep/ts.untouched");

    // Verify deterministic 1-click suggestions
    const onlyFinding = result.inlineFindings.find(
      (f) => f.ruleId === "test/only-focused"
    );
    expect(onlyFinding?.suggestion?.replacement).toBe("describe('suite', () => {");

    const momentFinding = result.inlineFindings.find(
      (f) => f.ruleId === "custom/no-moment"
    );
    expect(momentFinding?.suggestion?.replacement).toBe("import moment from 'date-fns';");

    // Verify incremental re-run deduplication using formatted inline comments
    const postedBodies = result.inlineFindings.map(formatInlineCommentBody);
    const existingFingerprints = extractExistingFingerprints(postedBodies);
    expect(existingFingerprints.size).toBe(result.inlineFindings.length);

    const secondRun = await runReviewPipeline({
      rawDiff: diff,
      provider,
      sarifLogs: [externalSarif],
      existingFingerprints,
    });
    expect(secondRun.inlineFindings).toHaveLength(0);
    expect(secondRun.stats.deduplicatedCount).toBe(result.inlineFindings.length);

    // Verify Markdown, SARIF, and Terminal outputs render cleanly
    const summaryMd = formatSummaryComment(result, { commitSha: "abc1234def" });
    expect(summaryMd).toContain(SUMMARY_COMMENT_MARKER);
    expect(summaryMd).toContain("`+complexCalc` (export)");
    expect(summaryMd).toContain("`-legacyExport` (export)");
    expect(summaryMd).toContain("0 LLM tokens used");

    const sarifOut = JSON.parse(formatSarifOutput(result));
    expect(sarifOut.version).toBe("2.1.0");
    expect(sarifOut.runs[0].results.length).toBe(all.length);

    const terminal = formatTerminalOutput(result, { color: false, verbose: true });
    expect(terminal).toContain("0 LLM tokens");
    expect(terminal).toContain("AST Symbol Walkthrough:");
  });
});
