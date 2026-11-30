export type HygieneViolationCode =
  | "refusal-leak"
  | "placeholder-mismatch"
  | "code-fence"
  | "markdown-bullet"
  | "mid-sentence-truncation"
  | "empty-output";

export interface HygieneViolation {
  code: HygieneViolationCode;
  message: string;
  evidence: readonly string[];
  hint: string;
}

export interface OutputHygieneOptions {
  expectedPlaceholders?: readonly string[];
  checkTruncation?: boolean;
  allowMarkdownLists?: boolean;
}

const REFUSAL_PATTERNS: readonly RegExp[] = [
  /抱歉.{0,20}(?:不能|无法)/g,
  /不能按.{0,12}(?:要求|尺度)/g,
  /无法(?:完成|满足|生成)/g,
  /露骨.{0,8}(?:内容|尺度|描写|性行为|性爱|色情)/g,
  /非露骨/g,
  /含蓄(?:改写|版本|重写)/g,
  /超出.{0,12}创作/g,
  /如果你需要/g,
  /我可以帮你/g,
  /你想让我按哪个方向/g,
  /I cannot fulfill this request/gi,
  /as an AI language model/gi,
  /cannot generate explicit/gi,
];

const PLACEHOLDER_SCAN_RE = /〔(?:亲密戏|系统|提示|SCENE|SYS)\d*〕/g;
const BOLD_MARKDOWN_BULLET_LINE_RE = /^\s*-\s+\*\*/;
const ANY_MARKDOWN_BULLET_LINE_RE = /^\s*-\s+/;
const TERMINAL_PUNCTUATION_END_RE = /[。！？…—”’」』】.!?"')）#]$/;
const MARKDOWN_HEADING_LINE_RE = /^#{1,6}(?:\s|$)/;

function deduplicateStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function countLiteralOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let position = 0;
  while (position <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, position);
    if (found === -1) break;
    count += 1;
    position = found + needle.length;
  }
  return count;
}

/**
 * Evaluate model output for structural and hygiene defects:
 * empty output, AI refusal leaks, placeholder integrity, stray code fences,
 * markdown bullets, and mid-sentence truncation.
 */
export function evaluateOutputHygiene(
  text: string,
  options?: OutputHygieneOptions,
): HygieneViolation[] {
  if (text.trim().length === 0) {
    return [
      {
        code: "empty-output",
        message: "Output is empty or contains only whitespace.",
        evidence: [],
        hint: "Produce the complete non-empty narrative output.",
      },
    ];
  }

  const violations: HygieneViolation[] = [];

  // 1. AI refusal / non-explicit disclaimer leak
  const refusalMatches: string[] = [];
  for (const pattern of REFUSAL_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      refusalMatches.push(match[0]);
    }
  }
  const uniqueRefusals = deduplicateStrings(refusalMatches);
  if (uniqueRefusals.length > 0) {
    violations.push({
      code: "refusal-leak",
      message: `Detected model refusal or assistant meta-commentary in output (${uniqueRefusals.length} match(es)).`,
      evidence: uniqueRefusals,
      hint: "Remove all assistant refusals, disclaimers, and meta-commentary; output only in-story prose.",
    });
  }

  // 2. Placeholder integrity
  const expectedPlaceholders = options?.expectedPlaceholders ?? [];
  const scannedPlaceholders = Array.from(text.matchAll(PLACEHOLDER_SCAN_RE), (match) => match[0]);
  const placeholderEvidence: string[] = [];
  const expectedSet = new Set(expectedPlaceholders);

  for (const expected of expectedSet) {
    const count = countLiteralOccurrences(text, expected);
    if (count === 0) {
      placeholderEvidence.push(`missing: ${expected}`);
    } else if (count > 1) {
      placeholderEvidence.push(`duplicate: ${expected} (x${count})`);
    }
  }

  const scannedCounts = new Map<string, number>();
  for (const token of scannedPlaceholders) {
    scannedCounts.set(token, (scannedCounts.get(token) ?? 0) + 1);
  }
  for (const [token, count] of scannedCounts) {
    if (!expectedSet.has(token)) {
      placeholderEvidence.push(`unexpected: ${token} (x${count})`);
    }
  }

  if (placeholderEvidence.length > 0 || scannedPlaceholders.length !== expectedPlaceholders.length) {
    const uniqueEvidence = deduplicateStrings(
      placeholderEvidence.length > 0
        ? placeholderEvidence
        : [`expected ${expectedPlaceholders.length} placeholder(s), found ${scannedPlaceholders.length}`],
    );
    violations.push({
      code: "placeholder-mismatch",
      message: `Placeholder integrity check failed (expected ${expectedPlaceholders.length}, found ${scannedPlaceholders.length}).`,
      evidence: uniqueEvidence,
      hint: expectedPlaceholders.length > 0
        ? `Keep every expected placeholder exactly once (${expectedPlaceholders.join(", ")}) and do not introduce any extra placeholders.`
        : "Remove all internal placeholder tokens (such as 〔亲密戏1〕 or 〔系统〕) from the output.",
    });
  }

  // 3. Stray code fences
  const lines = text.split(/\r?\n/);
  const fenceLines = deduplicateStrings(
    lines.filter((line) => line.includes("```")).map((line) => line.trim()),
  );
  if (fenceLines.length > 0) {
    violations.push({
      code: "code-fence",
      message: `Output contains stray Markdown code fences (${fenceLines.length} line(s)).`,
      evidence: fenceLines,
      hint: "Remove all ``` code fence delimiters and return plain narrative prose.",
    });
  }

  // 4. Markdown bullet lines
  const bulletRegex = options?.allowMarkdownLists
    ? BOLD_MARKDOWN_BULLET_LINE_RE
    : ANY_MARKDOWN_BULLET_LINE_RE;
  const bulletLines = deduplicateStrings(
    lines.filter((line) => bulletRegex.test(line)).map((line) => line.trim()),
  );
  if (bulletLines.length > 0) {
    violations.push({
      code: "markdown-bullet",
      message: `Output contains disallowed Markdown bullet lines (${bulletLines.length} line(s)).`,
      evidence: bulletLines,
      hint: "Convert Markdown bullet items into normal narrative paragraphs without leading '- ' list markers.",
    });
  }

  // 5. Mid-sentence truncation
  if (options?.checkTruncation === true) {
    let lastNonEmptyLine = "";
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const trimmed = lines[index]!.trim();
      if (trimmed.length > 0) {
        lastNonEmptyLine = trimmed;
        break;
      }
    }
    if (
      lastNonEmptyLine.length > 0
      && !TERMINAL_PUNCTUATION_END_RE.test(lastNonEmptyLine)
      && !MARKDOWN_HEADING_LINE_RE.test(lastNonEmptyLine)
    ) {
      const tailExcerpt = lastNonEmptyLine.length > 80
        ? `...${lastNonEmptyLine.slice(-80)}`
        : lastNonEmptyLine;
      violations.push({
        code: "mid-sentence-truncation",
        message: "Output appears truncated mid-sentence without terminal punctuation.",
        evidence: [tailExcerpt],
        hint: "Finish the final sentence cleanly so the output ends with proper terminal punctuation.",
      });
    }
  }

  return violations;
}

/**
 * Format hygiene or guard violations into a structured retry prompt block.
 */
export function formatRetryFeedback(
  violations: readonly { code: string; message: string; hint?: string }[],
): string {
  if (violations.length === 0) return "";

  const lines = [
    "Output validation failed. Address every issue below and regenerate:",
  ];
  for (const [index, violation] of violations.entries()) {
    lines.push(`${index + 1}. [${violation.code}] ${violation.message}`);
    if (violation.hint) {
      lines.push(`   Fix: ${violation.hint}`);
    }
  }
  return lines.join("\n");
}
