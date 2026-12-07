import type {
  DiffHunk,
  DiffLine,
  FileChangeStatus,
  ParsedDiff,
  ParsedFileDiff,
} from "../types/diff.js";

const HUNK_HEADER_RE =
  /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))?$/;

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\t/g, "\t")
      .replace(/\\n/g, "\n");
  }
  return trimmed;
}

function stripDiffPrefix(raw: string): string {
  const cleaned = unquoteGitPath(raw);
  if (cleaned === "/dev/null") {
    return cleaned;
  }
  if (cleaned.startsWith("a/") || cleaned.startsWith("b/")) {
    return cleaned.slice(2);
  }
  return cleaned;
}

function parseDiffGitHeader(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice("diff --git ".length);
  // Handle quoted paths: "a/foo bar" "b/foo bar"
  if (rest.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)+)"\s+"((?:[^"\\]|\\.)+)"$/.exec(rest);
    if (match?.[1] && match[2]) {
      return {
        oldPath: stripDiffPrefix(`"${match[1]}"`),
        newPath: stripDiffPrefix(`"${match[2]}"`),
      };
    }
  }
  // Standard unquoted format: a/path b/path (supports spaces via " b/" boundary)
  const sepIndex = rest.indexOf(" b/");
  if (sepIndex !== -1 && rest.startsWith("a/")) {
    return {
      oldPath: rest.slice(2, sepIndex),
      newPath: rest.slice(sepIndex + 3),
    };
  }
  const parts = rest.split(/\s+/);
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return {
      oldPath: stripDiffPrefix(parts[0]),
      newPath: stripDiffPrefix(parts[1]),
    };
  }
  return null;
}

interface MutableFileState {
  oldPath: string | null;
  newPath: string | null;
  status: FileChangeStatus;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

function finalizeFile(state: MutableFileState): ParsedFileDiff | null {
  const resolvedPath =
    state.status === "deleted"
      ? state.oldPath ?? state.newPath
      : state.newPath ?? state.oldPath;
  if (!resolvedPath) {
    return null;
  }
  return {
    path: resolvedPath,
    oldPath: state.status === "added" ? null : state.oldPath,
    status: state.status,
    isBinary: state.isBinary,
    additions: state.additions,
    deletions: state.deletions,
    hunks: state.hunks,
  };
}

/**
 * Parse a standard git unified diff string into structured files, hunks, and
 * 1-based old/new line numbers.
 */
export function parseUnifiedDiff(rawDiff: string): ParsedDiff {
  const normalized = rawDiff.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  const files: ParsedFileDiff[] = [];
  let currentFile: MutableFileState | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLineCursor = 0;
  let newLineCursor = 0;
  let oldRemaining = 0;
  let newRemaining = 0;

  const pushCurrentFile = (): void => {
    if (currentFile) {
      const finalized = finalizeFile(currentFile);
      if (finalized) {
        files.push(finalized);
      }
      currentFile = null;
      currentHunk = null;
      oldRemaining = 0;
      newRemaining = 0;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    // Check if we are actively consuming lines inside an open hunk
    const insideActiveHunk =
      currentHunk !== null && (oldRemaining > 0 || newRemaining > 0);

    if (insideActiveHunk && currentFile && currentHunk) {
      if (line.startsWith("\\ No newline at end of file")) {
        continue;
      }
      if (line.startsWith("+")) {
        const diffLine: DiffLine = {
          type: "add",
          content: line.slice(1),
          oldLine: null,
          newLine: newLineCursor,
          hunkIndex: currentHunk.index,
        };
        currentHunk.lines.push(diffLine);
        currentFile.additions += 1;
        newLineCursor += 1;
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
      if (line.startsWith("-")) {
        const diffLine: DiffLine = {
          type: "delete",
          content: line.slice(1),
          oldLine: oldLineCursor,
          newLine: null,
          hunkIndex: currentHunk.index,
        };
        currentHunk.lines.push(diffLine);
        currentFile.deletions += 1;
        oldLineCursor += 1;
        oldRemaining = Math.max(0, oldRemaining - 1);
        continue;
      }
      if (line.startsWith(" ")) {
        const diffLine: DiffLine = {
          type: "context",
          content: line.slice(1),
          oldLine: oldLineCursor,
          newLine: newLineCursor,
          hunkIndex: currentHunk.index,
        };
        currentHunk.lines.push(diffLine);
        oldLineCursor += 1;
        newLineCursor += 1;
        oldRemaining = Math.max(0, oldRemaining - 1);
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
      // Some diff generators strip trailing spaces on empty context lines
      if (line === "" && oldRemaining > 0 && newRemaining > 0) {
        const diffLine: DiffLine = {
          type: "context",
          content: "",
          oldLine: oldLineCursor,
          newLine: newLineCursor,
          hunkIndex: currentHunk.index,
        };
        currentHunk.lines.push(diffLine);
        oldLineCursor += 1;
        newLineCursor += 1;
        oldRemaining = Math.max(0, oldRemaining - 1);
        newRemaining = Math.max(0, newRemaining - 1);
        continue;
      }
    }

    // Start of a new file diff
    if (line.startsWith("diff --git ")) {
      pushCurrentFile();
      const parsedHeader = parseDiffGitHeader(line);
      currentFile = {
        oldPath: parsedHeader?.oldPath ?? null,
        newPath: parsedHeader?.newPath ?? null,
        status: "modified",
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      continue;
    }

    // Handle raw unified diffs without a `diff --git` prefix (e.g., `diff -u`)
    if (!currentFile && line.startsWith("--- ")) {
      const oldP = stripDiffPrefix(line.slice(4).split("\t")[0] ?? "");
      currentFile = {
        oldPath: oldP === "/dev/null" ? null : oldP,
        newPath: null,
        status: oldP === "/dev/null" ? "added" : "modified",
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      continue;
    }

    if (!currentFile) {
      continue;
    }

    if (line.startsWith("new file mode ")) {
      currentFile.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      currentFile.status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      currentFile.status = "renamed";
      currentFile.oldPath = unquoteGitPath(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      currentFile.status = "renamed";
      currentFile.newPath = unquoteGitPath(line.slice("rename to ".length));
      continue;
    }
    if (
      line.startsWith("Binary files ") ||
      line === "GIT binary patch"
    ) {
      currentFile.isBinary = true;
      continue;
    }
    if (line.startsWith("--- ")) {
      const oldP = stripDiffPrefix(line.slice(4).split("\t")[0] ?? "");
      if (oldP === "/dev/null") {
        currentFile.status = "added";
        currentFile.oldPath = null;
      } else {
        currentFile.oldPath = oldP;
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const newP = stripDiffPrefix(line.slice(4).split("\t")[0] ?? "");
      if (newP === "/dev/null") {
        currentFile.status = "deleted";
        currentFile.newPath = null;
      } else {
        currentFile.newPath = newP;
      }
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1] ?? "0", 10);
      const oldCount =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3] ?? "0", 10);
      const newCount =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const header = (hunkMatch[5] ?? "").trim();

      currentHunk = {
        index: currentFile.hunks.length,
        oldStart,
        oldCount,
        newStart,
        newCount,
        header,
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      oldLineCursor = oldStart;
      newLineCursor = newStart;
      oldRemaining = oldCount;
      newRemaining = newCount;
    }
  }

  pushCurrentFile();

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  return { files, totalAdditions, totalDeletions };
}
