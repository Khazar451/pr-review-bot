import type { RawFinding } from "../types/review.js";
import type { AnalyzedFileContext, AnalyzerContext } from "./types.js";

/**
 * Computes Shannon entropy (bits per character) for secret-detection gating.
 */
export function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const freq = new Map<string, number>();
  for (const ch of input) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / input.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

interface VendorSecretPattern {
  name: string;
  regex: RegExp;
}

const VENDOR_SECRET_PATTERNS: readonly VendorSecretPattern[] = [
  { name: "AWS Access Key ID", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "GitHub Personal Access Token", regex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/ },
  { name: "GitHub Fine-Grained PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: "Google API Key", regex: /\bAIza[0-9A-Za-z\-_]{35}\b/ },
  { name: "Stripe Live Secret Key", regex: /\bsk_live_[0-9a-zA-Z]{24,}\b/ },
  { name: "Slack Token", regex: /\bxox[baprs]-[0-9]{10,}-[0-9A-Za-z-]{10,}\b/ },
  { name: "Anthropic API Key", regex: /\bsk-ant-[A-Za-z0-9\-_]{20,}\b/ },
  { name: "OpenAI API Key", regex: /\bsk-(?:proj-)?[A-Za-z0-9\-_]{32,}\b/ },
  {
    name: "Private Key Block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
];

const GENERIC_SECRET_ASSIGN_RE =
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|db[_-]?password|password|passwd)\b\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/i;

const PLACEHOLDER_RE =
  /(?:example|sample|dummy|placeholder|changeme|your[_-]|xxx+|fake|mock|test[_-]?key|todo|replace[_-]?me|redacted|localhost|127\.0\.0\.1)/i;

const ENV_LOOKUP_RE =
  /(?:process\.env|os\.environ|os\.getenv|System\.getenv|env::var|\$\{[A-Z0-9_]+\})/;

const SQL_KEYWORD_RE =
  /\b(?:SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i;

function isCommentLine(trimmed: string): boolean {
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("/*")
  );
}

function scanWorkflowFile(file: AnalyzedFileContext): RawFinding[] {
  const findings: RawFinding[] = [];
  const path = file.diff.path;

  let insideRunBlock = false;
  let runBlockIndent = -1;

  for (const hunk of file.diff.hunks) {
    for (const line of hunk.lines) {
      if (line.type === "delete" || line.newLine === null) continue;
      const content = line.content;
      const trimmed = content.trim();
      const withoutListDash = trimmed.replace(/^-\s+/, "");
      const indent = content.length - content.trimStart().length;

      if (withoutListDash.startsWith("run:")) {
        insideRunBlock = true;
        runBlockIndent = indent;
      } else if (
        insideRunBlock &&
        trimmed.length > 0 &&
        !trimmed.startsWith("#") &&
        indent <= runBlockIndent
      ) {
        insideRunBlock = false;
      }

      if (line.type !== "add") continue;

      // 1. pull_request_target trigger
      if (/\bpull_request_target\b/.test(trimmed) && !trimmed.startsWith("#")) {
        findings.push({
          ruleId: "sec/gha-pull-request-target",
          category: "security",
          severity: "high",
          confidence: 0.9,
          path,
          startLine: line.newLine,
          endLine: line.newLine,
          side: "RIGHT",
          title: "Workflow uses `pull_request_target` trigger",
          message:
            "`pull_request_target` runs in the context of the base repository with write permissions and secret access. Ensure it never checks out or executes untrusted PR head code.",
          source: "security",
        });
      }

      // 2. GitHub Actions expression injection inside run: blocks
      if (
        (insideRunBlock || withoutListDash.startsWith("run:")) &&
        /\$\{\{\s*github\.event\.(?:pull_request\.(?:title|body|head\.ref|head\.label)|issue\.(?:title|body)|comment\.body|review\.body|head_commit\.message)/.test(
          content
        )
      ) {
        findings.push({
          ruleId: "sec/gha-script-injection",
          category: "security",
          severity: "critical",
          confidence: 0.95,
          path,
          startLine: line.newLine,
          endLine: line.newLine,
          side: "RIGHT",
          title: "Untrusted GitHub event expression interpolated in shell `run:` block",
          message:
            "Directly interpolating untrusted PR/issue fields via `${{ github.event... }}` inside a `run:` script enables shell command injection. Pass the value through an `env:` variable and quote `\"$VAR\"` in shell instead.",
          source: "security",
        });
      }

      // 3. Unpinned third-party action using mutable branch refs
      const usesMatch = /^uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@(main|master|HEAD|latest)\b/.exec(
        withoutListDash
      );
      if (usesMatch) {
        findings.push({
          ruleId: "sec/gha-unpinned-action",
          category: "security",
          severity: "medium",
          confidence: 0.9,
          path,
          startLine: line.newLine,
          endLine: line.newLine,
          side: "RIGHT",
          title: `GitHub Action \`${usesMatch[1]}\` pinned to mutable branch \`@${usesMatch[2]}\``,
          message:
            "Pin third-party actions to a full 40-character commit SHA (or immutable release tag) to prevent supply-chain compromise via branch updates.",
          source: "security",
        });
      }
    }
  }

  return findings;
}

function scanSourceFile(
  file: AnalyzedFileContext,
  minEntropy: number
): RawFinding[] {
  const findings: RawFinding[] = [];
  const path = file.diff.path;
  const lang = file.language;

  for (const hunk of file.diff.hunks) {
    for (const line of hunk.lines) {
      if (line.type !== "add" || line.newLine === null) continue;
      const content = line.content;
      const trimmed = content.trim();
      const ln = line.newLine;

      // 1. Vendor-prefixed secrets (always critical, even in comments/tests)
      let foundVendorSecret = false;
      for (const vp of VENDOR_SECRET_PATTERNS) {
        if (vp.regex.test(content)) {
          foundVendorSecret = true;
          findings.push({
            ruleId: "sec/hardcoded-secret",
            category: "security",
            severity: "critical",
            confidence: 0.98,
            path,
            startLine: ln,
            endLine: ln,
            side: "RIGHT",
            title: `Potential hardcoded ${vp.name} detected`,
            message:
              "This line matches a high-confidence credential/private-key format. Remove it immediately, load secrets from environment variables or a secret manager, and rotate the exposed credential.",
            source: "security",
          });
          break;
        }
      }

      // 2. Generic high-entropy secret assignments (skip test files & comments)
      if (!foundVendorSecret && !file.isTestFile && !isCommentLine(trimmed)) {
        const genericMatch = GENERIC_SECRET_ASSIGN_RE.exec(content);
        const candidate = genericMatch?.[1];
        if (
          candidate &&
          !PLACEHOLDER_RE.test(candidate) &&
          !ENV_LOOKUP_RE.test(content) &&
          shannonEntropy(candidate) >= minEntropy
        ) {
          findings.push({
            ruleId: "sec/hardcoded-secret",
            category: "security",
            severity: "critical",
            confidence: 0.85,
            path,
            startLine: ln,
            endLine: ln,
            side: "RIGHT",
            title: "Potential hardcoded high-entropy secret in source code",
            message:
              "A high-entropy literal is assigned to a credential-like variable. Move sensitive values to environment variables or a secrets vault.",
            source: "security",
          });
        }
      }

      if (isCommentLine(trimmed)) continue;

      // 3. Unsafe eval / dynamic code execution
      if (
        (lang === "typescript" ||
          lang === "tsx" ||
          lang === "javascript" ||
          lang === "python") &&
        /(?:^|[^\w.])(?:eval\s*\(|new\s+Function\s*\()/.test(content)
      ) {
        findings.push({
          ruleId: "sec/unsafe-eval",
          category: "security",
          severity: "high",
          confidence: 0.92,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Dynamic code execution (`eval` / `new Function`)",
          message:
            "Dynamic code evaluation introduces arbitrary code execution risks if any untrusted input reaches this call. Replace with structured parsing or an explicit dispatch table.",
          source: "security",
        });
      }

      // 4. Command injection sinks
      const isJsShellExec =
        (lang === "typescript" || lang === "tsx" || lang === "javascript") &&
        /\bexec(?:Sync)?\s*\(\s*(?:`[^`]*\$\{|[^"'`\s)]+\s*\+)/.test(content);
      const isPyShellExec =
        lang === "python" &&
        (/\bsubprocess\.\w+\([^)]*shell\s*=\s*True/.test(content) ||
          /\bos\.system\s*\(/.test(content));
      if (isJsShellExec || isPyShellExec) {
        findings.push({
          ruleId: "sec/command-injection",
          category: "security",
          severity: "critical",
          confidence: 0.9,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Potential OS command injection via shell execution",
          message:
            "Spawning a shell with interpolated arguments allows command injection. Use argument arrays (`execFile`/`spawn` with `shell: false`, or `subprocess.run([...], shell=False)`).",
          source: "security",
        });
      }

      // 5. SQL injection via string interpolation / concatenation
      const hasInterpolatedSql =
        SQL_KEYWORD_RE.test(content) &&
        (/`[^`]*\$\{[^}]+\}[^`]*`/.test(content) ||
          /\bf["'][^"']*\{[^}]+\}[^"']*["']/.test(content) ||
          /(?:["'][^"']*["']\s*\+\s*\w+|\w+\s*\+\s*["'][^"']*["'])/.test(
            content
          ) ||
          /fmt\.Sprintf\s*\(\s*["'`][^"'`]*%/.test(content));
      if (hasInterpolatedSql) {
        findings.push({
          ruleId: "sec/sql-injection",
          category: "security",
          severity: "critical",
          confidence: 0.88,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Potential SQL injection via string interpolation",
          message:
            "Building SQL queries with string interpolation or concatenation exposes the database to SQL injection. Use parameterized queries / prepared statements (`$1`, `?`, or query builder bindings).",
          source: "security",
        });
      }

      // 6. XSS DOM sinks
      if (
        (lang === "typescript" || lang === "tsx" || lang === "javascript") &&
        (/\bdangerouslySetInnerHTML\b/.test(content) ||
          /\.(?:innerHTML|outerHTML)\s*=/.test(content) ||
          /\bdocument\.write\s*\(/.test(content))
      ) {
        findings.push({
          ruleId: "sec/xss-dom-sink",
          category: "security",
          severity: "high",
          confidence: 0.85,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Unsanitized HTML / DOM XSS sink",
          message:
            "Writing raw HTML into the DOM can trigger Cross-Site Scripting (XSS). Prefer `textContent` / JSX rendering, or sanitize with a vetted library such as DOMPurify first.",
          source: "security",
        });
      }

      // 7. Insecure deserialization (Python pickle / unsafe yaml.load)
      if (lang === "python") {
        if (/\bpickle\.loads?\s*\(/.test(content)) {
          findings.push({
            ruleId: "sec/insecure-deserialization",
            category: "security",
            severity: "high",
            confidence: 0.92,
            path,
            startLine: ln,
            endLine: ln,
            side: "RIGHT",
            title: "Unsafe `pickle` deserialization",
            message:
              "`pickle.load(s)` executes arbitrary code on untrusted payloads. Use JSON or another safe serialization format for external data.",
            source: "security",
          });
        } else if (
          /\byaml\.load\s*\(/.test(content) &&
          !/SafeLoader|CSafeLoader/.test(content)
        ) {
          findings.push({
            ruleId: "sec/insecure-deserialization",
            category: "security",
            severity: "high",
            confidence: 0.95,
            path,
            startLine: ln,
            endLine: ln,
            side: "RIGHT",
            title: "Unsafe `yaml.load()` without `SafeLoader`",
            message:
              "`yaml.load()` with the default loader can construct arbitrary Python objects. Use `yaml.safe_load()` instead.",
            suggestion: {
              replacement: content.replace(/\byaml\.load\s*\(/, "yaml.safe_load("),
              description: "Use yaml.safe_load()",
            },
            source: "security",
          });
        }
      }

      // 8. TLS verification disabled
      if (
        /rejectUnauthorized\s*:\s*false/.test(content) ||
        /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?/.test(content) ||
        /\bverify\s*=\s*False\b/.test(content) ||
        /InsecureSkipVerify\s*:\s*true/.test(content)
      ) {
        findings.push({
          ruleId: "sec/tls-verify-disabled",
          category: "security",
          severity: "high",
          confidence: 0.95,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "TLS certificate verification disabled",
          message:
            "Disabling TLS certificate verification makes connections vulnerable to Man-in-the-Middle (MitM) attacks. Configure trusted CA certificates instead.",
          source: "security",
        });
      }

      // 9. Weak hash algorithms in security/password context
      if (
        /(?:createHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)|hashlib\.(?:md5|sha1)\s*\()/i.test(
          content
        ) &&
        /(?:pass|pwd|secret|token|auth|hmac|sign)/i.test(content)
      ) {
        findings.push({
          ruleId: "sec/weak-crypto",
          category: "security",
          severity: "high",
          confidence: 0.85,
          path,
          startLine: ln,
          endLine: ln,
          side: "RIGHT",
          title: "Weak cryptographic hash (`md5`/`sha1`) used in sensitive context",
          message:
            "MD5 and SHA-1 are cryptographically broken. Use `scrypt`/`argon2`/`bcrypt` for passwords or SHA-256/SHA-512 for integrity hashes.",
          source: "security",
        });
      }
    }
  }

  return findings;
}

/**
 * Deterministic Security & Secrets Analyzer:
 * scans added diff lines for vendor/high-entropy secrets, injection & unsafe
 * sinks, TLS bypasses, and GitHub Actions workflow vulnerabilities.
 */
export function runSecurityAnalyzer(ctx: AnalyzerContext): RawFinding[] {
  if (!ctx.config.review.analyzers.security) return [];

  const findings: RawFinding[] = [];
  const minEntropy = ctx.config.thresholds.minSecretEntropy;

  for (const file of ctx.files) {
    if (file.diff.status === "deleted") continue;
    const normalized = file.diff.path.replace(/\\/g, "/");
    if (
      normalized.startsWith(".github/workflows/") &&
      (normalized.endsWith(".yml") || normalized.endsWith(".yaml"))
    ) {
      findings.push(...scanWorkflowFile(file));
    }
    findings.push(...scanSourceFile(file, minEntropy));
  }

  return findings;
}
