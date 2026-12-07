import type {
  DiffLine,
  HunkSide,
  ParsedDiff,
  ParsedFileDiff,
} from "../types/diff.js";

export interface IndexedLine {
  line: number;
  side: HunkSide;
  type: DiffLine["type"];
  hunkIndex: number;
  content: string;
}

export interface SuggestionValidationResult {
  valid: boolean;
  reason?: string;
}

interface FileLineIndex {
  file: ParsedFileDiff;
  rightLines: Map<number, IndexedLine>;
  leftLines: Map<number, IndexedLine>;
  addedLines: Set<number>;
  deletedLines: Set<number>;
}

/**
 * Deterministic coordinate lookup index for GitHub Pull Request diffs.
 * Prevents 422 Unprocessable Entity errors from `pulls.createReview` by
 * validating every inline comment and suggestion range against exact hunk bounds.
 */
export class DiffHunkIndex {
  private readonly files = new Map<string, FileLineIndex>();

  constructor(parsedDiff: ParsedDiff) {
    for (const file of parsedDiff.files) {
      const rightLines = new Map<number, IndexedLine>();
      const leftLines = new Map<number, IndexedLine>();
      const addedLines = new Set<number>();
      const deletedLines = new Set<number>();

      for (const hunk of file.hunks) {
        for (const diffLine of hunk.lines) {
          if (diffLine.newLine !== null) {
            rightLines.set(diffLine.newLine, {
              line: diffLine.newLine,
              side: "RIGHT",
              type: diffLine.type,
              hunkIndex: diffLine.hunkIndex,
              content: diffLine.content,
            });
            if (diffLine.type === "add") {
              addedLines.add(diffLine.newLine);
            }
          }
          if (diffLine.oldLine !== null) {
            leftLines.set(diffLine.oldLine, {
              line: diffLine.oldLine,
              side: "LEFT",
              type: diffLine.type,
              hunkIndex: diffLine.hunkIndex,
              content: diffLine.content,
            });
            if (diffLine.type === "delete") {
              deletedLines.add(diffLine.oldLine);
            }
          }
        }
      }

      this.files.set(file.path, {
        file,
        rightLines,
        leftLines,
        addedLines,
        deletedLines,
      });
    }
  }

  hasFile(path: string): boolean {
    return this.files.has(path);
  }

  getFile(path: string): ParsedFileDiff | undefined {
    return this.files.get(path)?.file;
  }

  getLine(path: string, side: HunkSide, line: number): IndexedLine | undefined {
    const entry = this.files.get(path);
    if (!entry) return undefined;
    return side === "RIGHT"
      ? entry.rightLines.get(line)
      : entry.leftLines.get(line);
  }

  isValidLine(path: string, side: HunkSide, line: number): boolean {
    return this.getLine(path, side, line) !== undefined;
  }

  isAddedLine(path: string, line: number): boolean {
    return this.files.get(path)?.addedLines.has(line) ?? false;
  }

  isDeletedLine(path: string, line: number): boolean {
    return this.files.get(path)?.deletedLines.has(line) ?? false;
  }

  getAddedLines(path: string): number[] {
    const entry = this.files.get(path);
    if (!entry) return [];
    return Array.from(entry.addedLines).sort((a, b) => a - b);
  }

  /**
   * Returns true if any line in [startLine, endLine] on RIGHT was added in the diff.
   */
  hasAnyAddedLineInRange(path: string, startLine: number, endLine: number): boolean {
    const entry = this.files.get(path);
    if (!entry) return false;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      if (entry.addedLines.has(ln)) return true;
    }
    return false;
  }

  /**
   * Validates that a single or multi-line GitHub comment anchor sits strictly
   * inside a single diff hunk on the given side.
   */
  isValidRange(
    path: string,
    side: HunkSide,
    startLine: number,
    endLine: number
  ): { valid: boolean; reason?: string } {
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
      return { valid: false, reason: "Line numbers must be integers" };
    }
    if (startLine < 1 || endLine < startLine) {
      return {
        valid: false,
        reason: `Invalid line range ${startLine}..${endLine}`,
      };
    }
    const entry = this.files.get(path);
    if (!entry) {
      return { valid: false, reason: `File '${path}' is not part of the PR diff` };
    }
    if (entry.file.isBinary) {
      return { valid: false, reason: `File '${path}' is binary` };
    }
    const map = side === "RIGHT" ? entry.rightLines : entry.leftLines;
    const startEntry = map.get(startLine);
    const endEntry = map.get(endLine);
    if (!startEntry) {
      return {
        valid: false,
        reason: `Line ${startLine} (${side}) is outside diff hunks for '${path}'`,
      };
    }
    if (!endEntry) {
      return {
        valid: false,
        reason: `Line ${endLine} (${side}) is outside diff hunks for '${path}'`,
      };
    }
    if (startEntry.hunkIndex !== endEntry.hunkIndex) {
      return {
        valid: false,
        reason: `Range ${startLine}..${endLine} spans multiple diff hunks`,
      };
    }
    // Verify every intermediate line also exists in that hunk on the same side
    for (let ln = startLine; ln <= endLine; ln += 1) {
      const lineEntry = map.get(ln);
      if (!lineEntry || lineEntry.hunkIndex !== startEntry.hunkIndex) {
        return {
          valid: false,
          reason: `Line ${ln} (${side}) is missing from hunk ${startEntry.hunkIndex}`,
        };
      }
    }
    return { valid: true };
  }

  /**
   * Validates a GitHub ```suggestion block against RIGHT-side hunk lines.
   */
  validateSuggestion(
    path: string,
    side: HunkSide,
    startLine: number,
    endLine: number,
    replacement: string
  ): SuggestionValidationResult {
    if (side !== "RIGHT") {
      return {
        valid: false,
        reason: "GitHub code suggestions are only supported on the RIGHT side",
      };
    }
    const rangeCheck = this.isValidRange(path, "RIGHT", startLine, endLine);
    if (!rangeCheck.valid) {
      return rangeCheck;
    }
    if (replacement.includes("```")) {
      return {
        valid: false,
        reason: "Suggestion replacement contains triple backticks",
      };
    }
    const originalLines: string[] = [];
    for (let ln = startLine; ln <= endLine; ln += 1) {
      const indexed = this.getLine(path, "RIGHT", ln);
      if (indexed) originalLines.push(indexed.content);
    }
    if (originalLines.join("\n") === replacement) {
      return {
        valid: false,
        reason: "Suggestion replacement is identical to existing lines",
      };
    }
    return { valid: true };
  }
}
