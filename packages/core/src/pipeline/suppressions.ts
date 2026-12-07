export interface SuppressionWarning {
  line: number;
  raw: string;
  reason: string;
}

export interface SuppressionTable {
  /** If true, all rules are ignored for the entire file */
  ignoreAllFile: boolean;
  /** Specific rule IDs ignored for the entire file */
  fileRules: Set<string>;
  /** Map from 1-based line number -> Set of rule IDs ("*" means all rules) */
  lineRules: Map<number, Set<string>>;
  /** Warnings emitted for malformed reviewbot-ignore directives */
  warnings: SuppressionWarning[];
}

const DIRECTIVE_RE =
  /(?:\/\/|#|\/\*|<!--|--)\s*reviewbot-ignore(?<scope>-next-line|-file)?(?=$|[\s:*/-])(?<rest>[^\r\n]*)/;

const VALID_RULE_TOKEN_RE = /^[a-zA-Z0-9_./-]+$/;

function parseRuleList(
  rawRest: string | undefined,
  lineNumber: number,
  rawLine: string
): { rules: string[]; warning?: SuppressionWarning } {
  if (!rawRest) return { rules: ["*"] };

  // Strip closing block/HTML comment delimiters
  const cleaned = rawRest.replace(/(?:\*\/|-->)\s*$/, "").trim();
  if (cleaned.length === 0) {
    return { rules: ["*"] };
  }

  // If the line starts immediately with a justification delimiter (`--` or `:`), treat as wildcard
  if (/^(?:--(?:\s|$)|:)/.test(cleaned)) {
    return { rules: ["*"] };
  }

  // Split off free-form justification text (which may contain parentheses, apostrophes, URLs, etc.)
  const beforeReason = cleaned.split(/\s+--(?:\s+|$)|\s*:\s*/)[0]?.trim() ?? "";
  if (beforeReason.length === 0) {
    return { rules: ["*"] };
  }

  const rawTokens = beforeReason
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  const valid: string[] = [];
  const invalid: string[] = [];
  for (const token of rawTokens) {
    if (VALID_RULE_TOKEN_RE.test(token)) {
      valid.push(token);
    } else {
      invalid.push(token);
    }
  }

  if (invalid.length > 0) {
    return {
      rules: valid,
      warning: {
        line: lineNumber,
        raw: rawLine.trim(),
        reason: `Unrecognized rule token(s) before justification delimiter: ${invalid.join(", ")}. Separate explanations with \`--\` (e.g., \`reviewbot-ignore-next-line rule/id -- reason\`).`,
      },
    };
  }

  return { rules: valid.length > 0 ? valid : ["*"] };
}

function addLineSuppression(
  map: Map<number, Set<string>>,
  lineNumber: number,
  rules: readonly string[]
): void {
  if (rules.length === 0) return;
  let set = map.get(lineNumber);
  if (!set) {
    set = new Set<string>();
    map.set(lineNumber, set);
  }
  for (const rule of rules) {
    set.add(rule);
  }
}

/**
 * Parses inline `reviewbot-ignore`, `reviewbot-ignore-next-line`, and
 * `reviewbot-ignore-file` directives from source file content.
 * Supports free-form justifications containing punctuation after `--` or `:`.
 */
export function parseSuppressions(fileContent: string): SuppressionTable {
  const table: SuppressionTable = {
    ignoreAllFile: false,
    fileRules: new Set<string>(),
    lineRules: new Map<number, Set<string>>(),
    warnings: [],
  };

  const lines = fileContent.replace(/\r\n/g, "\n").split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const text = lines[idx] ?? "";
    if (!text.includes("reviewbot-ignore")) continue;

    const match = DIRECTIVE_RE.exec(text);
    if (!match?.groups) continue;

    const scope = match.groups.scope ?? "";
    const { rules, warning } = parseRuleList(match.groups.rest, lineNum, text);
    if (warning) {
      table.warnings.push(warning);
    }
    if (rules.length === 0) continue;

    if (scope === "-file" && lineNum <= 15) {
      if (rules.includes("*")) {
        table.ignoreAllFile = true;
      } else {
        for (const r of rules) table.fileRules.add(r);
      }
    } else if (scope === "-next-line") {
      addLineSuppression(table.lineRules, lineNum + 1, rules);
    } else if (scope === "") {
      addLineSuppression(table.lineRules, lineNum, rules);
    }
  }

  return table;
}

/**
 * Checks whether a finding at [startLine, endLine] with `ruleId` is suppressed.
 */
export function isSuppressed(
  table: SuppressionTable | undefined,
  ruleId: string,
  startLine?: number,
  endLine?: number
): string | null {
  if (!table) return null;
  if (table.ignoreAllFile) {
    return "Suppressed by reviewbot-ignore-file directive";
  }
  if (table.fileRules.has(ruleId)) {
    return `Suppressed by reviewbot-ignore-file (${ruleId})`;
  }
  if (startLine === undefined) return null;
  const end = endLine ?? startLine;
  for (let ln = startLine; ln <= end; ln += 1) {
    const rules = table.lineRules.get(ln);
    if (!rules) continue;
    if (rules.has("*")) {
      return `Suppressed by inline reviewbot-ignore at line ${ln}`;
    }
    if (rules.has(ruleId)) {
      return `Suppressed by inline reviewbot-ignore (${ruleId}) at line ${ln}`;
    }
  }
  return null;
}
