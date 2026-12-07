import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/parser.js";
import { DiffHunkIndex } from "../src/diff/hunk-index.js";

const SAMPLE_DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -10,3 +10,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " const d = 5;",
  "@@ -30,2 +31,3 @@",
  " export function run() {",
  "+  return a == b;",
  " }",
].join("\n");

describe("DiffHunkIndex", () => {
  const index = new DiffHunkIndex(parseUnifiedDiff(SAMPLE_DIFF));

  it("validates single and multi-line anchors strictly within a single hunk", () => {
    expect(index.isValidRange("src/app.ts", "RIGHT", 11, 12)).toEqual({
      valid: true,
    });
    expect(index.isValidRange("src/app.ts", "LEFT", 11, 11)).toEqual({
      valid: true,
    });
    expect(index.isAddedLine("src/app.ts", 11)).toBe(true);
    expect(index.isAddedLine("src/app.ts", 10)).toBe(false);
    expect(index.isDeletedLine("src/app.ts", 11)).toBe(true);
  });

  it("rejects out-of-hunk lines, cross-hunk spans, and unknown files", () => {
    expect(index.isValidRange("src/app.ts", "RIGHT", 5, 5).valid).toBe(false);
    expect(index.isValidRange("src/app.ts", "RIGHT", 20, 20).valid).toBe(false);
    // Spans hunk 0 (line 11) to hunk 1 (line 32)
    const crossHunk = index.isValidRange("src/app.ts", "RIGHT", 11, 32);
    expect(crossHunk.valid).toBe(false);
    expect(crossHunk.reason).toContain("multiple diff hunks");

    expect(index.isValidRange("src/missing.ts", "RIGHT", 1, 1).valid).toBe(false);
  });

  it("validates suggestion replacements safely", () => {
    expect(
      index.validateSuggestion("src/app.ts", "RIGHT", 32, 32, "  return a === b;")
    ).toEqual({ valid: true });

    // Rejects LEFT side
    expect(
      index.validateSuggestion("src/app.ts", "LEFT", 11, 11, "const b = 9;").valid
    ).toBe(false);

    // Rejects no-op replacement
    expect(
      index.validateSuggestion("src/app.ts", "RIGHT", 32, 32, "  return a == b;").valid
    ).toBe(false);

    // Rejects triple-backtick injection
    expect(
      index.validateSuggestion("src/app.ts", "RIGHT", 32, 32, "```js\nfoo\n```").valid
    ).toBe(false);
  });
});
