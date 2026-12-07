export interface SuppressionTable {
  /** If true, all rules are ignored for the entire file */
  ignoreAllFile: boolean;
  /** Specific rule IDs ignored for the entire file */
  fileRules: Set<string>;
  /** Map from 1-based line number -> Set of rule IDs ("*" means all rules) */
  lineRules: Map<number, Set<string>>;
}

const DIRECTIVE_RE =
  /(?:\/\/|#|\/\*|--)\s*reviewbot-ignore(?<scope>-next-line|-file)?(?:\s+(?<rules>[a-zA-Z0-9_.,/\-\s]+?))?(?:\s*\*\/|\s*$)/;

function parseRuleList(rawRules: string | undefined): string[] {
  if (!rawRules) return ["*"];
  // Stop at `--` or `:` explanation delimiter if the developer wrote a justification
  const beforeReason = rawRules.split(/\s+--\s+|\s*:\s*/)[0] ?? "";
  const tokens = beforeReason
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && /^[a-zA-Z0-9_./-]+$/.test(t));
  return tokens.length > 0 ? tokens : ["*"];
}

function addLineSuppression(
  map: Map<number, Set<string>>,
  lineNumber: number,
  rules: readonly string[]
): void {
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
 */
export function parseSuppressions(fileContent: string): SuppressionTable {
  const table: SuppressionTable = {
    ignoreAllFile: false,
    fileRules: new Set<string>(),
    lineRules: new Map<number, Set<string>>(),
  };

  const lines = fileContent.replace(/\r\n/g, "\n").split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const text = lines[idx] ?? "";
    if (!text.includes("reviewbot-ignore")) continue;

    const match = DIRECTIVE_RE.exec(text);
    if (!match?.groups) continue;

    const scope = match.groups.scope ?? "";
    const rules = parseRuleList(match.groups.rules);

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
