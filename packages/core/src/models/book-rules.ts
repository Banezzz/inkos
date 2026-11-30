import { z } from "zod";

const ProtagonistSchema = z.object({
  name: z.string(),
  personalityLock: z.array(z.string()),
  behavioralConstraints: z.array(z.string()),
}).strict().optional();

const GenreLockSchema = z.object({
  primary: z.string(),
  forbidden: z.array(z.string()),
}).strict().optional();

const ForbiddenPatternSchema = z.object({
  pattern: z.string().min(1),
  flags: z.string().optional(),
  label: z.string().trim().min(1).optional(),
  allowIfInBaseline: z.boolean().optional(),
}).strict();

const BalancedPairSchema = z.object({
  open: z.string().min(1),
  close: z.string().min(1),
  label: z.string().trim().min(1).optional(),
}).strict();

export const HardGuardsSchema = z.object({
  forbiddenPatterns: z.array(ForbiddenPatternSchema).optional(),
  requiredBalancedPairs: z.array(BalancedPairSchema).optional(),
  forbidMarkdownBullets: z.boolean().optional(),
  forbidCodeFences: z.boolean().optional(),
  enforceInStateLedger: z.boolean().optional(),
}).strict();

export type ForbiddenPatternRule = z.infer<typeof ForbiddenPatternSchema>;
export type BalancedPairRule = z.infer<typeof BalancedPairSchema>;
export type HardGuardsConfig = z.infer<typeof HardGuardsSchema>;

export const BookRulesSchema = z.object({
  version: z.literal("2"),
  protagonist: ProtagonistSchema,
  genreLock: GenreLockSchema,
  narrativePerson: z.string().trim().min(1).optional(),
  prohibitions: z.array(z.string()),
  enableFullCastTracking: z.boolean(),
  fanficMode: z.string().trim().min(1).optional(),
  allowedDeviations: z.array(z.string()),
  hardGuards: HardGuardsSchema.optional(),
}).strict();

export type BookRules = z.infer<typeof BookRulesSchema>;

export interface ParsedBookRules {
  readonly rules: BookRules;
  readonly body: string;
}
