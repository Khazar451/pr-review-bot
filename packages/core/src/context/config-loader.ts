import YAML from "yaml";
import {
  DEFAULT_CONFIG,
  ReviewBotConfigSchema,
  type ReviewBotConfig,
} from "../types/config.js";

export interface ConfigLoadResult {
  config: ReviewBotConfig;
  warnings: string[];
  loadedFrom?: string;
}

/**
 * Parse and validate a `.reviewbot.yml` YAML string into a normalized
 * ReviewBotConfig object with defaults applied.
 */
export function parseReviewBotConfig(
  yamlText: string | null | undefined,
  sourcePath?: string
): ConfigLoadResult {
  if (!yamlText || yamlText.trim().length === 0) {
    return { config: DEFAULT_CONFIG, warnings: [] };
  }

  let raw: unknown;
  try {
    raw = YAML.parse(yamlText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: DEFAULT_CONFIG,
      warnings: [
        `Failed to parse ${sourcePath ?? ".reviewbot.yml"} as YAML: ${message}. Falling back to defaults.`,
      ],
    };
  }

  if (raw === null || raw === undefined) {
    return { config: DEFAULT_CONFIG, warnings: [], loadedFrom: sourcePath };
  }

  const parsed = ReviewBotConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    return {
      config: DEFAULT_CONFIG,
      warnings: [
        `Invalid ${sourcePath ?? ".reviewbot.yml"} configuration (${issues}). Falling back to defaults.`,
      ],
    };
  }

  return {
    config: parsed.data,
    warnings: [],
    loadedFrom: sourcePath,
  };
}
