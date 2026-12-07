import { z } from "zod";

export const SeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const FindingCategorySchema = z.enum([
  "security",
  "correctness",
  "architecture",
  "tests",
  "custom",
  "sarif",
]);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const ReviewEventSchema = z.enum(["COMMENT", "REQUEST_CHANGES"]);
export type ReviewEvent = z.infer<typeof ReviewEventSchema>;

export const RegexCustomRuleSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-_./]*$/i, "Rule id must be URL/identifier safe"),
  description: z.string().min(1).optional(),
  message: z.string().min(1),
  severity: SeveritySchema.default("medium"),
  files: z.array(z.string()).optional(),
  excludeFiles: z.array(z.string()).optional(),
  pattern: z.string().min(1),
  flags: z.string().default(""),
  replace: z.string().optional(),
});
export type RegexCustomRule = z.infer<typeof RegexCustomRuleSchema>;

export const AstCustomRuleSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9][a-z0-9-_./]*$/i, "Rule id must be URL/identifier safe"),
  description: z.string().min(1).optional(),
  message: z.string().min(1),
  severity: SeveritySchema.default("medium"),
  languages: z
    .array(
      z.enum([
        "typescript",
        "tsx",
        "javascript",
        "python",
        "go",
        "rust",
        "java",
      ])
    )
    .min(1),
  files: z.array(z.string()).optional(),
  query: z.string().min(1),
  captureName: z.string().default("match"),
});
export type AstCustomRule = z.infer<typeof AstCustomRuleSchema>;

export const ForbiddenImportRuleSchema = z.object({
  id: z.string().min(1).optional(),
  from: z.string().min(1),
  cannotImport: z.array(z.string().min(1)).min(1),
  message: z.string().min(1).optional(),
  severity: SeveritySchema.default("high"),
});
export type ForbiddenImportRule = z.infer<typeof ForbiddenImportRuleSchema>;

export const CoChangeRuleSchema = z.object({
  id: z.string().min(1).optional(),
  whenChanged: z.string().min(1),
  requireAlsoChanged: z.array(z.string().min(1)).min(1),
  message: z.string().min(1).optional(),
  severity: SeveritySchema.default("medium"),
});
export type CoChangeRule = z.infer<typeof CoChangeRuleSchema>;

export const ReviewBotConfigSchema = z.object({
  version: z.literal(1).default(1),
  review: z
    .object({
      event: ReviewEventSchema.default("COMMENT"),
      requestChangesOnCritical: z.boolean().default(false),
      minSeverity: SeveritySchema.default("low"),
      maxInlineComments: z.number().int().min(1).max(50).default(10),
      skipDrafts: z.boolean().default(true),
      enableSuggestions: z.boolean().default(true),
      allowInlineSuppressions: z.boolean().default(true),
      nonSuppressibleRules: z.array(z.string()).default([]),
      analyzers: z
        .object({
          security: z.boolean().default(true),
          correctness: z.boolean().default(true),
          architecture: z.boolean().default(true),
          tests: z.boolean().default(true),
          customRules: z.boolean().default(true),
        })
        .default({}),
    })
    .default({}),
  thresholds: z
    .object({
      maxCyclomaticComplexity: z.number().int().min(1).default(12),
      maxNestingDepth: z.number().int().min(1).default(4),
      maxFunctionLines: z.number().int().min(5).default(60),
      maxFunctionParams: z.number().int().min(1).default(5),
      maxPrLines: z.number().int().min(50).default(500),
      maxPrFiles: z.number().int().min(1).default(20),
      minSecretEntropy: z.number().min(1).max(8).default(3.5),
      minLinesForTestRequirement: z.number().int().min(1).default(15),
    })
    .default({}),
  ignore: z.array(z.string()).default([]),
  disabledRules: z.array(z.string()).default([]),
  sensitivePaths: z
    .array(z.string())
    .default([
      "**/auth/**",
      "**/security/**",
      "**/crypto/**",
      "**/migrations/**",
      ".github/workflows/**",
      "**/permissions/**",
      "**/billing/**",
      "**/payment/**",
    ]),
  customRules: z
    .object({
      regex: z.array(RegexCustomRuleSchema).default([]),
      ast: z.array(AstCustomRuleSchema).default([]),
      forbiddenImports: z.array(ForbiddenImportRuleSchema).default([]),
      coChange: z.array(CoChangeRuleSchema).default([]),
    })
    .default({}),
});

export type ReviewBotConfig = z.infer<typeof ReviewBotConfigSchema>;
export type ReviewBotConfigInput = z.input<typeof ReviewBotConfigSchema>;

export const DEFAULT_CONFIG: ReviewBotConfig = ReviewBotConfigSchema.parse({});
