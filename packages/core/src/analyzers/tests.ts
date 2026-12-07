import * as posixPath from "node:path/posix";
import type Parser from "web-tree-sitter";
import type { RawFinding } from "../types/review.js";
import type { AnalyzedFileContext, AnalyzerContext } from "./types.js";

const CODE_LANGUAGES = new Set([
  "typescript",
  "tsx",
  "javascript",
  "python",
  "go",
  "rust",
  "java",
]);

const SKIP_COMPANION_CHECK_RE =
  /(?:^|\/)(?:types|index|constants|config|migrations|scripts|bin|__mocks__|fixtures)\b|\.d\.ts$|\.config\.[jt]s$/i;

const ASSERTION_CALL_RE =
  /\b(?:expect|assert|assertEqual|assertEquals|assertRaises|assertTrue|assertFalse|assertThat|should|t\.Error|t\.Errorf|t\.Fatal|t\.Fatalf|require\.|assert!|assert_eq!|assert_ne!|panic!|verify\s*\()/;

function candidateTestPaths(filePath: string): string[] {
  const normalized = filePath.replace(/\\/g, "/");
  const dir = posixPath.dirname(normalized);
  const ext = posixPath.extname(normalized);
  const base = posixPath.basename(normalized, ext);
  const candidates: string[] = [];

  if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx") {
    candidates.push(
      posixPath.join(dir, `${base}.test${ext}`),
      posixPath.join(dir, `${base}.spec${ext}`),
      posixPath.join(dir, "__tests__", `${base}.test${ext}`),
      posixPath.join(dir, "__tests__", `${base}.spec${ext}`)
    );
    // Also support parallel `src/...` -> `test/...` or `tests/...`
    if (normalized.includes("src/")) {
      const mirroredTest = normalized.replace("src/", "test/");
      const mirroredTests = normalized.replace("src/", "tests/");
      const mDir1 = posixPath.dirname(mirroredTest);
      const mDir2 = posixPath.dirname(mirroredTests);
      candidates.push(
        posixPath.join(mDir1, `${base}.test${ext}`),
        posixPath.join(mDir1, `${base}.spec${ext}`),
        posixPath.join(mDir2, `${base}.test${ext}`),
        posixPath.join(mDir2, `${base}.spec${ext}`)
      );
    }
  } else if (ext === ".py") {
    candidates.push(
      posixPath.join(dir, `test_${base}.py`),
      posixPath.join(dir, `${base}_test.py`),
      posixPath.join("tests", `test_${base}.py`),
      posixPath.join("test", `test_${base}.py`)
    );
  } else if (ext === ".go") {
    candidates.push(posixPath.join(dir, `${base}_test.go`));
  } else if (ext === ".java") {
    candidates.push(
      normalized.replace("/main/", "/test/").replace(/\.java$/, "Test.java"),
      posixPath.join(dir, `${base}Test.java`)
    );
  }

  return candidates.map((c) => posixPath.normalize(c));
}

function hasCompanionTest(
  filePath: string,
  allKnownPaths: Set<string>,
  changedPaths: Set<string>
): { existsInRepo: boolean; updatedInPr: boolean } {
  const candidates = candidateTestPaths(filePath);
  const base = posixPath.basename(filePath, posixPath.extname(filePath));

  let existsInRepo = false;
  let updatedInPr = false;

  for (const cand of candidates) {
    if (allKnownPaths.has(cand)) existsInRepo = true;
    if (changedPaths.has(cand)) updatedInPr = true;
  }

  // Fallback loose check by basename match inside any test file
  if (!existsInRepo) {
    const baseLower = base.toLowerCase();
    for (const p of allKnownPaths) {
      const lower = p.toLowerCase();
      if (
        (lower.includes(`${baseLower}.test.`) ||
          lower.includes(`${baseLower}.spec.`) ||
          lower.endsWith(`test_${baseLower}.py`) ||
          lower.endsWith(`${baseLower}_test.go`) ||
          lower.endsWith(`${baseLower}test.java`)) &&
        p !== filePath
      ) {
        existsInRepo = true;
        if (changedPaths.has(p)) updatedInPr = true;
        break;
      }
    }
  }

  return { existsInRepo, updatedInPr };
}

function scanTestFileLines(file: AnalyzedFileContext): RawFinding[] {
  const findings: RawFinding[] = [];
  const path = file.diff.path;

  for (const hunk of file.diff.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== "add" || line.newLine === null) continue;
      const content = line.content;
      const trimmed = content.trim();
      const ln = line.newLine;
      if (trimmed.startsWith("//") || trimmed.startsWith("#")) continue;

      // 1. Focused tests (.only / fit / fdescribe) — critical CI hazard
      const onlyMatch = /\b(it|test|describe)\.only\s*\(/.exec(content);
      if (onlyMatch) {
        findings.push({
          ruleId: "test/only-focused",
          category: "tests",
          severity: "critical",
          confidence: 0.99,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: `Focused test \`${onlyMatch[1]}.only()\` skips the rest of the test suite`,
          message:
            "Leaving `.only()` committed causes CI to skip all other tests in the file or suite. Remove `.only` before merging.",
          suggestion: {
            replacement: content.replace(/\b(it|test|describe)\.only\s*\(/, "$1("),
            description: "Remove .only",
          },
          source: "tests",
        });
      }

      // 2. Skipped test without an explanatory comment or reason
      if (
        /\b(?:it|test|describe)\.skip\s*\(/.test(content) &&
        !content.includes("//") &&
        !content.includes("/*")
      ) {
        findings.push({
          ruleId: "test/skip-without-reason",
          category: "tests",
          severity: "low",
          confidence: 0.85,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Skipped test added without an inline reason or issue link",
          message:
            "Add a brief comment or tracking issue explaining why this test is skipped so it is not permanently forgotten.",
          source: "tests",
        });
      } else if (
        file.language === "python" &&
        /@pytest\.mark\.skip\s*(?:\(\s*\))?$/.test(trimmed)
      ) {
        findings.push({
          ruleId: "test/skip-without-reason",
          category: "tests",
          severity: "low",
          confidence: 0.9,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "`@pytest.mark.skip` added without a `reason=` argument",
          message:
            "Pass `reason=\"...\"` to `@pytest.mark.skip(reason=...)` so CI logs explain why the test is skipped.",
          source: "tests",
        });
      }
    }
  }

  return findings;
}

async function scanTestFileAst(
  ctx: AnalyzerContext,
  file: AnalyzedFileContext
): Promise<RawFinding[]> {
  if (!file.headContent) return [];
  if (
    file.language !== "typescript" &&
    file.language !== "tsx" &&
    file.language !== "javascript"
  ) {
    return [];
  }

  const findings: RawFinding[] = [];
  const path = file.diff.path;
  const added = file.addedLineNumbers;

  await ctx.astEngine.withParsedTree(path, file.headContent, ({ tree }) => {
    const walk = (node: Parser.SyntaxNode): void => {
      if (node.type === "call_expression") {
        const fn = node.childForFieldName("function");
        const args = node.childForFieldName("arguments");
        const fnName = fn?.text;
        if (fnName === "it" || fnName === "test") {
          const startLine = node.startPosition.row + 1;
          if (added.has(startLine) && args) {
            const cb = args.namedChildren.find(
              (c) =>
                c.type === "arrow_function" || c.type === "function_expression"
            );
            if (cb) {
              const body = cb.childForFieldName("body");
              if (body && body.type === "statement_block") {
                const meaningful = body.namedChildren.filter(
                  (c) => c.type !== "comment"
                );
                if (meaningful.length === 0) {
                  findings.push({
                    ruleId: "test/empty-test",
                    category: "tests",
                    severity: "medium",
                    confidence: 0.95,
                    path,
                    startLine,
                    endLine: startLine,
                    side: "RIGHT",
                    title: "Empty test body always passes",
                    message:
                      "This test has an empty callback body and gives false confidence. Add assertions or mark it `test.todo(...)`.",
                    source: "tests",
                  });
                } else if (!ASSERTION_CALL_RE.test(body.text)) {
                  findings.push({
                    ruleId: "test/no-assertions",
                    category: "tests",
                    severity: "low",
                    confidence: 0.78,
                    path,
                    startLine,
                    endLine: startLine,
                    side: "RIGHT",
                    title: "Test block contains no obvious assertions",
                    message:
                      "No `expect(...)` or `assert(...)` call was detected in this test body. Verify it asserts expected behavior rather than only checking that code does not throw.",
                    source: "tests",
                  });
                }
              }
            }
          }
        }
      }

      for (const child of node.namedChildren) {
        walk(child);
      }
    };

    walk(tree.rootNode);
  });

  return findings;
}

/**
 * Deterministic Tests & Coverage Gaps Analyzer:
 * checks test files for `.only`, unreasoned skips, empty/assertionless tests,
 * and checks substantial production code additions for missing companion tests.
 */
export async function runTestsAnalyzer(
  ctx: AnalyzerContext
): Promise<RawFinding[]> {
  if (!ctx.config.review.analyzers.tests) return [];

  const findings: RawFinding[] = [];
  const allKnownPaths = new Set([
    ...ctx.repoFiles.map((p) => p.replace(/\\/g, "/")),
    ...ctx.allChangedPaths.map((p) => p.replace(/\\/g, "/")),
  ]);
  const changedPaths = new Set(
    ctx.allChangedPaths.map((p) => p.replace(/\\/g, "/"))
  );

  for (const file of ctx.files) {
    if (file.diff.status === "deleted") continue;

    if (file.isTestFile) {
      findings.push(...scanTestFileLines(file));
      findings.push(...(await scanTestFileAst(ctx, file)));
      continue;
    }

    // Companion test check for production source files
    if (
      CODE_LANGUAGES.has(file.language) &&
      !SKIP_COMPANION_CHECK_RE.test(file.diff.path) &&
      file.diff.additions >= ctx.config.thresholds.minLinesForTestRequirement
    ) {
      // Skip type-only files (only interfaces/types, no functions/methods/classes)
      const hasExecutableSymbols =
        !file.headAst ||
        file.headAst.symbols.length === 0 ||
        file.headAst.symbols.some(
          (s) => s.kind === "function" || s.kind === "method" || s.kind === "class"
        );
      if (!hasExecutableSymbols) continue;

      const { existsInRepo } = hasCompanionTest(
        file.diff.path,
        allKnownPaths,
        changedPaths
      );
      if (!existsInRepo) {
        const minLines = ctx.config.thresholds.minLinesForTestRequirement;
        findings.push({
          ruleId: "test/missing-companion-test",
          category: "tests",
          severity: "medium",
          confidence: 0.82,
          path: file.diff.path,
          title: `No companion test file found for \`${file.diff.path}\``,
          message: `\`${file.diff.path}\` adds **${file.diff.additions} lines** of logic (threshold: ${minLines} lines), but no matching unit test file (e.g. \`*.test.*\` / \`test_*.py\` / \`*_test.go\`) was found in the repository or PR.`,
          source: "tests",
        });
      }
    }
  }

  return findings;
}
