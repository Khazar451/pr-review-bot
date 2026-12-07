import { describe, expect, it } from "vitest";
import { AstEngine } from "../src/context/ast-engine.js";
import { computeSymbolDiff } from "../src/context/symbol-diff.js";
import { DiffHunkIndex } from "../src/diff/hunk-index.js";
import { parseUnifiedDiff } from "../src/diff/parser.js";

describe("computeSymbolDiff", () => {
  const engine = new AstEngine();

  it("detects added, modified, removed symbols and breaking exported API changes", async () => {
    const baseCode = [
      "export function fetchUser(id: string) {",
      "  return id;",
      "}",
      "",
      "export function legacyDelete(id: string) {",
      "  return id;",
      "}",
    ].join("\n");

    const headCode = [
      "export function fetchUser(id: string, tenantId: string) {",
      "  return `${tenantId}:${id}`;",
      "}",
      "",
      "export function createSession(userId: string) {",
      "  return { userId };",
      "}",
    ].join("\n");

    const diff = [
      "diff --git a/src/users.ts b/src/users.ts",
      "--- a/src/users.ts",
      "+++ b/src/users.ts",
      "@@ -1,7 +1,7 @@",
      "-export function fetchUser(id: string) {",
      "-  return id;",
      "+export function fetchUser(id: string, tenantId: string) {",
      "+  return `${tenantId}:${id}`;",
      " }",
      " ",
      "-export function legacyDelete(id: string) {",
      "-  return id;",
      "+export function createSession(userId: string) {",
      "+  return { userId };",
      " }",
    ].join("\n");

    const parsed = parseUnifiedDiff(diff);
    const hunkIndex = new DiffHunkIndex(parsed);
    const baseAst = await engine.analyzeFile("src/users.ts", baseCode);
    const headAst = await engine.analyzeFile("src/users.ts", headCode);

    const { changes, breakingExports } = computeSymbolDiff(
      parsed.files[0]!,
      hunkIndex,
      baseAst,
      headAst
    );

    expect(changes.map((c) => `${c.change}:${c.name}`)).toEqual([
      "modified:fetchUser",
      "added:createSession",
      "removed:legacyDelete",
    ]);

    expect(breakingExports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          symbolName: "fetchUser",
          changeType: "added-required-params",
          baseRequiredParams: 1,
          headRequiredParams: 2,
        }),
        expect.objectContaining({
          symbolName: "legacyDelete",
          changeType: "removed",
        }),
      ])
    );
  });
});
