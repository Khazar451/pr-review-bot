import { describe, expect, it } from "vitest";
import { isSuppressed, parseSuppressions } from "../src/pipeline/suppressions.js";

describe("parseSuppressions & isSuppressed", () => {
  it("supports same-line, next-line, rule-specific, and file-wide directives", () => {
    const source = [
      "// normal header",
      "const a = 1 == 2; // reviewbot-ignore bug/loose-equality -- intentional check",
      "// reviewbot-ignore-next-line sec/unsafe-eval, bug/debug-artifact",
      "eval('1 + 1');",
      "# reviewbot-ignore-next-line",
      "exec(cmd)",
      "console.log('not suppressed');",
    ].join("\n");

    const table = parseSuppressions(source);

    expect(isSuppressed(table, "bug/loose-equality", 2)).toContain("line 2");
    expect(isSuppressed(table, "sec/unsafe-eval", 2)).toBeNull();

    expect(isSuppressed(table, "sec/unsafe-eval", 4)).toContain("line 4");
    expect(isSuppressed(table, "bug/debug-artifact", 4)).toContain("line 4");
    expect(isSuppressed(table, "arch/high-complexity", 4)).toBeNull();

    // Wildcard next-line on line 6
    expect(isSuppressed(table, "any/rule", 6)).toContain("line 6");
    expect(isSuppressed(table, "bug/debug-artifact", 7)).toBeNull();
  });

  it("supports reviewbot-ignore-file near top of file", () => {
    const source = "/* reviewbot-ignore-file sec/hardcoded-secret */\nconst key = 'fixture';\n";
    const table = parseSuppressions(source);
    expect(isSuppressed(table, "sec/hardcoded-secret", 2)).toContain("ignore-file");
    expect(isSuppressed(table, "bug/empty-catch", 2)).toBeNull();

    const allIgnored = parseSuppressions("// reviewbot-ignore-file\nconst x = 1;\n");
    expect(isSuppressed(allIgnored, "anything", 2)).toContain("ignore-file");
  });
});
