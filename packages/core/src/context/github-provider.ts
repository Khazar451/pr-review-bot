import type { Octokit } from "@octokit/rest";
import type { CodebaseProvider, CodebaseRef } from "../types/context.js";
import { normalizeRepoPath } from "./provider.js";

export interface GitHubProviderOptions {
  octokit: Pick<Octokit, "rest">;
  owner: string;
  repo: string;
  baseSha: string;
  headSha: string;
  maxFileBytes?: number;
}

/**
 * CodebaseProvider backed by the GitHub REST & Git Trees APIs.
 * Used by the GitHub App server and remote CLI `pr` command without cloning.
 */
export class GitHubApiCodebaseProvider implements CodebaseProvider {
  private readonly octokit: Pick<Octokit, "rest">;
  private readonly owner: string;
  private readonly repo: string;
  private readonly baseSha: string;
  private readonly headSha: string;
  private readonly maxFileBytes: number;

  constructor(options: GitHubProviderOptions) {
    this.octokit = options.octokit;
    this.owner = options.owner;
    this.repo = options.repo;
    this.baseSha = options.baseSha;
    this.headSha = options.headSha;
    this.maxFileBytes = options.maxFileBytes ?? 1024 * 1024;
  }

  async readFile(path: string, ref: CodebaseRef = "head"): Promise<string | null> {
    const normalized = normalizeRepoPath(path);
    const gitRef = ref === "base" ? this.baseSha : this.headSha;

    try {
      const response = await this.octokit.rest.repos.getContent({
        owner: this.owner,
        repo: this.repo,
        path: normalized,
        ref: gitRef,
      });

      const data = response.data;
      if (Array.isArray(data) || data.type !== "file") {
        return null;
      }
      if (data.size > this.maxFileBytes) {
        return null;
      }
      if ("content" in data && typeof data.content === "string") {
        const encoding = data.encoding === "base64" ? "base64" : "utf8";
        return Buffer.from(data.content, encoding).toString("utf8");
      }
      return null;
    } catch {
      return null;
    }
  }

  async listFiles(): Promise<string[]> {
    try {
      const response = await this.octokit.rest.git.getTree({
        owner: this.owner,
        repo: this.repo,
        tree_sha: this.headSha,
        recursive: "1",
      });
      return response.data.tree
        .filter((item) => item.type === "blob" && typeof item.path === "string")
        .map((item) => normalizeRepoPath(item.path!));
    } catch {
      return [];
    }
  }

  async fileExists(path: string, ref: CodebaseRef = "head"): Promise<boolean> {
    const content = await this.readFile(path, ref);
    return content !== null;
  }
}
