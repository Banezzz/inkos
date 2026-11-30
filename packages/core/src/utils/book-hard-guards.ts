import type { BookRules, ForbiddenPatternRule } from "../models/book-rules.js";
import type { Observation } from "../models/observation.js";

export interface HardGuardViolation {
  code: string;
  label: string;
  matches: readonly string[];
  message: string;
}

export interface HardGuardEvalOptions {
  baselineText?: string;
}

export interface LedgerGuardInput {
  summary?: string;
  facts?: ReadonlyArray<{ subject: string; predicate: string; object: string }>;
  hooks?: ReadonlyArray<{ hookId?: string; notes?: string; expectedPayoff?: string }>;
}

const MARKDOWN_BULLET_LINE_RE = /^\s*-\s+/;

type CompiledPattern =
  | { readonly ok: true; readonly regex: RegExp; readonly ignoreCase: boolean }
  | { readonly ok: false; readonly error: string };

function compileForbiddenPattern(rule: ForbiddenPatternRule): CompiledPattern {
  const rawFlags = rule.flags ?? "g";
  const flags = rawFlags.includes("g") ? rawFlags : `${rawFlags}g`;
  try {
    const regex = new RegExp(rule.pattern, flags);
    return { ok: true, regex, ignoreCase: flags.includes("i") };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function collectPatternMatches(text: string, regex: RegExp): string[] {
  const matches: string[] = [];
  for (const match of text.matchAll(regex)) {
    matches.push(match[0]);
  }
  return matches;
}

function deduplicateMatches(
  rawMatches: readonly string[],
  baselineKeys?: ReadonlySet<string>,
  ignoreCase = false,
): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of rawMatches) {
    const key = ignoreCase ? value.toLowerCase() : value;
    if (baselineKeys?.has(key)) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    unique.push(value);
  }
  return unique;
}

/**
 * Extract all outermost balanced delimiter blocks using depth tracking.
 * Nested pairs such as `【outer【inner】tail】` are returned intact as a single block.
 */
export function extractBalancedBlocks(
  text: string,
  open = "【",
  close = "】",
): string[] {
  if (!open || !close) return [];

  const blocks: string[] = [];
  const sameDelimiter = open === close;
  let depth = 0;
  let blockStart = -1;
  let index = 0;

  while (index < text.length) {
    if (sameDelimiter) {
      if (text.startsWith(open, index)) {
        if (depth === 0) {
          blockStart = index;
          depth = 1;
        } else {
          blocks.push(text.slice(blockStart, index + close.length));
          blockStart = -1;
          depth = 0;
        }
        index += open.length;
        continue;
      }
      index += 1;
      continue;
    }

    if (text.startsWith(open, index)) {
      if (depth === 0) {
        blockStart = index;
      }
      depth += 1;
      index += open.length;
      continue;
    }

    if (text.startsWith(close, index)) {
      if (depth > 0) {
        depth -= 1;
        index += close.length;
        if (depth === 0 && blockStart !== -1) {
          blocks.push(text.slice(blockStart, index));
          blockStart = -1;
        }
        continue;
      }
      index += close.length;
      continue;
    }

    index += 1;
  }

  return blocks;
}

/**
 * Check whether every opening delimiter is matched by a closing delimiter in proper nesting order.
 */
export function isBalancedDelimiters(
  text: string,
  open: string,
  close: string,
): { balanced: boolean; unmatchedOpen: number; unmatchedClose: number } {
  if (!open || !close) {
    return { balanced: true, unmatchedOpen: 0, unmatchedClose: 0 };
  }

  if (open === close) {
    let count = 0;
    let index = 0;
    while (index < text.length) {
      if (text.startsWith(open, index)) {
        count += 1;
        index += open.length;
      } else {
        index += 1;
      }
    }
    const unmatchedOpen = count % 2;
    return {
      balanced: unmatchedOpen === 0,
      unmatchedOpen,
      unmatchedClose: 0,
    };
  }

  let depth = 0;
  let unmatchedClose = 0;
  let index = 0;

  while (index < text.length) {
    if (text.startsWith(open, index)) {
      depth += 1;
      index += open.length;
      continue;
    }
    if (text.startsWith(close, index)) {
      if (depth > 0) {
        depth -= 1;
      } else {
        unmatchedClose += 1;
      }
      index += close.length;
      continue;
    }
    index += 1;
  }

  const unmatchedOpen = depth;
  return {
    balanced: unmatchedOpen === 0 && unmatchedClose === 0,
    unmatchedOpen,
    unmatchedClose,
  };
}

/**
 * Evaluate book-level deterministic hard guards against chapter or draft text.
 */
export function evaluateHardGuards(
  text: string,
  rules: BookRules | undefined,
  options?: HardGuardEvalOptions,
): HardGuardViolation[] {
  const guards = rules?.hardGuards;
  if (!guards) return [];

  const violations: HardGuardViolation[] = [];

  for (const rule of guards.forbiddenPatterns ?? []) {
    const label = rule.label ?? rule.pattern;
    const compiled = compileForbiddenPattern(rule);
    if (!compiled.ok) {
      violations.push({
        code: "invalid-pattern",
        label,
        matches: [],
        message: `Invalid hard-guard regex pattern "${rule.pattern}": ${compiled.error}`,
      });
      continue;
    }

    let baselineKeys: Set<string> | undefined;
    if (rule.allowIfInBaseline && options?.baselineText !== undefined) {
      const baselineMatches = collectPatternMatches(options.baselineText, compiled.regex);
      baselineKeys = new Set(
        baselineMatches.map((item) => (compiled.ignoreCase ? item.toLowerCase() : item)),
      );
    }

    const rawMatches = collectPatternMatches(text, compiled.regex);
    const matches = deduplicateMatches(rawMatches, baselineKeys, compiled.ignoreCase);
    if (matches.length > 0) {
      violations.push({
        code: "forbidden-pattern",
        label,
        matches,
        message: `Forbidden pattern "${label}" matched: ${matches.map((m) => JSON.stringify(m)).join(", ")}`,
      });
    }
  }

  for (const pair of guards.requiredBalancedPairs ?? []) {
    const balance = isBalancedDelimiters(text, pair.open, pair.close);
    if (!balance.balanced) {
      const label = pair.label ?? `${pair.open}...${pair.close}`;
      const matchNotes: string[] = [];
      if (balance.unmatchedOpen > 0) {
        matchNotes.push(`${pair.open} (unmatched x${balance.unmatchedOpen})`);
      }
      if (balance.unmatchedClose > 0) {
        matchNotes.push(`${pair.close} (unmatched x${balance.unmatchedClose})`);
      }
      violations.push({
        code: "unbalanced-delimiter",
        label,
        matches: matchNotes,
        message: `Unbalanced delimiter pair "${label}" (${pair.open}...${pair.close}): ${balance.unmatchedOpen} unmatched open, ${balance.unmatchedClose} unmatched close.`,
      });
    }
  }

  if (guards.forbidMarkdownBullets) {
    const bulletLines = deduplicateMatches(
      text
        .split(/\r?\n/)
        .filter((line) => MARKDOWN_BULLET_LINE_RE.test(line))
        .map((line) => line.trim()),
    );
    if (bulletLines.length > 0) {
      violations.push({
        code: "markdown-bullet",
        label: "forbidMarkdownBullets",
        matches: bulletLines,
        message: `Markdown bullet lines are forbidden (${bulletLines.length} matched).`,
      });
    }
  }

  if (guards.forbidCodeFences) {
    const fenceLines = deduplicateMatches(
      text
        .split(/\r?\n/)
        .filter((line) => line.includes("```"))
        .map((line) => line.trim()),
    );
    if (fenceLines.length > 0) {
      violations.push({
        code: "code-fence",
        label: "forbidCodeFences",
        matches: fenceLines,
        message: `Code fence markers (\`\`\`) are forbidden (${fenceLines.length} matched).`,
      });
    }
  }

  return violations;
}

/**
 * Evaluate forbidden patterns against state-ledger fields (summary, facts, hooks)
 * so disallowed tokens cannot contaminate long-term story memory.
 */
export function evaluateLedgerHardGuards(
  input: LedgerGuardInput,
  rules: BookRules | undefined,
): HardGuardViolation[] {
  const guards = rules?.hardGuards;
  if (!guards || guards.enforceInStateLedger === false) return [];

  const patterns = guards.forbiddenPatterns;
  if (!patterns || patterns.length === 0) return [];

  const fields: Array<{ field: string; text: string }> = [];
  if (input.summary) {
    fields.push({ field: "summary", text: input.summary });
  }
  for (const [index, fact] of (input.facts ?? []).entries()) {
    if (fact.subject) fields.push({ field: `facts[${index}].subject`, text: fact.subject });
    if (fact.predicate) fields.push({ field: `facts[${index}].predicate`, text: fact.predicate });
    if (fact.object) fields.push({ field: `facts[${index}].object`, text: fact.object });
  }
  for (const [index, hook] of (input.hooks ?? []).entries()) {
    const hookRef = hook.hookId ? `hooks[${hook.hookId}]` : `hooks[${index}]`;
    if (hook.notes) fields.push({ field: `${hookRef}.notes`, text: hook.notes });
    if (hook.expectedPayoff) {
      fields.push({ field: `${hookRef}.expectedPayoff`, text: hook.expectedPayoff });
    }
  }

  const violations: HardGuardViolation[] = [];

  for (const rule of patterns) {
    const baseLabel = rule.label ?? rule.pattern;
    const compiled = compileForbiddenPattern(rule);
    if (!compiled.ok) {
      violations.push({
        code: "invalid-pattern",
        label: baseLabel,
        matches: [],
        message: `Invalid hard-guard regex pattern "${rule.pattern}": ${compiled.error}`,
      });
      continue;
    }

    for (const entry of fields) {
      const rawMatches = collectPatternMatches(entry.text, compiled.regex);
      const matches = deduplicateMatches(rawMatches);
      if (matches.length > 0) {
        violations.push({
          code: "ledger-forbidden-pattern",
          label: `${baseLabel} (${entry.field})`,
          matches,
          message: `State ledger field "${entry.field}" matched forbidden pattern "${baseLabel}": ${matches.map((m) => JSON.stringify(m)).join(", ")}`,
        });
      }
    }
  }

  return violations;
}

/**
 * Format hard-guard violations into concise, actionable retry feedback for writer/reviser prompts.
 */
export function formatHardGuardFeedback(
  violations: readonly HardGuardViolation[],
): string {
  if (violations.length === 0) return "";

  const lines = [
    "Hard-guard checks failed. Fix every item below before returning the text:",
  ];
  for (const [index, violation] of violations.entries()) {
    const matchDetail = violation.matches.length > 0
      ? ` | Matches: ${violation.matches.join(", ")}`
      : "";
    lines.push(`${index + 1}. [${violation.code}] (${violation.label}) ${violation.message}${matchDetail}`);
  }
  return lines.join("\n");
}

/**
 * Convert hard-guard violations into Observation objects conforming to ObservationSchema.
 */
export function hardGuardViolationsToObservations(
  violations: readonly HardGuardViolation[],
): Observation[] {
  return violations.map((violation) => ({
    code: `hard-guard:${violation.code}`,
    summary: violation.message,
    evidence: [...violation.matches],
    category: "quality",
    assessment: "issue",
  }));
}
