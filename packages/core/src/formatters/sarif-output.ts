import type { Severity } from "../types/config.js";
import type { ReviewResult } from "../types/review.js";

function severityToSarifLevel(severity: Severity): "error" | "warning" | "note" {
  switch (severity) {
    case "critical":
    case "high":
      return "error";
    case "medium":
      return "warning";
    case "low":
      return "note";
  }
}

/**
 * Exports a ReviewResult as a standards-compliant SARIF 2.1.0 JSON string
 * compatible with GitHub Code Scanning (`github/codeql-action/upload-sarif`).
 */
export function formatSarifOutput(result: ReviewResult): string {
  const allFindings = [...result.inlineFindings, ...result.summaryFindings];
  const ruleMap = new Map<string, { id: string; shortDescription: { text: string } }>();

  for (const f of allFindings) {
    if (!ruleMap.has(f.ruleId)) {
      ruleMap.set(f.ruleId, {
        id: f.ruleId,
        shortDescription: { text: f.title },
      });
    }
  }

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "pr-review-bot",
            version: "0.1.0",
            informationUri: "https://github.com/Khazar451/pr-review-bot",
            rules: Array.from(ruleMap.values()),
          },
        },
        results: allFindings.map((f) => ({
          ruleId: f.ruleId,
          level: severityToSarifLevel(f.severity),
          message: { text: `${f.title}: ${f.message}` },
          partialFingerprints: {
            primaryLocationLineHash: f.fingerprint,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.path },
                ...(f.startLine
                  ? {
                      region: {
                        startLine: f.startLine,
                        endLine: f.endLine ?? f.startLine,
                      },
                    }
                  : {}),
              },
            },
          ],
        })),
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
