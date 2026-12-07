import { describe, expect, it } from "vitest";
import { filterDiffFiles, isIgnoredFile } from "../src/diff/filter.js";
import { parseReviewBotConfig } from "../src/context/config-loader.js";
import type { ParsedFileDiff } from "../src/types/diff.js";

function makeFile(path: string, isBinary = false): ParsedFileDiff {
  return {
    path,
    oldPath: path,
    status: "modified",
    isBinary,
    additions: 1,
    deletions: 0,
    hunks: [],
  };
}

describe("filterDiffFiles", () => {
  it("ignores lockfiles, minified bundles, binary files, and custom globs", () => {
    const files = [
      makeFile("src/index.ts"),
      makeFile("package-lock.json"),
      makeFile("apps/web/pnpm-lock.yaml"),
      makeFile("dist/bundle.js"),
      makeFile("assets/icon.png", true),
      makeFile("generated/schema.ts"),
    ];

    const { included, ignored } = filterDiffFiles(files, ["generated/**"]);
    expect(included.map((f) => f.path)).toEqual(["src/index.ts"]);
    expect(ignored).toHaveLength(5);
    expect(isIgnoredFile(makeFile("src/utils.min.js"))).toBe(true);
  });
});

describe("parseReviewBotConfig", () => {
  it("defaults to non-blocking COMMENT reviews", () => {
    const res = parseReviewBotConfig(null);
    expect(res.warnings).toEqual([]);
    expect(res.config.review.event).toBe("COMMENT");
    expect(res.config.review.requestChangesOnCritical).toBe(false);
    expect(res.config.review.maxInlineComments).toBe(10);
  });

  it("parses valid YAML with custom regex, AST, import, and co-change rules", () => {
    const yaml = `
version: 1
review:
  event: COMMENT
  minSeverity: medium
  maxInlineComments: 6
thresholds:
  maxCyclomaticComplexity: 10
ignore:
  - "docs/generated/**"
customRules:
  regex:
    - id: no-moment
      message: "Use date-fns or Temporal instead of moment.js"
      severity: medium
      files: ["**/*.ts"]
      pattern: "from ['\\"]moment['\\"]"
  forbiddenImports:
    - from: "src/domain/**"
      cannotImport: ["src/infra/**"]
  coChange:
    - whenChanged: "db/migrations/**"
      requireAlsoChanged: ["docs/schema.md"]
`;
    const res = parseReviewBotConfig(yaml, ".reviewbot.yml");
    expect(res.warnings).toEqual([]);
    expect(res.config.review.minSeverity).toBe("medium");
    expect(res.config.thresholds.maxCyclomaticComplexity).toBe(10);
    expect(res.config.customRules.regex).toHaveLength(1);
    expect(res.config.customRules.forbiddenImports).toHaveLength(1);
    expect(res.config.customRules.coChange).toHaveLength(1);
  });

  it("falls back safely to defaults on malformed YAML or invalid schema", () => {
    const badYaml = parseReviewBotConfig("version: [unclosed");
    expect(badYaml.warnings.length).toBeGreaterThan(0);
    expect(badYaml.config.review.event).toBe("COMMENT");

    const badSchema = parseReviewBotConfig("review:\n  maxInlineComments: 999\n");
    expect(badSchema.warnings.length).toBeGreaterThan(0);
    expect(badSchema.config.review.maxInlineComments).toBe(10);
  });
});
