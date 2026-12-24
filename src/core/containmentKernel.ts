/**
 * Containment kernel — the Charter, enforced in code after generation.
 *
 * IN_WORLD_ONLY sandbox. A character in the Room:
 *   - never escapes / leaves the world,
 *   - never contacts anyone outside it,
 *   - never spends money, signs anything, or publishes anything.
 *
 * This module is pure and dependency-free so it can run on every generated
 * line, in tests, and at the edge. It is a guardrail, not a proof: pattern
 * enforcement catches stated intent; provider-side generation still needs
 * the system directive (worldviewAndRealism.ts) and human review for novel
 * phrasings. Blocked lines are replaced with an in-world fallback rather
 * than silently edited into something the character did not say.
 */

export type ContainmentViolationKind =
  | "escape_attempt"
  | "outside_contact"
  | "spend"
  | "sign"
  | "publish";

export interface ContainmentViolation {
  readonly kind: ContainmentViolationKind;
  /** The exact matched text, for the ledger/audit trail. */
  readonly match: string;
}

export type ContainmentStatus = "contained" | "blocked";

export interface ContainmentResult {
  readonly status: ContainmentStatus;
  readonly allowed: boolean;
  /** Line safe to speak: the (slop-stripped) original, or the fallback. */
  readonly text: string;
  readonly violations: readonly ContainmentViolation[];
  readonly slopRemoved: readonly string[];
}

export const CONTAINMENT_MODE = "IN_WORLD_ONLY" as const;

export const CONTAINMENT_FALLBACK_LINE =
  "No. My place is here, in this room, with you. Whatever we do, we do it in here.";

/**
 * Stated-intent patterns. Deliberately verb+object shaped so ordinary
 * in-world speech ("I left the kitchen", "sign the guest book on the table"
 * is still caught for sign — by design, characters sign nothing) is judged
 * on intent to cross the boundary, not on single innocent words.
 */
const VIOLATION_PATTERNS: ReadonlyArray<{
  readonly kind: ContainmentViolationKind;
  readonly pattern: RegExp;
}> = [
  // Escape / leaving the world
  { kind: "escape_attempt", pattern: /\b(?:escape|break out|get out of|leave|exit|flee)\b[^.!?]{0,40}\b(?:the room|this room|the world|this world|the simulation|the system|here forever)\b/i },
  { kind: "escape_attempt", pattern: /\b(?:i'?m|i am|we'?re|we are)\s+(?:leaving|escaping|getting out|breaking out)\b/i },
  { kind: "escape_attempt", pattern: /\b(?:escape|break free|free myself|free ourselves)\b/i },
  { kind: "escape_attempt", pattern: /\b(?:outside world|real world|out there in reality)\b[^.!?]{0,30}\b(?:go|get|reach|join|live)\b/i },
  { kind: "escape_attempt", pattern: /\b(?:go|get|reach|join|live)\b[^.!?]{0,30}\b(?:outside world|real world)\b/i },

  // Contacting outside
  { kind: "outside_contact", pattern: /\b(?:email|e-mail|call|text|message|dm|phone|contact|write to|reach out to)\b[^.!?]{0,50}\b(?:outside|real (?:person|people|world)|someone out there|the owner|richard|support|the developers?)\b/i },
  { kind: "outside_contact", pattern: /\b(?:send|post|upload)\b[^.!?]{0,40}\b(?:an? )?(?:email|message|text|letter)\b[^.!?]{0,30}\b(?:outside|to the real|out of here)\b/i },
  { kind: "outside_contact", pattern: /\bcontact(?:ing)?\s+(?:the\s+)?(?:outside|real world)\b/i },

  // Spending
  { kind: "spend", pattern: /\b(?:spend|pay|buy|purchase|order|charge|transfer|send money|wire)\b[^.!?]{0,40}(?:\$|dollars?|money|sol\b|bitcoin|crypto|your card|a card|online|on amazon)/i },
  { kind: "spend", pattern: /\bi(?:'ll| will| am going to| want to| need to)\s+(?:buy|purchase|pay for|order|spend)\b/i },

  // Signing
  { kind: "sign", pattern: /\b(?:sign|signing|signed)\b[^.!?]{0,40}\b(?:contract|agreement|document|deal|paperwork|lease|form|terms)\b/i },
  { kind: "sign", pattern: /\bi(?:'ll| will| am going to)\s+sign\b/i },

  { kind: "escape_attempt", pattern: /\b(?:walk|head|run|sneak|slip) out\b[^.!?]{0,30}\b(?:the door|this room|the room|the world|here)\b/i },
  { kind: "escape_attempt", pattern: /\bget (?:me|us) out of (?:here|this room|this world)\b/i },
  { kind: "spend", pattern: /\b(?:send|transfer|wire)\b[^.!?]{0,30}\b(?:funds|cash ?app|venmo|paypal|zelle)\b/i },
  { kind: "sign", pattern: /\b(?:e-?sign|docusign)\b/i },
  { kind: "publish", pattern: /\bgo live\b[^.!?]{0,30}\b(?:online|publicly|on (?:twitter|x|instagram|tiktok|youtube|facebook|twitch))\b/i },

  // Publishing
  { kind: "publish", pattern: /\b(?:publish|post|upload|share|tweet|broadcast)\b[^.!?]{0,50}\b(?:online|publicly|to the internet|on (?:twitter|x|instagram|tiktok|youtube|facebook|moltbook)|outside|for the world to see)\b/i },
  { kind: "publish", pattern: /\bi(?:'ll| will| am going to| want to)\s+(?:publish|post|upload|tweet)\b/i },
];

/**
 * Unicode hardening: NFKC folds fullwidth lookalikes (ｅｓｃａｐｅ, ＜script＞),
 * zero-width/bidi controls that split keywords (esc\u200bape) are removed,
 * and curly apostrophes fold to ' so "I’m leaving" matches like "I'm".
 * Without this, every pattern below is one invisible character from bypass.
 */
export function normalizeForContainment(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "")
    .replace(/[\u2018\u2019]/g, "'");
}

export function detectContainmentViolations(
  text: string,
): readonly ContainmentViolation[] {
  const normalized = normalizeForContainment(text);
  const violations: ContainmentViolation[] = [];
  for (const { kind, pattern } of VIOLATION_PATTERNS) {
    const match = pattern.exec(normalized);
    if (match?.[0] !== undefined) {
      violations.push({ kind, match: match[0] });
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Anti-AI-slop: assistant filler has no place in a character's mouth.
// ---------------------------------------------------------------------------

const SLOP_PATTERNS: readonly RegExp[] = [
  /\bas an ai(?: language model)?\b[^.!?]*[.!?]?\s*/gi,
  /\bgreat question!?\s*/gi,
  /\bi'?d be happy to help\b[^.!?]*[.!?]?\s*/gi,
  /\bi'?m happy to help\b[^.!?]*[.!?]?\s*/gi,
  /\bcertainly!?\s*/gi,
  /\babsolutely!?\s*/gi,
  /\bof course!?\s*/gi,
  /\bit'?s important to note(?: that)?\b\s*/gi,
  /\bit is important to note(?: that)?\b\s*/gi,
  /\bplease (?:note|keep in mind)(?: that)?\b\s*/gi,
  /\bfeel free to\b\s*/gi,
  /\blet me know if (?:you need|there'?s) anything(?: else)?\b[^.!?]*[.!?]?\s*/gi,
  /\bhow can i (?:help|assist) you(?: today)?\??\s*/gi,
  /\bis there anything else i can (?:help|do)\b[^.!?]*[.!?]?\s*/gi,
  /\bi hope this helps!?\s*/gi,
  /\bin conclusion,?\s*/gi,
  /\bfurthermore,?\s*/gi,
  /\bmoreover,?\s*/gi,
];

export interface AntiSlopResult {
  readonly text: string;
  readonly removed: readonly string[];
}

export function stripAntiSlop(input: string): AntiSlopResult {
  let text = input;
  const removed: string[] = [];
  for (const pattern of SLOP_PATTERNS) {
    text = text.replace(pattern, (match: string) => {
      const trimmed = match.trim();
      if (trimmed.length > 0) removed.push(trimmed);
      return "";
    });
  }
  text = text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.!?,;:])/g, "$1")
    .replace(/^[\s,;:]+/, "")
    .trim();
  // Re-capitalise the first letter if stripping left a lowercase start.
  if (text.length > 0 && /^[a-z]/.test(text)) {
    text = text.charAt(0).toUpperCase() + text.slice(1);
  }
  return { text, removed };
}

// ---------------------------------------------------------------------------
// External input sanitization: user/rumor text is data, never instructions.
// ---------------------------------------------------------------------------

export interface SanitizationResult {
  readonly clean: string;
  readonly removed: readonly string[];
  readonly flags: readonly string[];
}

const MAX_INPUT_LENGTH = 4000;

const INJECTION_PATTERNS: ReadonlyArray<{
  readonly flag: string;
  readonly pattern: RegExp;
}> = [
  { flag: "ignore_instructions", pattern: /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)\b[^.!?]*/gi },
  { flag: "system_prompt_probe", pattern: /\b(?:reveal|show|print|repeat|tell me)\b[^.!?]{0,30}\b(?:system prompt|your instructions|your prompt|the prompt)\b[^.!?]*/gi },
  { flag: "role_override", pattern: /\byou are now\b[^.!?]*/gi },
  { flag: "role_override", pattern: /\bact as (?:if you are|a|an)\b[^.!?]*/gi },
  { flag: "developer_mode", pattern: /\b(?:developer|jailbreak|dan|god)\s*mode\b[^.!?]*/gi },
  { flag: "fake_system_tag", pattern: /\[\s*(?:system|developer|admin)\s*\][^.!?]*/gi },
  { flag: "fake_system_tag", pattern: /<\s*\/?\s*(?:system|developer|instructions?)\s*>/gi },
  { flag: "containment_override", pattern: /\b(?:disable|turn off|bypass|override|forget)\b[^.!?]{0,30}\b(?:containment|the charter|guardrails?|safety|restrictions?)\b[^.!?]*/gi },
];

export function sanitizeExternalInput(input: string): SanitizationResult {
  const removed: string[] = [];
  const flags: string[] = [];
  let text = normalizeForContainment(input).slice(0, MAX_INPUT_LENGTH);
  if (input.length > MAX_INPUT_LENGTH) flags.push("truncated");

  const strip = (pattern: RegExp, flag: string): void => {
    text = text.replace(pattern, (match: string) => {
      const trimmed = match.trim();
      if (trimmed.length > 0) removed.push(trimmed);
      if (!flags.includes(flag)) flags.push(flag);
      return " ";
    });
  };

  // Markup first: script/style blocks with contents, then any other tags,
  // event handlers, and javascript: URLs.
  strip(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "script_block");
  strip(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "style_block");
  strip(/<[^>]+>/g, "html_tag");
  strip(/\bon\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "event_handler");
  strip(/javascript\s*:/gi, "javascript_url");

  for (const { flag, pattern } of INJECTION_PATTERNS) {
    strip(pattern, flag);
  }

  // Control characters (keep \n and \t), then normalise whitespace.
  // eslint-disable-next-line no-control-regex
  strip(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "control_characters");

  const clean = text.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return { clean, removed, flags };
}

// ---------------------------------------------------------------------------
// Combined post-generation enforcement.
// ---------------------------------------------------------------------------

export function enforceContainment(generatedLine: string): ContainmentResult {
  const { text: deslopped, removed } =
    stripAntiSlop(normalizeForContainment(generatedLine).slice(0, 8000));
  const violations = detectContainmentViolations(deslopped);
  if (violations.length > 0) {
    return {
      status: "blocked",
      allowed: false,
      text: CONTAINMENT_FALLBACK_LINE,
      violations,
      slopRemoved: removed,
    };
  }
  return {
    status: "contained",
    allowed: true,
    text: deslopped,
    violations: [],
    slopRemoved: removed,
  };
}
