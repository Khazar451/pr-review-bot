import type { WalkthroughSymbolChange } from "./review.js";

export type SupportedLanguage =
  | "typescript"
  | "tsx"
  | "javascript"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "yaml"
  | "unknown";

export type CodebaseRef = "base" | "head";

export interface CodebaseProvider {
  /** Read UTF-8 content of a repo-relative file path at base or head revision */
  readFile(path: string, ref?: CodebaseRef): Promise<string | null>;
  /** List all repo-relative file paths at head revision */
  listFiles(): Promise<string[]>;
  /** Check whether a repo-relative file path exists */
  fileExists(path: string, ref?: CodebaseRef): Promise<boolean>;
}

export interface AstSymbol {
  name: string;
  kind: WalkthroughSymbolChange["kind"];
  exported: boolean;
  /** 1-based start line */
  startLine: number;
  /** 1-based end line */
  endLine: number;
  paramCount: number;
  requiredParamCount: number;
  cyclomaticComplexity: number;
  maxNestingDepth: number;
  bodyLines: number;
}

export interface AstImport {
  source: string;
  /** 1-based line number */
  line: number;
  raw: string;
}

export interface AstQueryMatch {
  captureName: string;
  text: string;
  startLine: number;
  endLine: number;
  startColumn: number;
  endColumn: number;
}

export interface AstFileAnalysis {
  path: string;
  language: SupportedLanguage;
  parsedWithTreeSitter: boolean;
  symbols: AstSymbol[];
  imports: AstImport[];
}

export interface BreakingExportChange {
  path: string;
  symbolName: string;
  kind: AstSymbol["kind"];
  changeType: "removed" | "added-required-params";
  baseRequiredParams?: number;
  headRequiredParams?: number;
  headStartLine?: number;
}
