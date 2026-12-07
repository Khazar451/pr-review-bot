# PR Review Bot — Zero-Token Deterministic AST & Security Reviewer

A fast, modular, **100% deterministic** pull request review bot built in TypeScript. **Zero LLM calls, zero API tokens, \$0 operating cost, offline-capable, and hallucination-free.**

It combines **multi-language WebAssembly Tree-sitter AST analysis**, **security & secret scanning**, **correctness anti-pattern detectors**, **breaking-export & complexity metrics**, **test-gap checks**, **custom `.reviewbot.yml` rules**, and **SARIF 2.1.0 ingestion** — shipping as a reusable **Core Engine**, **Local CLI**, **GitHub Action**, and **GitHub App Webhook Server**.

---

## Why Zero-Token Deterministic?

- **0 LLM tokens / \$0 cost:** No API keys, no rate limits, no per-PR billing, no source code sent to third-party AI APIs.
- **Sub-second reviews:** Parses real syntax trees via `web-tree-sitter` WASM in milliseconds.
- **High signal, low noise:** Diff-scoped strictly to modified lines, Shannon-entropy secret filtering, inline `reviewbot-ignore` escape hatches, comment deduplication across pushes, and configurable inline comment caps.
- **GitHub `422`-proof publishing:** Validates every `(path, side, start_line, line)` coordinate and ```` ```suggestion ```` block strictly against parsed unified diff hunks before calling GitHub's atomic review API. Non-blocking `COMMENT` reviews by default.
- **AST-driven PR Walkthrough:** Automatically diffs base vs. head ASTs to produce a file-by-file symbol walkthrough table (`+added`, `~modified`, `-removed`) and deterministic PR Risk Score (`0–100`).

---

## Monorepo Architecture

```text
packages/
├── core/           # @pr-review-bot/core — Diff parser, hunk indexer, WASM AST engine, 5 analyzers, SARIF, formatters, PR publisher
├── cli/            # @pr-review-bot/cli — Local git diff & remote GitHub PR CLI (`pr-review`)
├── github-action/  # @pr-review-bot/github-action — Zero-hosting CI GitHub Action + step summary
└── github-app/     # @pr-review-bot/github-app — Hono webhook server + HMAC verification + async queue + Check Runs + Dockerfile
```

### Supported Languages (WebAssembly Tree-sitter AST)

TypeScript, TSX, JavaScript, Python, Go, Rust, and Java — plus line-level security/hygiene rules for GitHub Actions YAML workflows (`.github/workflows/*.yml`) and any other text format.

---

## Built-In Analyzers & Rules

| Analyzer | Highlights | Auto-Fix Suggestions |
| :--- | :--- | :--- |
| **Security & Secrets** (`sec/*`) | Vendor secret patterns (AWS, GitHub, Stripe, Google, Slack, OpenAI, Anthropic, PEM keys), Shannon-entropy generic secret detection (ignoring placeholders), SQLi interpolation, OS command injection, `eval`/`new Function`, DOM XSS sinks, Python `pickle`/`yaml.load`, disabled TLS verification, weak crypto, and GitHub Actions workflow audits (`pull_request_target`, `${{ github.event.* }}` script injection, unpinned `@main`/`@master` actions) | `yaml.safe_load()` |
| **Correctness** (`bug/*`) | Unresolved merge conflict markers, JS/TS empty `catch`, `async` in `.forEach()`, loose equality (`==`/`!=`, allowing `== null`), duplicate object keys, `debugger;`, Python mutable default args (`=[]`/`={}`), bare `except:` & `except: pass`, Go `defer` inside loops, Rust `.unwrap()` in production code, leftover `console.log`/`breakpoint()` | `===`/`!==`, removing `debugger;` & `breakpoint()` |
| **Architecture & Complexity** (`arch/*`) | Per-function McCabe cyclomatic complexity, control-flow nesting depth, long functions, parameter count, **base-vs-head breaking export removal & added required params**, forbidden architectural layer imports, `package.json` lockfile sync check, and large PR blast-radius warning | Actionable metrics & symbol callouts |
| **Tests** (`test/*`) | Focused `.only()` tests, skipped tests without a reason, empty or assertionless test bodies, and missing companion test files for substantial new/modified logic | Removing `.only` |
| **Custom Repo Rules** (`custom/*`) | User-defined **regex rules** (with `replace` templates), **Tree-sitter S-expression AST queries**, **forbidden imports**, and **co-change reminders** via `.reviewbot.yml` | Deterministic `replace` templates |
| **SARIF 2.1.0 Import & Export** (`sarif/*`) | Ingest external ESLint, Biome, Semgrep, Ruff, golangci-lint, Clippy, or Gitleaks SARIF reports into the diff-scoped review — or export findings as SARIF 2.1.0 for GitHub Code Scanning | Preserves diff-scoped anchors |

---

## Quick Start

### 1. Install & Build

Requires **Node.js 22+**.

```bash
npm install
npm run build
npm test
```

### 2. Local CLI (`@pr-review-bot/cli`)

Review local unstaged/working-tree changes, staged changes, a branch diff, or an arbitrary `.diff` patch file:

```bash
# Review working-tree changes against HEAD
node packages/cli/dist/index.js diff --dir /path/to/repo --verbose

# Review staged changes before committing (fail CI/hook on high/critical)
node packages/cli/dist/index.js diff --staged --fail-on high

# Review current branch against main in Markdown or SARIF format
node packages/cli/dist/index.js diff --base main --format markdown
node packages/cli/dist/index.js diff --base main --format sarif > review.sarif

# Ingest external SARIF tool output alongside built-in analyzers
node packages/cli/dist/index.js diff --base main --sarif semgrep.sarif --sarif eslint.sarif

# Review a remote GitHub Pull Request (dry-run by default; add --post to publish COMMENT review)
GITHUB_TOKEN=ghp_... node packages/cli/dist/index.js pr owner/repo#123
GITHUB_TOKEN=ghp_... node packages/cli/dist/index.js pr owner/repo#123 --post
```

### 3. GitHub Action (`@pr-review-bot/github-action`)

Copy [`packages/github-action/workflow.example.yml`](packages/github-action/workflow.example.yml) into `.github/workflows/pr-review.yml` in your target repository.

- Uses `GITHUB_TOKEN` only — **no external secrets or LLM keys required** (posts automatically as `github-actions[bot]`).
- Posts a **non-blocking `COMMENT` review** with inline findings + 1-click ```` ```suggestion ```` blocks and upserts a sticky walkthrough summary comment (`<!-- pr-review-bot:summary -->`).
- Automatically handles **merge-conflicting (`DIRTY`) PRs** via the `push` fallback (flagging `git/merge-conflict`) and supports on-demand `/review` PR comments.
- Writes the walkthrough to `$GITHUB_STEP_SUMMARY` and optionally exports SARIF 2.1.0 via `sarif-output`.

### 4. Standalone GitHub App Server (`@pr-review-bot/github-app`)

Ideal for reviewing PRs across an entire GitHub organization automatically with Check Runs and real-time webhooks.

1. Create a GitHub App using [`packages/github-app/app-manifest.json`](packages/github-app/app-manifest.json) (least-privilege permissions: `contents: read`, `pull_requests: write`, `issues: write`, `checks: write`, subscribed to `pull_request`).
2. Configure environment variables from [`.env.example`](.env.example).
3. Run directly or via Docker:

```bash
# Run locally
npm run start --workspace=@pr-review-bot/github-app

# Or build & run container
docker build -f packages/github-app/Dockerfile -t pr-review-bot-app .
docker run -p 3000:3000 --env-file .env pr-review-bot-app
```

Endpoints:
- `GET /health` — Server & async job queue health status
- `POST /api/github/webhooks` — Raw-body timing-safe `x-hub-signature-256` HMAC verification, `x-github-delivery` deduplication, immediate `202 Accepted` response, and bounded async execution

---

## Configuration & Inline Suppressions

Copy [`.reviewbot.yml.example`](.reviewbot.yml.example) to `.reviewbot.yml` in any repository to customize thresholds, ignore globs, custom regex/AST rules, architectural import boundaries, or opt into `REQUEST_CHANGES` on `critical` findings.

Suppress intentional exceptions inline in source code:

```ts
// reviewbot-ignore-next-line bug/loose-equality -- intentional coercion
if (input == expected) { ... }

const x = eval(trustedLiteral); // reviewbot-ignore sec/unsafe-eval

// Or at the top of a fixture file:
/* reviewbot-ignore-file sec/hardcoded-secret */
```

---

## License

MIT
