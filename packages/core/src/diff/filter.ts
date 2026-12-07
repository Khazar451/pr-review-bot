import { minimatch } from "minimatch";
import type { ParsedFileDiff } from "../types/diff.js";

export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  "package-lock.json",
  "**/package-lock.json",
  "pnpm-lock.yaml",
  "**/pnpm-lock.yaml",
  "yarn.lock",
  "**/yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "**/Cargo.lock",
  "poetry.lock",
  "**/poetry.lock",
  "Pipfile.lock",
  "go.sum",
  "**/go.sum",
  "composer.lock",
  "Gemfile.lock",
  "*.min.js",
  "**/*.min.js",
  "*.min.css",
  "**/*.min.css",
  "*.map",
  "**/*.map",
  "dist/**",
  "**/dist/**",
  "build/**",
  "**/build/**",
  "coverage/**",
  "**/coverage/**",
  "vendor/**",
  "**/vendor/**",
  "node_modules/**",
  "**/node_modules/**",
  "*.pb.go",
  "**/*.pb.go",
  "*.pb.ts",
  "**/*.pb.ts",
  "*_pb2.py",
  "**/*_pb2.py",
  "*.generated.*",
  "**/*.generated.*",
  "*.snap",
  "**/*.snap",
  "*.svg",
  "**/*.svg",
  "*.png",
  "*.jpg",
  "*.jpeg",
  "*.gif",
  "*.webp",
  "*.ico",
  "*.pdf",
  "*.woff",
  "*.woff2",
  "*.ttf",
  "*.eot",
  "*.wasm",
];

export function matchesAnyGlob(filePath: string, patterns: readonly string[]): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return patterns.some((pattern) =>
    minimatch(normalized, pattern, { dot: true, nocase: false })
  );
}

export function isIgnoredFile(
  file: Pick<ParsedFileDiff, "path" | "isBinary">,
  extraIgnorePatterns: readonly string[] = []
): boolean {
  if (file.isBinary) return true;
  if (matchesAnyGlob(file.path, DEFAULT_IGNORE_PATTERNS)) return true;
  if (extraIgnorePatterns.length > 0 && matchesAnyGlob(file.path, extraIgnorePatterns)) {
    return true;
  }
  return false;
}

export function filterDiffFiles(
  files: readonly ParsedFileDiff[],
  extraIgnorePatterns: readonly string[] = []
): { included: ParsedFileDiff[]; ignored: ParsedFileDiff[] } {
  const included: ParsedFileDiff[] = [];
  const ignored: ParsedFileDiff[] = [];
  for (const file of files) {
    if (isIgnoredFile(file, extraIgnorePatterns)) {
      ignored.push(file);
    } else {
      included.push(file);
    }
  }
  return { included, ignored };
}
