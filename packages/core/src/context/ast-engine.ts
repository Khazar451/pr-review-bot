import { createRequire } from "node:module";
import * as path from "node:path";
import Parser from "web-tree-sitter";
import type {
  AstFileAnalysis,
  AstImport,
  AstQueryMatch,
  AstSymbol,
  SupportedLanguage,
} from "../types/context.js";

const require = createRequire(import.meta.url);

const WASM_GRAMMAR_MAP: Partial<Record<SupportedLanguage, string>> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
  go: "tree-sitter-go.wasm",
  rust: "tree-sitter-rust.wasm",
  java: "tree-sitter-java.wasm",
};

export function detectLanguage(filePath: string): SupportedLanguage {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
    case ".jsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".py":
    case ".pyi":
      return "python";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".java":
      return "java";
    case ".yml":
    case ".yaml":
      return "yaml";
    default:
      return "unknown";
  }
}

const NESTED_FN_TYPES = new Set([
  "function_declaration",
  "function_expression",
  "arrow_function",
  "method_definition",
  "function_definition",
  "lambda",
  "func_literal",
  "closure_expression",
  "lambda_expression",
]);

const BRANCH_NODE_TYPES = new Set([
  "if_statement",
  "elif_clause",
  "if_expression",
  "for_statement",
  "for_in_statement",
  "for_expression",
  "enhanced_for_statement",
  "while_statement",
  "while_expression",
  "do_statement",
  "switch_case",
  "case_clause",
  "expression_case",
  "type_case",
  "communication_case",
  "match_arm",
  "switch_block_statement_group",
  "catch_clause",
  "except_clause",
  "ternary_expression",
  "conditional_expression",
  "conditional_operator",
]);

const NESTING_NODE_TYPES = new Set([
  "if_statement",
  "if_expression",
  "for_statement",
  "for_in_statement",
  "for_expression",
  "enhanced_for_statement",
  "while_statement",
  "while_expression",
  "do_statement",
  "switch_statement",
  "expression_switch_statement",
  "type_switch_statement",
  "match_expression",
  "match_statement",
  "try_statement",
  "catch_clause",
  "except_clause",
]);

function computeComplexityAndNesting(fnNode: Parser.SyntaxNode): {
  cyclomaticComplexity: number;
  maxNestingDepth: number;
} {
  let complexity = 1;
  let maxDepth = 0;

  const visit = (node: Parser.SyntaxNode, depth: number, isRoot: boolean): void => {
    if (!isRoot && NESTED_FN_TYPES.has(node.type)) {
      return;
    }

    // Check cyclomatic branch contribution
    if (BRANCH_NODE_TYPES.has(node.type)) {
      complexity += 1;
    } else if (
      node.type === "binary_expression" ||
      node.type === "boolean_operator" ||
      node.type === "logical_expression"
    ) {
      const opNode = node.childForFieldName("operator") ?? node.children[1];
      const op = opNode?.text;
      if (op === "&&" || op === "||" || op === "??" || op === "and" || op === "or") {
        complexity += 1;
      }
    }

    // Track nesting depth (avoid double-counting `else if`)
    let nextDepth = depth;
    const isElseIf =
      node.type === "if_statement" &&
      node.parent?.type === "else_clause";
    if (!isRoot && NESTING_NODE_TYPES.has(node.type) && !isElseIf) {
      nextDepth = depth + 1;
      if (nextDepth > maxDepth) {
        maxDepth = nextDepth;
      }
    }

    for (const child of node.namedChildren) {
      visit(child, nextDepth, false);
    }
  };

  visit(fnNode, 0, true);
  return { cyclomaticComplexity: complexity, maxNestingDepth: maxDepth };
}

function countParameters(
  fnNode: Parser.SyntaxNode,
  language: SupportedLanguage
): { total: number; required: number } {
  const paramsNode =
    fnNode.childForFieldName("parameters") ??
    fnNode.namedChildren.find(
      (c) => c.type === "formal_parameters" || c.type === "parameters"
    );
  if (!paramsNode) return { total: 0, required: 0 };

  let total = 0;
  let required = 0;

  for (const child of paramsNode.namedChildren) {
    if (language === "python") {
      if (child.type === "comment") continue;
      const text = child.text.trim();
      if (total === 0 && (text === "self" || text === "cls")) continue;
      if (
        child.type === "default_parameter" ||
        child.type === "typed_default_parameter" ||
        child.type === "list_splat_pattern" ||
        child.type === "dictionary_splat_pattern"
      ) {
        total += 1;
      } else if (
        child.type === "identifier" ||
        child.type === "typed_parameter"
      ) {
        total += 1;
        required += 1;
      }
      continue;
    }

    if (language === "go") {
      if (child.type === "parameter_declaration") {
        // Grouped params like `a, b int` have multiple identifier children
        const idCount = child.namedChildren.filter(
          (c) => c.type === "identifier"
        ).length;
        const count = Math.max(1, idCount);
        total += count;
        required += count;
      } else if (child.type === "variadic_parameter_declaration") {
        total += 1;
      }
      continue;
    }

    if (language === "rust") {
      if (child.type === "self_parameter") continue;
      if (child.type === "parameter") {
        total += 1;
        required += 1;
      }
      continue;
    }

    if (language === "java") {
      if (child.type === "formal_parameter") {
        total += 1;
        required += 1;
      } else if (child.type === "spread_parameter") {
        total += 1;
      }
      continue;
    }

    // TypeScript / TSX / JavaScript
    if (
      child.type === "optional_parameter" ||
      child.type === "assignment_pattern" ||
      child.type === "rest_pattern"
    ) {
      total += 1;
    } else if (child.type === "required_parameter") {
      total += 1;
      // Check if required_parameter has an initializer (`= defaultVal`) or rest pattern
      const hasDefault = child.children.some((c) => c.text === "=");
      const hasRest = child.namedChildren.some((c) => c.type === "rest_pattern");
      if (!hasDefault && !hasRest) {
        required += 1;
      }
    } else if (
      child.type === "identifier" ||
      child.type === "object_pattern" ||
      child.type === "array_pattern"
    ) {
      total += 1;
      required += 1;
    }
  }

  return { total, required };
}

function unquoteString(raw: string): string {
  return raw.replace(/^["'`]|["'`]$/g, "");
}

function isJsExported(node: Parser.SyntaxNode): boolean {
  let curr: Parser.SyntaxNode | null = node.parent;
  while (curr) {
    if (curr.type === "export_statement") return true;
    if (
      curr.type === "statement_block" ||
      curr.type === "function_declaration" ||
      curr.type === "arrow_function"
    ) {
      return false;
    }
    curr = curr.parent;
  }
  return false;
}

function extractSymbolsAndImports(
  root: Parser.SyntaxNode,
  language: SupportedLanguage
): { symbols: AstSymbol[]; imports: AstImport[] } {
  const symbols: AstSymbol[] = [];
  const imports: AstImport[] = [];

  const pushFunctionSymbol = (
    node: Parser.SyntaxNode,
    name: string,
    kind: AstSymbol["kind"],
    exported: boolean
  ): void => {
    const startLine = node.startPosition.row + 1;
    const endLine = node.endPosition.row + 1;
    const { total, required } = countParameters(node, language);
    const { cyclomaticComplexity, maxNestingDepth } =
      computeComplexityAndNesting(node);
    symbols.push({
      name,
      kind,
      exported,
      startLine,
      endLine,
      paramCount: total,
      requiredParamCount: required,
      cyclomaticComplexity,
      maxNestingDepth,
      bodyLines: endLine - startLine + 1,
    });
  };

  const pushTypeOrClassSymbol = (
    node: Parser.SyntaxNode,
    name: string,
    kind: AstSymbol["kind"],
    exported: boolean
  ): void => {
    const startLine = node.startPosition.row + 1;
    const endLine = node.endPosition.row + 1;
    symbols.push({
      name,
      kind,
      exported,
      startLine,
      endLine,
      paramCount: 0,
      requiredParamCount: 0,
      cyclomaticComplexity: 1,
      maxNestingDepth: 0,
      bodyLines: endLine - startLine + 1,
    });
  };

  const walk = (node: Parser.SyntaxNode): void => {
    // --- Imports ---
    if (
      language === "typescript" ||
      language === "tsx" ||
      language === "javascript"
    ) {
      if (node.type === "import_statement") {
        const src = node.childForFieldName("source");
        if (src) {
          imports.push({
            source: unquoteString(src.text),
            line: node.startPosition.row + 1,
            raw: node.text,
          });
        }
      } else if (node.type === "export_statement") {
        const src = node.childForFieldName("source");
        if (src) {
          imports.push({
            source: unquoteString(src.text),
            line: node.startPosition.row + 1,
            raw: node.text,
          });
        }
      } else if (node.type === "call_expression") {
        const fn = node.childForFieldName("function");
        const args = node.childForFieldName("arguments");
        if (
          fn &&
          (fn.text === "require" || fn.type === "import") &&
          args?.firstNamedChild?.type === "string"
        ) {
          imports.push({
            source: unquoteString(args.firstNamedChild.text),
            line: node.startPosition.row + 1,
            raw: node.text,
          });
        }
      }
    } else if (language === "python") {
      if (node.type === "import_statement") {
        for (const child of node.namedChildren) {
          if (child.type === "dotted_name" || child.type === "aliased_import") {
            const modName =
              child.type === "aliased_import"
                ? child.childForFieldName("name")?.text ?? child.text
                : child.text;
            imports.push({
              source: modName,
              line: node.startPosition.row + 1,
              raw: node.text,
            });
          }
        }
      } else if (node.type === "import_from_statement") {
        const modNode = node.childForFieldName("module_name");
        if (modNode) {
          imports.push({
            source: modNode.text,
            line: node.startPosition.row + 1,
            raw: node.text,
          });
        }
      }
    } else if (language === "go") {
      if (node.type === "import_spec") {
        const pathNode = node.childForFieldName("path");
        if (pathNode) {
          imports.push({
            source: unquoteString(pathNode.text),
            line: node.startPosition.row + 1,
            raw: node.text,
          });
        }
      }
    } else if (language === "rust") {
      if (node.type === "use_declaration") {
        const arg = node.childForFieldName("argument");
        if (arg) {
          imports.push({
            source: arg.text,
            line: node.startPosition.row + 1,
            raw: node.text,
          });
        }
      }
    } else if (language === "java") {
      if (node.type === "import_declaration") {
        const scoped = node.namedChildren.find(
          (c) => c.type === "scoped_identifier" || c.type === "identifier"
        );
        if (scoped) {
          imports.push({
            source: scoped.text,
            line: node.startPosition.row + 1,
            raw: node.text,
          });
        }
      }
    }

    // --- Symbols ---
    if (
      language === "typescript" ||
      language === "tsx" ||
      language === "javascript"
    ) {
      if (node.type === "function_declaration") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          pushFunctionSymbol(node, name, "function", isJsExported(node));
        }
      } else if (node.type === "method_definition") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          const classNode = node.parent?.parent;
          const exported = classNode ? isJsExported(classNode) : false;
          pushFunctionSymbol(node, name, "method", exported);
        }
      } else if (node.type === "variable_declarator") {
        const nameNode = node.childForFieldName("name");
        const valNode = node.childForFieldName("value");
        if (
          nameNode?.type === "identifier" &&
          valNode &&
          (valNode.type === "arrow_function" ||
            valNode.type === "function_expression")
        ) {
          const isTopLevel =
            node.parent?.parent?.type === "program" ||
            node.parent?.parent?.type === "export_statement";
          if (isTopLevel) {
            pushFunctionSymbol(
              valNode,
              nameNode.text,
              "function",
              isJsExported(node)
            );
          }
        }
      } else if (node.type === "class_declaration") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          pushTypeOrClassSymbol(node, name, "class", isJsExported(node));
        }
      } else if (node.type === "interface_declaration") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          pushTypeOrClassSymbol(node, name, "interface", isJsExported(node));
        }
      } else if (node.type === "type_alias_declaration") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          pushTypeOrClassSymbol(node, name, "type", isJsExported(node));
        }
      }
    } else if (language === "python") {
      if (node.type === "function_definition") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          const isMethod =
            node.parent?.type === "block" &&
            node.parent.parent?.type === "class_definition";
          const isTopLevel =
            node.parent?.type === "module" ||
            (node.parent?.type === "decorated_definition" &&
              node.parent.parent?.type === "module");
          const exported = (isTopLevel || isMethod) && !name.startsWith("_");
          pushFunctionSymbol(
            node,
            name,
            isMethod ? "method" : "function",
            exported
          );
        }
      } else if (node.type === "class_definition") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          pushTypeOrClassSymbol(node, name, "class", !name.startsWith("_"));
        }
      }
    } else if (language === "go") {
      if (
        node.type === "function_declaration" ||
        node.type === "method_declaration"
      ) {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          pushFunctionSymbol(
            node,
            name,
            node.type === "method_declaration" ? "method" : "function",
            /^[A-Z]/.test(name)
          );
        }
      } else if (node.type === "type_spec") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          pushTypeOrClassSymbol(node, name, "type", /^[A-Z]/.test(name));
        }
      }
    } else if (language === "rust") {
      if (node.type === "function_item") {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          const vis = node.namedChildren.find(
            (c) => c.type === "visibility_modifier"
          );
          const isMethod = node.parent?.parent?.type === "impl_item";
          pushFunctionSymbol(
            node,
            name,
            isMethod ? "method" : "function",
            Boolean(vis?.text.startsWith("pub"))
          );
        }
      } else if (
        node.type === "struct_item" ||
        node.type === "enum_item" ||
        node.type === "trait_item"
      ) {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          const vis = node.namedChildren.find(
            (c) => c.type === "visibility_modifier"
          );
          pushTypeOrClassSymbol(
            node,
            name,
            node.type === "trait_item" ? "interface" : "class",
            Boolean(vis?.text.startsWith("pub"))
          );
        }
      }
    } else if (language === "java") {
      if (
        node.type === "method_declaration" ||
        node.type === "constructor_declaration"
      ) {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          const mods = node.namedChildren.find((c) => c.type === "modifiers");
          pushFunctionSymbol(
            node,
            name,
            "method",
            Boolean(mods?.text.includes("public"))
          );
        }
      } else if (
        node.type === "class_declaration" ||
        node.type === "interface_declaration"
      ) {
        const name = node.childForFieldName("name")?.text;
        if (name) {
          const mods = node.namedChildren.find((c) => c.type === "modifiers");
          pushTypeOrClassSymbol(
            node,
            name,
            node.type === "interface_declaration" ? "interface" : "class",
            Boolean(mods?.text.includes("public"))
          );
        }
      }
    }

    for (const child of node.namedChildren) {
      walk(child);
    }
  };

  walk(root);
  return { symbols, imports };
}

/**
 * Multi-language WebAssembly Tree-sitter AST engine with lazy grammar caching
 * and automatic WASM tree memory cleanup.
 */
export class AstEngine {
  private initPromise: Promise<void> | null = null;
  private readonly languages = new Map<SupportedLanguage, Parser.Language>();
  private readonly loadingPromises = new Map<
    SupportedLanguage,
    Promise<Parser.Language | null>
  >();

  async ensureInitialized(): Promise<void> {
    if (!this.initPromise) {
      const coreWasmPath = require.resolve("web-tree-sitter/tree-sitter.wasm");
      this.initPromise = Parser.init({
        locateFile: () => coreWasmPath,
      });
    }
    await this.initPromise;
  }

  async loadLanguage(
    language: SupportedLanguage
  ): Promise<Parser.Language | null> {
    const wasmFile = WASM_GRAMMAR_MAP[language];
    if (!wasmFile) return null;

    const cached = this.languages.get(language);
    if (cached) return cached;

    const existingPromise = this.loadingPromises.get(language);
    if (existingPromise) return existingPromise;

    const promise = (async () => {
      try {
        await this.ensureInitialized();
        const wasmPath = require.resolve(`tree-sitter-wasms/out/${wasmFile}`);
        const langObj = await Parser.Language.load(wasmPath);
        this.languages.set(language, langObj);
        return langObj;
      } catch {
        return null;
      } finally {
        this.loadingPromises.delete(language);
      }
    })();

    this.loadingPromises.set(language, promise);
    return promise;
  }

  /**
   * Executes a callback with a parsed Tree-sitter syntax tree and guarantees
   * WASM memory (`parser.delete()` and `tree.delete()`) is freed afterwards.
   */
  async withParsedTree<T>(
    filePath: string,
    content: string,
    fn: (ctx: {
      tree: Parser.Tree;
      lang: Parser.Language;
      language: SupportedLanguage;
    }) => T
  ): Promise<T | null> {
    const language = detectLanguage(filePath);
    const lang = await this.loadLanguage(language);
    if (!lang) return null;

    const parser = new Parser();
    let tree: Parser.Tree | null = null;
    try {
      parser.setLanguage(lang);
      tree = parser.parse(content);
      return fn({ tree, lang, language });
    } catch {
      return null;
    } finally {
      if (tree) tree.delete();
      parser.delete();
    }
  }

  /**
   * Parses a file and extracts symbols, complexity/nesting metrics, and imports.
   */
  async analyzeFile(filePath: string, content: string): Promise<AstFileAnalysis> {
    const language = detectLanguage(filePath);
    const result = await this.withParsedTree(filePath, content, ({ tree }) =>
      extractSymbolsAndImports(tree.rootNode, language)
    );

    if (!result) {
      return {
        path: filePath,
        language,
        parsedWithTreeSitter: false,
        symbols: [],
        imports: [],
      };
    }

    return {
      path: filePath,
      language,
      parsedWithTreeSitter: true,
      symbols: result.symbols,
      imports: result.imports,
    };
  }

  /**
   * Runs a Tree-sitter S-expression query against a source file and returns
   * 1-based line/column capture locations.
   */
  async runQuery(
    filePath: string,
    content: string,
    querySource: string,
    captureFilter?: string
  ): Promise<AstQueryMatch[]> {
    const matches = await this.withParsedTree(
      filePath,
      content,
      ({ tree, lang }) => {
        const query = lang.query(querySource);
        try {
          const captures = query.captures(tree.rootNode);
          const out: AstQueryMatch[] = [];
          for (const cap of captures) {
            if (captureFilter && cap.name !== captureFilter) continue;
            out.push({
              captureName: cap.name,
              text: cap.node.text,
              startLine: cap.node.startPosition.row + 1,
              endLine: cap.node.endPosition.row + 1,
              startColumn: cap.node.startPosition.column + 1,
              endColumn: cap.node.endPosition.column + 1,
            });
          }
          return out;
        } finally {
          query.delete();
        }
      }
    );

    return matches ?? [];
  }
}

let defaultAstEngine: AstEngine | null = null;

export function getDefaultAstEngine(): AstEngine {
  if (!defaultAstEngine) {
    defaultAstEngine = new AstEngine();
  }
  return defaultAstEngine;
}
