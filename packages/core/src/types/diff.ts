export type DiffLineType = "add" | "delete" | "context";

export type HunkSide = "LEFT" | "RIGHT";

export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffLine {
  type: DiffLineType;
  /** Raw line text without the leading +, -, or space prefix */
  content: string;
  /** 1-based line number in the old (base) file; null for added lines */
  oldLine: number | null;
  /** 1-based line number in the new (head) file; null for deleted lines */
  newLine: number | null;
  /** 0-based index of the hunk within the file diff */
  hunkIndex: number;
}

export interface DiffHunk {
  index: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Optional section header text following the closing @@ */
  header: string;
  lines: DiffLine[];
}

export interface ParsedFileDiff {
  /** Normalized new path (or old path when file was deleted) */
  path: string;
  /** Previous path when renamed or modified; null for newly added files */
  oldPath: string | null;
  status: FileChangeStatus;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface ParsedDiff {
  files: ParsedFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface DiffCoordinate {
  path: string;
  side: HunkSide;
  startLine: number;
  endLine: number;
}
