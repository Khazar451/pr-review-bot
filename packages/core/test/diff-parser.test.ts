import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff/parser.js";

describe("parseUnifiedDiff", () => {
  it("parses multi-hunk modified files with exact old and new line numbers", () => {
    const diff = [
      "diff --git a/src/math.ts b/src/math.ts",
      "index 1111111..2222222 100644",
      "--- a/src/math.ts",
      "+++ b/src/math.ts",
      "@@ -1,4 +1,5 @@ export function add",
      " export function add(a: number, b: number) {",
      "-  return a + b;",
      "+  const sum = a + b;",
      "+  return sum;",
      " }",
      " ",
      "@@ -20,3 +21,3 @@ export function sub",
      " export function sub(a: number, b: number) {",
      "-  return a - b;",
      "+  return a - b; // updated",
      " }",
    ].join("\n");

    const parsed = parseUnifiedDiff(diff);
    expect(parsed.files).toHaveLength(1);
    expect(parsed.totalAdditions).toBe(3);
    expect(parsed.totalDeletions).toBe(2);

    const file = parsed.files[0]!;
    expect(file.path).toBe("src/math.ts");
    expect(file.status).toBe("modified");
    expect(file.hunks).toHaveLength(2);

    const h0 = file.hunks[0]!;
    expect(h0.oldStart).toBe(1);
    expect(h0.newStart).toBe(1);
    expect(h0.lines.map((l) => [l.type, l.oldLine, l.newLine])).toEqual([
      ["context", 1, 1],
      ["delete", 2, null],
      ["add", null, 2],
      ["add", null, 3],
      ["context", 3, 4],
      ["context", 4, 5],
    ]);

    const h1 = file.hunks[1]!;
    expect(h1.oldStart).toBe(20);
    expect(h1.newStart).toBe(21);
    expect(h1.lines[1]).toMatchObject({
      type: "delete",
      oldLine: 21,
      newLine: null,
    });
    expect(h1.lines[2]).toMatchObject({
      type: "add",
      oldLine: null,
      newLine: 22,
    });
  });

  it("handles added, deleted, renamed, binary, and quoted-space files", () => {
    const diff = [
      'diff --git "a/docs/my guide.md" "b/docs/my guide.md"',
      "new file mode 100644",
      "--- /dev/null",
      '+++ "b/docs/my guide.md"',
      "@@ -0,0 +1,2 @@",
      "+# Title",
      "+---",
      "\\ No newline at end of file",
      "diff --git a/old.ts b/old.ts",
      "deleted file mode 100644",
      "--- a/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "--- removed separator",
      "-const x = 1;",
      "diff --git a/src/a.ts b/src/b.ts",
      "similarity index 100%",
      "rename from src/a.ts",
      "rename to src/b.ts",
      "diff --git a/logo.png b/logo.png",
      "Binary files a/logo.png and b/logo.png differ",
    ].join("\n");

    const parsed = parseUnifiedDiff(diff);
    expect(parsed.files).toHaveLength(4);

    const added = parsed.files[0]!;
    expect(added.path).toBe("docs/my guide.md");
    expect(added.status).toBe("added");
    expect(added.oldPath).toBeNull();
    expect(added.additions).toBe(2);
    expect(added.hunks[0]!.lines[1]!.content).toBe("---");

    const deleted = parsed.files[1]!;
    expect(deleted.path).toBe("old.ts");
    expect(deleted.status).toBe("deleted");
    expect(deleted.deletions).toBe(2);
    // Deleted line starting with `-- ` should not confuse the parser as a `---` header
    expect(deleted.hunks[0]!.lines[0]!.content).toBe("-- removed separator");

    const renamed = parsed.files[2]!;
    expect(renamed.status).toBe("renamed");
    expect(renamed.oldPath).toBe("src/a.ts");
    expect(renamed.path).toBe("src/b.ts");

    const binary = parsed.files[3]!;
    expect(binary.path).toBe("logo.png");
    expect(binary.isBinary).toBe(true);
  });
});
