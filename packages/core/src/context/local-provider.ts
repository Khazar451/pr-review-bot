import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { CodebaseProvider, CodebaseRef } from "../types/context.js";
import { normalizeRepoPath } from "./provider.js";

const execFileAsync = promisify(execFile);

export interface LocalFsProviderOptions {
  rootDir: string;
  /** Optional git ref for base files (e.g. "HEAD", "origin/main", or a commit SHA) */
  baseRef?: string;
  /** Optional git ref for head files; if omitted, reads directly from working tree */
  headRef?: string;
  /** Maximum file size in bytes to read (default 1 MB) */
  maxFileBytes?: number;
}

const SKIP_WALK_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  "target",
  "__pycache__",
  ".venv",
  "venv",
]);

/**
 * CodebaseProvider backed by a local workspace / git checkout.
 * Used by both the CLI and the GitHub Action adapter for zero-latency file reads.
 */
export class LocalFsCodebaseProvider implements CodebaseProvider {
  private readonly rootDir: string;
  private readonly baseRef?: string;
  private readonly headRef?: string;
  private readonly maxFileBytes: number;

  constructor(options: LocalFsProviderOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.baseRef = options.baseRef;
    this.headRef = options.headRef;
    this.maxFileBytes = options.maxFileBytes ?? 1024 * 1024;
  }

  private resolveSafePath(repoPath: string): string | null {
    const normalized = normalizeRepoPath(repoPath);
    const resolved = path.resolve(this.rootDir, normalized);
    if (
      resolved !== this.rootDir &&
      !resolved.startsWith(`${this.rootDir}${path.sep}`)
    ) {
      return null;
    }
    return resolved;
  }

  private async readFromGit(gitRef: string, repoPath: string): Promise<string | null> {
    const normalized = normalizeRepoPath(repoPath);
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["show", `${gitRef}:${normalized}`],
        {
          cwd: this.rootDir,
          maxBuffer: Math.max(this.maxFileBytes * 2, 2 * 1024 * 1024),
        }
      );
      return stdout;
    } catch {
      return null;
    }
  }

  async readFile(repoPath: string, ref: CodebaseRef = "head"): Promise<string | null> {
    const normalized = normalizeRepoPath(repoPath);

    if (ref === "base") {
      if (!this.baseRef) return null;
      return this.readFromGit(this.baseRef, normalized);
    }

    if (this.headRef) {
      return this.readFromGit(this.headRef, normalized);
    }

    const abs = this.resolveSafePath(normalized);
    if (!abs) return null;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile() || stat.size > this.maxFileBytes) {
        return null;
      }
      return await fs.readFile(abs, "utf8");
    } catch {
      return null;
    }
  }

  async listFiles(): Promise<string[]> {
    // Prefer fast git ls-files when inside a git repo
    try {
      const args = this.headRef
        ? ["ls-tree", "-r", "--name-only", this.headRef]
        : ["ls-files", "--cached", "--others", "--exclude-standard"];
      const { stdout } = await execFileAsync("git", args, {
        cwd: this.rootDir,
        maxBuffer: 10 * 1024 * 1024,
      });
      return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map(normalizeRepoPath);
    } catch {
      return this.walkDirectory(this.rootDir, "");
    }
  }

  private async walkDirectory(dir: string, relPrefix: string): Promise<string[]> {
    const out: string[] = [];
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        const nextPrefix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const nested = await this.walkDirectory(
          path.join(dir, entry.name),
          nextPrefix
        );
        out.push(...nested);
      } else if (entry.isFile()) {
        out.push(relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
      }
    }
    return out;
  }

  async fileExists(repoPath: string, ref: CodebaseRef = "head"): Promise<boolean> {
    if (ref === "head" && !this.headRef) {
      const abs = this.resolveSafePath(repoPath);
      if (!abs) return false;
      try {
        const stat = await fs.stat(abs);
        return stat.isFile();
      } catch {
        return false;
      }
    }
    const content = await this.readFile(repoPath, ref);
    return content !== null;
  }
}
