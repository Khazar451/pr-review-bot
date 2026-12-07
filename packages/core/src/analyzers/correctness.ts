import type Parser from "web-tree-sitter";
import type { RawFinding } from "../types/review.js";
import type { AnalyzedFileContext, AnalyzerContext } from "./types.js";

const MERGE_CONFLICT_RE = /^(?:<<<<<<<\s|=======\s*$|>>>>>>>\s)/;

function hasMeaningfulBody(node: Parser.SyntaxNode): boolean {
  for (const child of node.namedChildren) {
    if (child.type !== "comment") {
      return true;
    }
  }
  return false;
}

function hasCommentChild(node: Parser.SyntaxNode): boolean {
  for (const child of node.children) {
    if (child.type === "comment") return true;
  }
  return false;
}

function isInsideLoop(node: Parser.SyntaxNode): boolean {
  let curr = node.parent;
  while (curr) {
    if (curr.type === "for_statement") return true;
    if (
      curr.type === "func_literal" ||
      curr.type === "function_declaration" ||
      curr.type === "method_declaration"
    ) {
      return false;
    }
    curr = curr.parent;
  }
  return false;
}

async function runAstCorrectnessChecks(
  ctx: AnalyzerContext,
  file: AnalyzedFileContext
): Promise<RawFinding[]> {
  if (!file.headContent) return [];
  const findings: RawFinding[] = [];
  const path = file.diff.path;
  const added = file.addedLineNumbers;
  const headLines = file.headContent.replace(/\r\n/g, "\n").split("\n");

  await ctx.astEngine.withParsedTree(path, file.headContent, ({ tree, language }) => {
    const walk = (node: Parser.SyntaxNode): void => {
      const startLine = node.startPosition.row + 1;
      const endLine = node.endPosition.row + 1;

      const touchesAddedLine = (): boolean => {
        for (let ln = startLine; ln <= endLine; ln += 1) {
          if (added.has(ln)) return true;
        }
        return false;
      };

      // --- JavaScript / TypeScript / TSX ---
      if (
        language === "typescript" ||
        language === "tsx" ||
        language === "javascript"
      ) {
        // 1. Empty catch block without an explanatory comment
        if (node.type === "catch_clause" && touchesAddedLine()) {
          const body = node.childForFieldName("body");
          if (body && !hasMeaningfulBody(body) && !hasCommentChild(body)) {
            findings.push({
              ruleId: "bug/empty-catch",
              category: "correctness",
              severity: "high",
              confidence: 0.94,
              path,
              startLine,
              endLine: startLine,
              side: "RIGHT",
              title: "Empty `catch` block silently swallows errors",
              message:
                "Silently ignoring caught exceptions hides failures and makes debugging difficult. Log/handle the error, rethrow it, or add an explicit comment explaining why ignoring it is safe.",
              source: "correctness",
            });
          }
        }

        // 2. Async callback passed to `.forEach(...)`
        if (node.type === "call_expression" && added.has(startLine)) {
          const fn = node.childForFieldName("function");
          const args = node.childForFieldName("arguments");
          const prop = fn?.childForFieldName("property");
          const firstArg = args?.firstNamedChild;
          if (
            fn?.type === "member_expression" &&
            prop?.text === "forEach" &&
            firstArg &&
            (firstArg.type === "arrow_function" ||
              firstArg.type === "function_expression") &&
            firstArg.text.trimStart().startsWith("async")
          ) {
            findings.push({
              ruleId: "bug/async-foreach",
              category: "correctness",
              severity: "high",
              confidence: 0.96,
              path,
              startLine,
              endLine: startLine,
              side: "RIGHT",
              title: "`async` callback passed to `.forEach()` will not be awaited",
              message:
                "`Array.prototype.forEach` ignores returned Promises, causing race conditions and unhandled rejections. Use a `for...of` loop (sequential) or `await Promise.all(items.map(...))` (parallel).",
              source: "correctness",
            });
          }
        }

        // 3. Loose equality (`==` / `!=`) except idiomatic `== null` / `!= null`
        if (node.type === "binary_expression" && added.has(startLine)) {
          const op = node.childForFieldName("operator")?.text;
          const left = node.childForFieldName("left");
          const right = node.childForFieldName("right");
          if (
            (op === "==" || op === "!=") &&
            left?.text !== "null" &&
            right?.text !== "null" &&
            startLine === endLine
          ) {
            const lineText = headLines[startLine - 1] ?? "";
            const strictOp = op === "==" ? "===" : "!==";
            const colStart = node.startPosition.column;
            const colEnd = node.endPosition.column;
            const exprText = lineText.slice(colStart, colEnd);
            const replacedExpr = exprText.replace(
              op === "==" ? /==/ : /!=/,
              strictOp
            );
            const suggestedLine =
              lineText.slice(0, colStart) + replacedExpr + lineText.slice(colEnd);

            findings.push({
              ruleId: "bug/loose-equality",
              category: "correctness",
              severity: "medium",
              confidence: 0.92,
              path,
              startLine,
              endLine: startLine,
              side: "RIGHT",
              title: `Use strict equality (\`${strictOp}\`) instead of \`${op}\``,
              message:
                "Loose equality performs implicit type coercion that can cause subtle bugs. Use strict equality (`===` / `!==`).",
              suggestion:
                suggestedLine !== lineText
                  ? {
                      replacement: suggestedLine,
                      description: `Replace ${op} with ${strictOp}`,
                    }
                  : undefined,
              source: "correctness",
            });
          }
        }

        // 4. Duplicate keys in object literals
        if (node.type === "object" && touchesAddedLine()) {
          const seen = new Map<string, number>();
          for (const child of node.namedChildren) {
            if (child.type !== "pair") continue;
            const keyNode = child.childForFieldName("key");
            if (!keyNode || keyNode.type === "computed_property_name") continue;
            const key = keyNode.text.replace(/^["']|["']$/g, "");
            const lineNum = child.startPosition.row + 1;
            const firstSeen = seen.get(key);
            if (firstSeen !== undefined && added.has(lineNum)) {
              findings.push({
                ruleId: "bug/duplicate-key",
                category: "correctness",
                severity: "high",
                confidence: 0.97,
                path,
                startLine: lineNum,
                endLine: lineNum,
                side: "RIGHT",
                title: `Duplicate object property \`${key}\``,
                message: `Property \`${key}\` was already defined on line ${firstSeen}; this duplicate overwrites the previous value.`,
                source: "correctness",
              });
            } else {
              seen.set(key, lineNum);
            }
          }
        }

        // 5. `debugger;` statement
        if (node.type === "debugger_statement" && added.has(startLine)) {
          findings.push({
            ruleId: "bug/debug-artifact",
            category: "correctness",
            severity: "high",
            confidence: 0.99,
            path,
            startLine,
            endLine: startLine,
            side: "RIGHT",
            title: "Leftover `debugger` statement",
            message:
              "Remove `debugger` before merging so execution does not pause in dev tools or browsers.",
            suggestion: {
              replacement: "",
              description: "Remove debugger statement",
            },
            source: "correctness",
          });
        }
      }

      // --- Python ---
      if (language === "python") {
        // 1. Mutable default argument (`def f(x=[])` or `def f(x={})`)
        if (
          (node.type === "default_parameter" ||
            node.type === "typed_default_parameter") &&
          added.has(startLine)
        ) {
          const val = node.childForFieldName("value");
          if (
            val &&
            (val.type === "list" ||
              val.type === "dictionary" ||
              val.type === "set")
          ) {
            findings.push({
              ruleId: "bug/python-mutable-default",
              category: "correctness",
              severity: "high",
              confidence: 0.96,
              path,
              startLine,
              endLine: startLine,
              side: "RIGHT",
              title: "Mutable default argument in Python function signature",
              message:
                "Default arguments are evaluated once at function definition time, so mutating this container leaks state across calls. Default to `None` and initialize inside the function body.",
              source: "correctness",
            });
          }
        }

        // 2. Bare `except:` clause & empty `except: pass`
        if (node.type === "except_clause" && touchesAddedLine()) {
          const hasExceptionType = node.namedChildren.some(
            (c) => c.type !== "block" && c.type !== "comment"
          );
          if (!hasExceptionType && added.has(startLine)) {
            findings.push({
              ruleId: "bug/python-bare-except",
              category: "correctness",
              severity: "high",
              confidence: 0.95,
              path,
              startLine,
              endLine: startLine,
              side: "RIGHT",
              title: "Bare `except:` catches `SystemExit` and `KeyboardInterrupt`",
              message:
                "Catch a specific exception class (or at minimum `except Exception:`) instead of a bare `except:`.",
              source: "correctness",
            });
          }

          const block = node.namedChildren.find((c) => c.type === "block");
          const passStmt =
            block &&
            block.namedChildren.length === 1 &&
            block.namedChildren[0]?.type === "pass_statement"
              ? block.namedChildren[0]
              : null;
          if (passStmt && block && !hasCommentChild(block)) {
            const passLine = passStmt.startPosition.row + 1;
            const anchorLine = added.has(passLine) ? passLine : startLine;
            findings.push({
              ruleId: "bug/empty-catch",
              category: "correctness",
              severity: "medium",
              confidence: 0.9,
              path,
              startLine: anchorLine,
              endLine: anchorLine,
              side: "RIGHT",
              title: "`except: pass` silently swallows exceptions",
              message:
                "Handle or log the exception, or add a comment explaining why ignoring it is intentional.",
              source: "correctness",
            });
          }
        }
      }

      // --- Go ---
      if (language === "go") {
        if (
          node.type === "defer_statement" &&
          added.has(startLine) &&
          isInsideLoop(node)
        ) {
          findings.push({
            ruleId: "bug/go-defer-in-loop",
            category: "correctness",
            severity: "high",
            confidence: 0.92,
            path,
            startLine,
            endLine: startLine,
            side: "RIGHT",
            title: "`defer` called inside a `for` loop",
            message:
              "Deferred calls in Go run when the enclosing function returns, not at the end of each loop iteration — risking file descriptor / lock exhaustion. Extract the loop body into a helper function.",
            source: "correctness",
          });
        }
      }

      // --- Rust ---
      if (language === "rust" && !file.isTestFile) {
        if (node.type === "call_expression" && added.has(startLine)) {
          const fn = node.childForFieldName("function");
          if (
            fn?.type === "field_expression" &&
            fn.childForFieldName("field")?.text === "unwrap"
          ) {
            findings.push({
              ruleId: "bug/rust-unwrap-in-prod",
              category: "correctness",
              severity: "medium",
              confidence: 0.85,
              path,
              startLine,
              endLine: startLine,
              side: "RIGHT",
              title: "`.unwrap()` in non-test Rust code can panic at runtime",
              message:
                "Propagate errors with `?`, handle `None`/`Err` explicitly, or use `.expect(\"clear invariant\")` if panicking is genuinely intended.",
              source: "correctness",
            });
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

function runLineCorrectnessChecks(file: AnalyzedFileContext): RawFinding[] {
  const findings: RawFinding[] = [];
  const path = file.diff.path;
  const lang = file.language;

  for (const hunk of file.diff.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== "add" || line.newLine === null) continue;
      const content = line.content;
      const trimmed = content.trim();
      const ln = line.newLine;

      // 1. Accidental git merge conflict markers
      if (MERGE_CONFLICT_RE.test(content)) {
        findings.push({
          ruleId: "bug/merge-conflict-marker",
          category: "correctness",
          severity: "critical",
          confidence: 0.99,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Unresolved Git merge conflict marker committed",
          message:
            "Resolve the merge conflict and remove all `<<<<<<<`, `=======`, and `>>>>>>>` markers.",
          source: "correctness",
        });
      }

      if (trimmed.startsWith("//") || trimmed.startsWith("#")) continue;

      // 2. Python debugger calls
      if (
        lang === "python" &&
        (/\bbreakpoint\s*\(\s*\)/.test(content) ||
          /\bpdb\.set_trace\s*\(\s*\)/.test(content))
      ) {
        findings.push({
          ruleId: "bug/debug-artifact",
          category: "correctness",
          severity: "high",
          confidence: 0.98,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Leftover Python debugger breakpoint",
          message:
            "Remove `breakpoint()` / `pdb.set_trace()` before merging.",
          suggestion: {
            replacement: "",
            description: "Remove debugger breakpoint",
          },
          source: "correctness",
        });
      }

      // 3. console.log / console.debug in non-test, non-CLI code
      if (
        (lang === "typescript" || lang === "tsx" || lang === "javascript") &&
        !file.isTestFile &&
        !/(?:^|\/)(?:cli|bin|scripts)\//i.test(path) &&
        /\bconsole\.(?:log|debug)\s*\(/.test(content)
      ) {
        findings.push({
          ruleId: "bug/debug-artifact",
          category: "correctness",
          severity: "low",
          confidence: 0.8,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Debug `console.log` / `console.debug` statement added",
          message:
            "Remove temporary debug logging or replace it with your structured application logger.",
          source: "correctness",
        });
      }
    }
  }

  return findings;
}

/**
 * Deterministic Correctness & Bug-Pattern Analyzer combining multi-language
 * Tree-sitter AST checks with line-level merge-conflict and debug checks.
 */
export async function runCorrectnessAnalyzer(
  ctx: AnalyzerContext
): Promise<RawFinding[]> {
  if (!ctx.config.review.analyzers.correctness) return [];

  const findings: RawFinding[] = [];
  for (const file of ctx.files) {
    if (file.diff.status === "deleted") continue;
    findings.push(...runLineCorrectnessChecks(file));
    findings.push(...(await runAstCorrectnessChecks(ctx, file)));
  }
  return findings;
}
