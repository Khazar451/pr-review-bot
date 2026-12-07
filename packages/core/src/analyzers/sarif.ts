import { z } from "zod";
import type { Severity } from "../types/config.js";
import type { RawFinding } from "../types/review.js";

const SarifRegionSchema = z.object({
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});

const SarifLocationSchema = z.object({
  physicalLocation: z
    .object({
      artifactLocation: z
        .object({
          uri: z.string().min(1),
        })
        .optional(),
      region: SarifRegionSchema.optional(),
    })
    .optional(),
});

const SarifResultSchema = z.object({
  ruleId: z.string().optional(),
  level: z.enum(["error", "warning", "note", "none"]).optional(),
  message: z
    .object({
      text: z.string().optional(),
      markdown: z.string().optional(),
    })
    .optional(),
  locations: z.array(SarifLocationSchema).optional(),
});

const SarifRunSchema = z.object({
  tool: z
    .object({
      driver: z
        .object({
          name: z.string().default("external"),
          rules: z
            .array(
              z.object({
                id: z.string(),
                shortDescription: z.object({ text: z.string() }).optional(),
                defaultConfiguration: z
                  .object({
                    level: z.enum(["error", "warning", "note", "none"]).optional(),
                  })
                  .optional(),
              })
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
  results: z.array(SarifResultSchema).default([]),
});

const SarifDocumentSchema = z.object({
  version: z.string().optional(),
  runs: z.array(SarifRunSchema).default([]),
});

function mapSarifLevel(level: string | undefined): Severity {
  switch (level) {
    case "error":
      return "high";
    case "warning":
      return "medium";
    case "note":
    case "none":
    default:
      return "low";
  }
}

function normalizeSarifUri(uri: string): string {
  let clean = uri.trim();
  if (clean.startsWith("file://")) {
    clean = clean.slice("file://".length);
  }
  return clean.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/**
 * Parses a SARIF 2.1.0 JSON string (e.g., from ESLint, Semgrep, Ruff, Clippy,
 * Gitleaks, or CodeQL) into normalized RawFindings that enter the unified
 * diff-scoping, deduplication, and anchor-validation pipeline.
 */
export function parseSarifFindings(sarifJson: string): {
  findings: RawFinding[];
  warnings: string[];
} {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(sarifJson);
  } catch (err) {
    return {
      findings: [],
      warnings: [
        `Failed to parse SARIF JSON: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const parsed = SarifDocumentSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      findings: [],
      warnings: [`Invalid SARIF payload: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`],
    };
  }

  const findings: RawFinding[] = [];
  for (const run of parsed.data.runs) {
    const toolName = run.tool?.driver?.name ?? "external";
    const ruleMeta = new Map(
      (run.tool?.driver?.rules ?? []).map((r) => [r.id, r])
    );

    for (const res of run.results) {
      const loc = res.locations?.[0]?.physicalLocation;
      const uri = loc?.artifactLocation?.uri;
      if (!uri) continue;

      const rawRuleId = res.ruleId ?? "unknown";
      const meta = ruleMeta.get(rawRuleId);
      const level = res.level ?? meta?.defaultConfiguration?.level ?? "warning";
      const msg =
        res.message?.markdown ??
        res.message?.text ??
        meta?.shortDescription?.text ??
        `Issue reported by ${toolName} (${rawRuleId})`;

      const startLine = loc.region?.startLine;
      const endLine = loc.region?.endLine ?? startLine;

      findings.push({
        ruleId: `sarif/${toolName.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}/${rawRuleId}`,
        category: "sarif",
        severity: mapSarifLevel(level),
        confidence: 0.9,
        path: normalizeSarifUri(uri),
        startLine,
        endLine,
        side: "RIGHT",
        title: `[${toolName}] ${meta?.shortDescription?.text ?? rawRuleId}`,
        message: msg,
        source: `sarif:${toolName}`,
      });
    }
  }

  return { findings, warnings: [] };
}
