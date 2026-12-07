import { describe, expect, it } from "vitest";
import { InMemoryCodebaseProvider } from "../src/context/provider.js";
import { runReviewPipeline } from "../src/pipeline/orchestrator.js";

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

describe("Security & Correctness Analyzers", () => {
  it("detects vendor secrets, SQLi, command injection, and ignores placeholders", async () => {
    const fakeAwsKey = "AKIA" + "IOSFODNN7EXAMPLE";
    const tsCode = [
      `const aws = "${fakeAwsKey}";`,
      'const safeExample = "YOUR_API_KEY_EXAMPLE_PLACEHOLDER";',
      "export function runQuery(db: any, userId: string) {",
      "  return db.query(`SELECT * FROM users WHERE id = ${userId}`);",
      "}",
      "export function runCmd(exec: any, arg: string) {",
      "  return exec(`ls -la ${arg}`);",
      "}",
    ].join("\n");

    const workflowYml = [
      "name: PR Check",
      "on: pull_request_target",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: some-org/cool-action@main",
      "      - run: echo ${{ github.event.pull_request.title }}",
    ].join("\n");

    const rawDiff = [
      makeAddedFileDiff("src/auth/service.ts", tsCode),
      makeAddedFileDiff(".github/workflows/pr.yml", workflowYml),
    ].join("\n");

    const provider = new InMemoryCodebaseProvider({
      "src/auth/service.ts": tsCode,
      "src/auth/service.test.ts": "it('ok', () => expect(1).toBe(1));",
      ".github/workflows/pr.yml": workflowYml,
    });

    const result = await runReviewPipeline({ rawDiff, provider });
    const ruleIds = [...result.inlineFindings, ...result.summaryFindings].map(
      (f) => f.ruleId
    );

    expect(ruleIds).toContain("sec/hardcoded-secret");
    expect(ruleIds).toContain("sec/sql-injection");
    expect(ruleIds).toContain("sec/command-injection");
    expect(ruleIds).toContain("sec/gha-pull-request-target");
    expect(ruleIds).toContain("sec/gha-script-injection");
    expect(ruleIds).toContain("sec/gha-unpinned-action");
    // Only 1 secret finding (placeholder ignored)
    expect(ruleIds.filter((r) => r === "sec/hardcoded-secret")).toHaveLength(1);
    expect(result.risk.level).toBe("critical");
    // Non-blocking COMMENT by default
    expect(result.recommendedEvent).toBe("COMMENT");
  });

  it("catches multi-language AST correctness bugs with auto-fixes and honors inline suppressions", async () => {
    const tsCode = [
      "export async function syncAll(items: string[], save: (s: string) => Promise<void>) {",
      "  items.forEach(async (item) => {",
      "    await save(item);",
      "  });",
      "  try {",
      "    const x = items.length == 0;",
      "    const y = items == null;",
      "    const z = items.length == 1; // reviewbot-ignore bug/loose-equality",
      "    debugger;",
      "    return { a: 1, a: 2, x, y, z };",
      "  } catch (e) {",
      "  }",
      "}",
    ].join("\n");

    const pyCode = [
      "import yaml",
      "def load_cfg(raw, cache=[]):",
      "    try:",
      "        return yaml.load(raw)",
      "    except:",
      "        pass",
    ].join("\n");

    const goCode = [
      "package files",
      "func CloseAll(paths []string) {",
      "  for _, p := range paths {",
      "    defer closeFile(p)",
      "  }",
      "}",
    ].join("\n");

    const rustCode = [
      "pub fn parse_id(raw: &str) -> u32 {",
      "    raw.parse::<u32>().unwrap()",
      "}",
    ].join("\n");

    const rawDiff = [
      makeAddedFileDiff("src/sync.ts", tsCode),
      makeAddedFileDiff("scripts/cfg.py", pyCode),
      makeAddedFileDiff("pkg/files/close.go", goCode),
      makeAddedFileDiff("src/id.rs", rustCode),
    ].join("\n");

    const provider = new InMemoryCodebaseProvider({
      "src/sync.ts": tsCode,
      "src/sync.test.ts": "it('ok', () => expect(true).toBe(true));",
      "scripts/cfg.py": pyCode,
      "pkg/files/close.go": goCode,
      "src/id.rs": rustCode,
    });

    const result = await runReviewPipeline({
      rawDiff,
      provider,
      config: undefined,
    });

    const all = [...result.inlineFindings, ...result.summaryFindings];
    const byRule = (id: string) => all.filter((f) => f.ruleId === id);

    expect(byRule("bug/async-foreach")).toHaveLength(1);
    expect(byRule("bug/empty-catch").length).toBeGreaterThanOrEqual(2); // TS + Python
    expect(byRule("bug/duplicate-key")).toHaveLength(1);
    expect(byRule("bug/python-mutable-default")).toHaveLength(1);
    expect(byRule("bug/python-bare-except")).toHaveLength(1);
    expect(byRule("bug/go-defer-in-loop")).toHaveLength(1);
    expect(byRule("bug/rust-unwrap-in-prod")).toHaveLength(1);

    // Loose equality: line 6 flagged with === suggestion, line 7 (== null) allowed, line 8 suppressed
    const looseEq = byRule("bug/loose-equality");
    expect(looseEq).toHaveLength(1);
    expect(looseEq[0]?.startLine).toBe(6);
    expect(looseEq[0]?.suggestion?.replacement).toBe("    const x = items.length === 0;");

    // Python yaml.load auto-fix suggestion
    const yamlFinding = byRule("sec/insecure-deserialization")[0];
    expect(yamlFinding?.suggestion?.replacement).toBe("        return yaml.safe_load(raw)");

    // Suppressed finding recorded cleanly
    expect(
      result.suppressedFindings.some(
        (s) => s.finding.ruleId === "bug/loose-equality" && s.finding.startLine === 8
      )
    ).toBe(true);
  });
});
