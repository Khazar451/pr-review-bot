import type { CodebaseProvider, CodebaseRef } from "../types/context.js";

export function normalizeRepoPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * Simple bounded LRU-cached wrapper around any CodebaseProvider to avoid
 * redundant filesystem or GitHub REST API calls across analyzers.
 */
export class CachedCodebaseProvider implements CodebaseProvider {
  private readonly fileCache = new Map<string, string | null>();
  private fileListCache: string[] | null = null;
  private readonly maxEntries: number;

  constructor(
    private readonly inner: CodebaseProvider,
    maxEntries = 500
  ) {
    this.maxEntries = maxEntries;
  }

  async readFile(path: string, ref: CodebaseRef = "head"): Promise<string | null> {
    const normalized = normalizeRepoPath(path);
    const key = `${ref}:${normalized}`;
    if (this.fileCache.has(key)) {
      const val = this.fileCache.get(key) ?? null;
      // Refresh LRU recency
      this.fileCache.delete(key);
      this.fileCache.set(key, val);
      return val;
    }

    const content = await this.inner.readFile(normalized, ref);
    if (this.fileCache.size >= this.maxEntries) {
      const oldestKey = this.fileCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.fileCache.delete(oldestKey);
      }
    }
    this.fileCache.set(key, content);
    return content;
  }

  async listFiles(): Promise<string[]> {
    if (this.fileListCache !== null) {
      return this.fileListCache;
    }
    const files = await this.inner.listFiles();
    this.fileListCache = files.map(normalizeRepoPath);
    return this.fileListCache;
  }

  async fileExists(path: string, ref: CodebaseRef = "head"): Promise<boolean> {
    const normalized = normalizeRepoPath(path);
    if (ref === "head" && this.fileListCache !== null) {
      return this.fileListCache.includes(normalized);
    }
    const content = await this.readFile(normalized, ref);
    return content !== null;
  }
}

/**
 * In-memory CodebaseProvider for deterministic unit/integration tests and
 * dry-run fixtures.
 */
export class InMemoryCodebaseProvider implements CodebaseProvider {
  private readonly headFiles: Map<string, string>;
  private readonly baseFiles: Map<string, string>;

  constructor(
    headFiles: Record<string, string>,
    baseFiles: Record<string, string> = {}
  ) {
    this.headFiles = new Map(
      Object.entries(headFiles).map(([k, v]) => [normalizeRepoPath(k), v])
    );
    this.baseFiles = new Map(
      Object.entries(baseFiles).map(([k, v]) => [normalizeRepoPath(k), v])
    );
  }

  async readFile(path: string, ref: CodebaseRef = "head"): Promise<string | null> {
    const normalized = normalizeRepoPath(path);
    const map = ref === "base" ? this.baseFiles : this.headFiles;
    return map.get(normalized) ?? null;
  }

  async listFiles(): Promise<string[]> {
    return Array.from(this.headFiles.keys()).sort();
  }

  async fileExists(path: string, ref: CodebaseRef = "head"): Promise<boolean> {
    const normalized = normalizeRepoPath(path);
    const map = ref === "base" ? this.baseFiles : this.headFiles;
    return map.has(normalized);
  }
}
