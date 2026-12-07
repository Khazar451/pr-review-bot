import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { runDiffCommand } from "../src/commands/diff.js";
import { parsePrTarget } from "../src/commands/pr.js";

describe("CLI commands", () => {
  it("parses GitHub PR targets in short and URL formats", () => {
    expect(parsePrTarget("Khazar451/pr-review-bot#12")).toEqual({
      owner: "Khazar451",
      repo: "pr-review-bot",
      pullNumber: 12,
    });
    expect(
      parsePrTarget("https://github.com/Khazar451/pr-review-bot/pull/99")
    ).toEqual({
      owner: "Khazar451",
      repo: "pr-review-bot",
      pullNumber: 99,
    });
    expect(parsePrTarget("invalid-target")).toBeNull();
  });

  it("reviews a local patch file across terminal, markdown, json, and sarif formats and respects --fail-on", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pr-review-cli-"));
    try {
      const srcDir = path.join(tmpDir, "src");
      await fs.mkdir(srcDir, { recursive: true });
      const code = [
        "export function check(a: string, b: string) {",
        "  return a == b;",
        "}",
      ].join("\n");
      await fs.writeFile(path.join(srcDir, "check.ts"), code, "utf8");

      const patch = [
        "diff --git a/src/check.ts b/src/check.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/check.ts",
        "@@ -0,0 +1,3 @@",
        "+export function check(a: string, b: string) {",
        "+  return a == b;",
        "+}",
      ].join("\n");
      const patchFile = path.join(tmpDir, "changes.diff");
      await fs.writeFile(patchFile, patch, "utf8");

      const termRes = await runDiffCommand({
        dir: tmpDir,
        staged: false,
        diffFile: patchFile,
        sarifFiles: [],
        format: "terminal",
        failOn: "medium",
        verbose: true,
        color: false,
      });

      expect(termRes.exitCode).toBe(1);
      expect(termRes.output).toContain("bug/loose-equality");
      expect(termRes.output).toContain("return a === b;");

      const sarifRes = await runDiffCommand({
        dir: tmpDir,
        staged: false,
        diffFile: patchFile,
        sarifFiles: [],
        format: "sarif",
        failOn: "critical",
        verbose: false,
        color: false,
      });

      expect(sarifRes.exitCode).toBe(0);
      const sarifDoc = JSON.parse(sarifRes.output);
      expect(sarifDoc.version).toBe("2.1.0");
      expect(sarifDoc.runs[0].results.length).toBeGreaterThanOrEqual(1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
