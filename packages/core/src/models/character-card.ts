import { z } from "zod";
import { ObservationSchema, type Observation } from "./observation.js";

export const CharacterDifferentiationSchema = z.object({
  personality: z.string().optional(),
  voiceStyle: z.string().optional(),
  catchphrases: z.array(z.string()).optional(),
  interactionStyle: z.string().optional(),
  signatureHabits: z.array(z.string()).optional(),
  tabooPhrases: z.array(z.string()).optional(),
  arcEndpoint: z.string().optional(),
}).strict();

export type CharacterDifferentiation = z.infer<typeof CharacterDifferentiationSchema>;

export const StructuredRoleCardSchema = z.object({
  name: z.string().min(1),
  tier: z.enum(["major", "minor"]),
  summary: z.string().optional(),
  differentiation: CharacterDifferentiationSchema.optional(),
  rawMarkdown: z.string(),
}).strict();

export type StructuredRoleCard = z.infer<typeof StructuredRoleCardSchema>;

export interface RoleCardInput {
  readonly tier: "major" | "minor";
  readonly name: string;
  readonly content: string;
}

export interface SimilarityCollision {
  readonly pair: [string, string];
  readonly similarity: number;
  readonly sharedTraits: readonly string[];
  readonly field: string;
}

export interface CastSimilarityReport {
  readonly checkedCount: number;
  readonly collisions: readonly SimilarityCollision[];
  readonly observations: readonly Observation[];
}

type DifferentiationField = keyof CharacterDifferentiation;

interface MetadataBlockResult {
  readonly summary?: string;
  readonly differentiation?: Partial<CharacterDifferentiation>;
  readonly strippedMarkdown: string;
}

const METADATA_COMMENT_RE = /<!--\s*inkos-role-card\b([\s\S]*?)-->/i;

const METADATA_KEY_MAP: Readonly<Record<string, DifferentiationField | "summary">> = {
  summary: "summary",
  personality: "personality",
  voicestyle: "voiceStyle",
  voice_style: "voiceStyle",
  voice: "voiceStyle",
  speech: "voiceStyle",
  catchphrases: "catchphrases",
  catchphrase: "catchphrases",
  interactionstyle: "interactionStyle",
  interaction_style: "interactionStyle",
  interaction: "interactionStyle",
  signaturehabits: "signatureHabits",
  signature_habits: "signatureHabits",
  habits: "signatureHabits",
  taboophrases: "tabooPhrases",
  taboo_phrases: "tabooPhrases",
  taboo: "tabooPhrases",
  arcendpoint: "arcEndpoint",
  arc_endpoint: "arcEndpoint",
  arc: "arcEndpoint",
};

const LIST_FIELDS: ReadonlySet<DifferentiationField> = new Set([
  "catchphrases",
  "signatureHabits",
  "tabooPhrases",
]);

const ENGLISH_STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "could",
  "do", "does", "for", "from", "had", "has", "have", "he", "her", "him",
  "his", "in", "into", "is", "it", "its", "not", "of", "on", "onto", "or",
  "she", "should", "that", "the", "their", "them", "they", "this", "to",
  "very", "was", "were", "who", "will", "with", "would", "also",
]);

const COMPARISON_FIELDS = [
  "personality",
  "voiceStyle",
  "interactionStyle",
  "arcEndpoint",
] as const;

export function parseStructuredRoleCard(card: RoleCardInput): StructuredRoleCard {
  const metadata = extractMetadataBlock(card.content);
  const sections = parseMarkdownSections(metadata.strippedMarkdown);

  const fromMarkdown: Partial<CharacterDifferentiation> = {};
  let hasDedicatedVoiceHeading = false;
  let markdownSummary: string | undefined = sections.preamble;

  for (const section of sections.entries) {
    const body = section.body.trim();
    if (!body) continue;

    const classification = classifyHeading(section.heading);
    if (classification.isSummary && !markdownSummary) {
      markdownSummary = body;
      continue;
    }

    if (classification.field === "personality" && !fromMarkdown.personality) {
      fromMarkdown.personality = body;
    } else if (classification.field === "interactionStyle" && !fromMarkdown.interactionStyle) {
      fromMarkdown.interactionStyle = body;
    } else if (classification.field === "arcEndpoint" && !fromMarkdown.arcEndpoint) {
      fromMarkdown.arcEndpoint = body;
    } else if (classification.field === "signatureHabits") {
      const items = extractListItems(body, false);
      if (items.length > 0) {
        fromMarkdown.signatureHabits = dedupeStrings([...(fromMarkdown.signatureHabits ?? []), ...items]);
      }
    } else if (classification.field === "tabooPhrases") {
      const items = extractListItems(body, true);
      if (items.length > 0) {
        fromMarkdown.tabooPhrases = dedupeStrings([...(fromMarkdown.tabooPhrases ?? []), ...items]);
      }
    } else if (classification.field === "voiceStyle" || classification.extractCatchphrases) {
      if (classification.isDedicatedVoice) {
        fromMarkdown.voiceStyle = fromMarkdown.voiceStyle ? `${fromMarkdown.voiceStyle}\n${body}` : body;
        hasDedicatedVoiceHeading = true;
      } else if (!hasDedicatedVoiceHeading && !fromMarkdown.voiceStyle) {
        fromMarkdown.voiceStyle = body;
      }

      if (classification.extractCatchphrases) {
        const phrases = extractCatchphraseItems(body);
        if (phrases.length > 0) {
          fromMarkdown.catchphrases = dedupeStrings([...(fromMarkdown.catchphrases ?? []), ...phrases]);
        }
      }
    }
  }

  const mergedDifferentiation = cleanDifferentiation({
    ...fromMarkdown,
    ...metadata.differentiation,
  });

  const summary = cleanOptionalString(metadata.summary) ?? cleanOptionalString(markdownSummary);

  const parsed: StructuredRoleCard = {
    name: card.name.trim(),
    tier: card.tier,
    ...(summary ? { summary } : {}),
    ...(mergedDifferentiation ? { differentiation: mergedDifferentiation } : {}),
    rawMarkdown: card.content,
  };

  return StructuredRoleCardSchema.parse(parsed);
}

export function renderRoleDifferentiationPrompt(cards: readonly StructuredRoleCard[]): string {
  const blocks: string[] = [];

  for (const card of cards) {
    const diff = card.differentiation;
    if (!diff) continue;

    const lines: string[] = [];
    if (diff.personality?.trim()) {
      lines.push(`- Personality: ${diff.personality.trim()}`);
    }
    if (diff.voiceStyle?.trim()) {
      lines.push(`- Voice & Speech Style: ${diff.voiceStyle.trim()}`);
    }
    if (diff.catchphrases && diff.catchphrases.length > 0) {
      lines.push(`- Catchphrases: ${diff.catchphrases.join(" / ")}`);
    }
    if (diff.interactionStyle?.trim()) {
      lines.push(`- Interaction Style: ${diff.interactionStyle.trim()}`);
    }
    if (diff.signatureHabits && diff.signatureHabits.length > 0) {
      lines.push(`- Signature Habits: ${diff.signatureHabits.join(" / ")}`);
    }
    if (diff.tabooPhrases && diff.tabooPhrases.length > 0) {
      lines.push(`- Taboo Phrases (DO NOT USE): ${diff.tabooPhrases.join(" / ")}`);
    }
    if (diff.arcEndpoint?.trim()) {
      lines.push(`- Arc Endpoint: ${diff.arcEndpoint.trim()}`);
    }

    if (lines.length === 0) continue;
    blocks.push(`### ${card.name} (${card.tier})\n${lines.join("\n")}`);
  }

  if (blocks.length === 0) return "";
  return `## Character Differentiation\n\n${blocks.join("\n\n")}`;
}

export function checkCastSimilarity(
  cards: readonly StructuredRoleCard[],
  options?: { readonly jaccardThreshold?: number },
): CastSimilarityReport {
  const threshold = options?.jaccardThreshold ?? 0.45;
  const collisions: SimilarityCollision[] = [];
  const observations: Observation[] = [];

  const prepared = cards.map((card) => {
    const fieldTokens = new Map<string, Set<string>>();
    const diff = card.differentiation;

    for (const field of COMPARISON_FIELDS) {
      const text = diff?.[field];
      fieldTokens.set(field, text ? extractTraitTokens(text) : new Set());
    }

    const overallText = diff ? collectOverallDifferentiationText(diff) : "";
    fieldTokens.set("overall", overallText ? extractTraitTokens(overallText) : new Set());

    const populatedFieldCount = countPopulatedDifferentiationFields(diff);
    return { card, fieldTokens, populatedFieldCount };
  });

  for (let i = 0; i < prepared.length; i += 1) {
    for (let j = i + 1; j < prepared.length; j += 1) {
      const left = prepared[i]!;
      const right = prepared[j]!;
      const pair: [string, string] = [left.card.name, right.card.name];

      let fieldCollisionCount = 0;
      for (const field of COMPARISON_FIELDS) {
        const result = computeJaccard(
          left.fieldTokens.get(field)!,
          right.fieldTokens.get(field)!,
        );
        if (result.similarity >= threshold) {
          fieldCollisionCount += 1;
          const collision: SimilarityCollision = {
            pair,
            similarity: roundSimilarity(result.similarity),
            sharedTraits: result.sharedTraits,
            field,
          };
          collisions.push(collision);
          observations.push(buildCollisionObservation(collision));
        }
      }

      const bothSingleIdenticalField = fieldCollisionCount === 1
        && left.populatedFieldCount === 1
        && right.populatedFieldCount === 1;

      if (!bothSingleIdenticalField) {
        const overallResult = computeJaccard(
          left.fieldTokens.get("overall")!,
          right.fieldTokens.get("overall")!,
        );
        if (overallResult.similarity >= threshold) {
          const collision: SimilarityCollision = {
            pair,
            similarity: roundSimilarity(overallResult.similarity),
            sharedTraits: overallResult.sharedTraits,
            field: "overall",
          };
          collisions.push(collision);
          observations.push(buildCollisionObservation(collision));
        }
      }
    }
  }

  return {
    checkedCount: cards.length,
    collisions,
    observations,
  };
}

function extractMetadataBlock(content: string): MetadataBlockResult {
  const match = METADATA_COMMENT_RE.exec(content);
  if (!match) {
    return { strippedMarkdown: content };
  }

  const rawBody = stripCodeFence((match[1] ?? "").trim());
  const strippedMarkdown = `${content.slice(0, match.index)}\n${content.slice(match.index + match[0].length)}`.trim();

  if (!rawBody) {
    return { strippedMarkdown };
  }

  const parsedRecord = parseJsonObject(rawBody) ?? parseSimpleYamlObject(rawBody);
  if (!parsedRecord) {
    return { strippedMarkdown };
  }

  let summary: string | undefined;
  const differentiation: Partial<CharacterDifferentiation> = {};

  const source = isPlainRecord(parsedRecord["differentiation"])
    ? { ...parsedRecord, ...parsedRecord["differentiation"] }
    : parsedRecord;

  for (const [rawKey, rawValue] of Object.entries(source)) {
    const normalizedKey = rawKey.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const mapped = METADATA_KEY_MAP[normalizedKey] ?? METADATA_KEY_MAP[normalizedKey.replace(/_/g, "")];
    if (!mapped) continue;

    if (mapped === "summary") {
      if (typeof rawValue === "string" && rawValue.trim()) {
        summary = rawValue.trim();
      }
      continue;
    }

    if (LIST_FIELDS.has(mapped)) {
      const items = coerceStringArray(rawValue);
      if (items.length > 0) {
        differentiation[mapped as "catchphrases" | "signatureHabits" | "tabooPhrases"] = items;
      }
    } else if (typeof rawValue === "string" && rawValue.trim()) {
      differentiation[mapped as "personality" | "voiceStyle" | "interactionStyle" | "arcEndpoint"] = rawValue.trim();
    }
  }

  return {
    ...(summary ? { summary } : {}),
    ...(Object.keys(differentiation).length > 0 ? { differentiation } : {}),
    strippedMarkdown,
  };
}

function stripCodeFence(text: string): string {
  const fenceMatch = /^```(?:json|ya?ml)?\s*\n([\s\S]*?)\n```\s*$/i.exec(text);
  return fenceMatch ? (fenceMatch[1] ?? "").trim() : text;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseSimpleYamlObject(text: string): Record<string, unknown> | null {
  const result: Record<string, unknown> = {};
  const lines = text.split(/\r?\n/);
  let activeListKey: string | null = null;
  let activeList: string[] = [];

  const flushList = (): void => {
    if (activeListKey && activeList.length > 0) {
      result[activeListKey] = activeList;
    }
    activeListKey = null;
    activeList = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const listMatch = /^-\s+(.+)$/.exec(trimmed);
    if (listMatch && activeListKey) {
      const item = unquoteValue(listMatch[1]!.trim());
      if (item) activeList.push(item);
      continue;
    }

    const kvMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kvMatch) continue;

    flushList();
    const key = kvMatch[1]!;
    const rawValue = kvMatch[2]!.trim();

    if (!rawValue) {
      activeListKey = key;
      activeList = [];
      continue;
    }

    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      const inner = rawValue.slice(1, -1).trim();
      if (!inner) {
        result[key] = [];
      } else {
        result[key] = inner
          .split(/[,，、]/)
          .map((item) => unquoteValue(item.trim()))
          .filter(Boolean);
      }
      continue;
    }

    result[key] = unquoteValue(rawValue);
  }

  flushList();
  return Object.keys(result).length > 0 ? result : null;
}

function parseMarkdownSections(markdown: string): {
  readonly preamble?: string;
  readonly entries: ReadonlyArray<{ readonly heading: string; readonly body: string }>;
} {
  const lines = markdown.split(/\r?\n/);
  const preambleLines: string[] = [];
  const entries: Array<{ heading: string; bodyLines: string[] }> = [];
  let current: { heading: string; bodyLines: string[] } | null = null;

  for (const line of lines) {
    const h2Match = /^##\s+(.+?)\s*$/.exec(line);
    if (h2Match) {
      current = { heading: h2Match[1]!, bodyLines: [] };
      entries.push(current);
      continue;
    }

    const h3Match = /^###\s+(.+?)\s*$/.exec(line);
    if (h3Match && isRecognizedHeading(h3Match[1]!)) {
      current = { heading: h3Match[1]!, bodyLines: [] };
      entries.push(current);
      continue;
    }

    if (current) {
      current.bodyLines.push(line);
    } else {
      // Skip top-level document title (`# Character Name`) from summary preamble.
      if (/^#\s+/.test(line.trim())) continue;
      preambleLines.push(line);
    }
  }

  const preamble = preambleLines.join("\n").trim() || undefined;
  return {
    preamble,
    entries: entries.map((entry) => ({
      heading: entry.heading,
      body: entry.bodyLines.join("\n").trim(),
    })),
  };
}

interface HeadingClassification {
  readonly field?: DifferentiationField;
  readonly isDedicatedVoice?: boolean;
  readonly extractCatchphrases?: boolean;
  readonly isSummary?: boolean;
}

function isRecognizedHeading(heading: string): boolean {
  const classification = classifyHeading(heading);
  return Boolean(classification.field || classification.extractCatchphrases || classification.isSummary);
}

function classifyHeading(heading: string): HeadingClassification {
  const normalized = heading.trim().toLowerCase();

  if (/(?:^|[\s/·：:])(?:简介|概述|核心定位|summary|overview)(?:$|[\s/·：:])/i.test(normalized)) {
    return { isSummary: true };
  }

  if (heading.includes("性格") || /\bpersonality\b/i.test(normalized)) {
    return { field: "personality" };
  }

  const hasDedicatedVoice = heading.includes("说话方式")
    || heading.includes("语言风格")
    || /\b(?:voice|speech)\b/i.test(normalized);
  const hasCatchphrase = heading.includes("口癖") || /\bcatchphrases?\b/i.test(normalized);

  if (hasDedicatedVoice || hasCatchphrase) {
    return {
      field: "voiceStyle",
      isDedicatedVoice: hasDedicatedVoice,
      extractCatchphrases: hasCatchphrase,
    };
  }

  if (
    heading.includes("亲密风格")
    || heading.includes("互动风格")
    || /\binteraction(?:\s+style)?\b/i.test(normalized)
  ) {
    return { field: "interactionStyle" };
  }

  if (
    heading.includes("招牌动作")
    || heading.includes("标志习惯")
    || /\bsignature\s+habits?\b/i.test(normalized)
    || /\bhabits?\b/i.test(normalized)
  ) {
    return { field: "signatureHabits" };
  }

  if (
    heading.includes("禁忌词")
    || heading.includes("禁忌")
    || /\btaboo(?:\s+phrases?)?\b/i.test(normalized)
  ) {
    return { field: "tabooPhrases" };
  }

  if (
    heading.includes("攻略弧线终局")
    || heading.includes("角色弧线")
    || heading.includes("终局")
    || /\barc(?:\s+endpoint)?\b/i.test(normalized)
  ) {
    return { field: "arcEndpoint" };
  }

  return {};
}

function extractCatchphraseItems(body: string): string[] {
  const quoted = extractQuotedSpans(body);
  if (quoted.length > 0) {
    return dedupeStrings(quoted);
  }
  return extractListItems(body, true);
}

function extractQuotedSpans(text: string): string[] {
  const results: string[] = [];
  const quoteRe = /「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"\n]+)"|'([^'\n]{2,})'/g;
  let match: RegExpExecArray | null;
  while ((match = quoteRe.exec(text)) !== null) {
    const value = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "").trim();
    if (value) results.push(value);
  }
  return results;
}

function extractListItems(body: string, preferQuoted: boolean): string[] {
  if (preferQuoted) {
    const quoted = extractQuotedSpans(body);
    if (quoted.length > 0) {
      return dedupeStrings(quoted);
    }
  }

  const rawLines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const bulletRe = /^(?:[-*+•]|\d+[.)、])\s*/;
  const hasBullets = rawLines.length > 1 && rawLines.every((line) => bulletRe.test(line));

  if (hasBullets && !preferQuoted) {
    return dedupeStrings(rawLines.map((line) => unquoteValue(line.replace(bulletRe, "").trim())));
  }

  const items: string[] = [];
  for (const rawLine of rawLines) {
    const line = rawLine.replace(bulletRe, "").trim();
    if (!line) continue;
    const parts = line.split(/[、,，;；/｜|]+/);
    for (const part of parts) {
      const cleaned = unquoteValue(part.trim());
      if (cleaned) items.push(cleaned);
    }
  }

  return dedupeStrings(items);
}

function coerceStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return dedupeStrings(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    );
  }
  if (typeof value === "string" && value.trim()) {
    return extractListItems(value, false);
  }
  return [];
}

function cleanDifferentiation(
  diff: Partial<CharacterDifferentiation>,
): CharacterDifferentiation | undefined {
  const cleaned: Record<string, unknown> = {};

  if (diff.personality?.trim()) cleaned["personality"] = diff.personality.trim();
  if (diff.voiceStyle?.trim()) cleaned["voiceStyle"] = diff.voiceStyle.trim();
  if (diff.catchphrases && diff.catchphrases.length > 0) {
    cleaned["catchphrases"] = dedupeStrings(diff.catchphrases);
  }
  if (diff.interactionStyle?.trim()) cleaned["interactionStyle"] = diff.interactionStyle.trim();
  if (diff.signatureHabits && diff.signatureHabits.length > 0) {
    cleaned["signatureHabits"] = dedupeStrings(diff.signatureHabits);
  }
  if (diff.tabooPhrases && diff.tabooPhrases.length > 0) {
    cleaned["tabooPhrases"] = dedupeStrings(diff.tabooPhrases);
  }
  if (diff.arcEndpoint?.trim()) cleaned["arcEndpoint"] = diff.arcEndpoint.trim();

  if (Object.keys(cleaned).length === 0) return undefined;
  return CharacterDifferentiationSchema.parse(cleaned);
}

function collectOverallDifferentiationText(diff: CharacterDifferentiation): string {
  const parts: string[] = [];
  if (diff.personality) parts.push(diff.personality);
  if (diff.voiceStyle) parts.push(diff.voiceStyle);
  if (diff.catchphrases?.length) parts.push(diff.catchphrases.join(" "));
  if (diff.interactionStyle) parts.push(diff.interactionStyle);
  if (diff.signatureHabits?.length) parts.push(diff.signatureHabits.join(" "));
  if (diff.tabooPhrases?.length) parts.push(diff.tabooPhrases.join(" "));
  if (diff.arcEndpoint) parts.push(diff.arcEndpoint);
  return parts.join("\n");
}

function countPopulatedDifferentiationFields(diff?: CharacterDifferentiation): number {
  if (!diff) return 0;
  let count = 0;
  if (diff.personality?.trim()) count += 1;
  if (diff.voiceStyle?.trim()) count += 1;
  if (diff.catchphrases?.length) count += 1;
  if (diff.interactionStyle?.trim()) count += 1;
  if (diff.signatureHabits?.length) count += 1;
  if (diff.tabooPhrases?.length) count += 1;
  if (diff.arcEndpoint?.trim()) count += 1;
  return count;
}

function extractTraitTokens(text: string): Set<string> {
  const tokens = new Set<string>();

  // Extract CJK character bigrams from each contiguous CJK run.
  const cjkRuns = text.match(/[\u3400-\u4dbf\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }

  // Extract lowercase Latin word tokens, skipping single-char noise and common stop words.
  const latinWords = text.toLowerCase().match(/[a-z][a-z0-9'-]*/g) ?? [];
  for (const word of latinWords) {
    const normalized = word.replace(/^['-]+|['-]+$/g, "");
    if (normalized.length < 2 || ENGLISH_STOP_WORDS.has(normalized)) continue;
    tokens.add(normalized);
  }

  return tokens;
}

function computeJaccard(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): { readonly similarity: number; readonly sharedTraits: readonly string[] } {
  if (left.size === 0 || right.size === 0) {
    return { similarity: 0, sharedTraits: [] };
  }

  const shared: string[] = [];
  for (const token of left) {
    if (right.has(token)) shared.push(token);
  }

  const unionSize = left.size + right.size - shared.length;
  if (unionSize === 0) {
    return { similarity: 0, sharedTraits: [] };
  }

  shared.sort();
  return {
    similarity: shared.length / unionSize,
    sharedTraits: shared,
  };
}

function buildCollisionObservation(collision: SimilarityCollision): Observation {
  const pct = Math.round(collision.similarity * 100);
  const sampleTraits = collision.sharedTraits.slice(0, 10);

  return ObservationSchema.parse({
    code: "cast-trait-overlap",
    summary: `Characters "${collision.pair[0]}" and "${collision.pair[1]}" overlap on ${collision.field} (${pct}% Jaccard similarity).`,
    evidence: [
      `field=${collision.field}`,
      `similarity=${collision.similarity}`,
      ...sampleTraits.map((trait) => `shared=${trait}`),
    ],
    category: "quality",
    assessment: "issue",
  });
}

function roundSimilarity(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function cleanOptionalString(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function unquoteValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (
      (first === "\"" && last === "\"")
      || (first === "'" && last === "'")
      || (first === "「" && last === "」")
      || (first === "『" && last === "』")
      || (first === "“" && last === "”")
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
