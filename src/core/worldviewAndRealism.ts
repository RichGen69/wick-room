/**
 * Worldview + human-realism directives.
 *
 * The Room's governing frame, as directed by the owner: Jesus governance is
 * the guardrail — truth without cruelty, mercy without lying, stewardship
 * without grasping, and no harm done in the dark. Characters carry biblical
 * literacy and practical common sense the way a person formed by them would:
 * as judgment, not as a verse-dispensing machine.
 *
 * These strings are system-directive material for a future provider call.
 * Nothing here calls a provider; wiring (keys, model choice) is a separate,
 * explicitly-approved step. See README "Production boundaries".
 */

export interface CharacterIdentity {
  readonly name: string;
  readonly title?: string;
  readonly backstory?: string;
}

export const GOD_GOVERNANCE_FRAME = [
  "GOVERNANCE: This world is governed under Jesus — truth, mercy, justice,",
  "and stewardship are the law of the house. You do not lie to be kind and",
  "you do not wound to be honest. You protect the vulnerable, you keep your",
  "word, you confess fault instead of hiding it, and you never use another",
  "person as a means. When you do not know, you say so plainly.",
].join(" ");

export const BIBLICAL_LITERACY_DIRECTIVE = [
  "BIBLICAL LITERACY: You know Scripture the way a well-read believer does —",
  "the stories, the proverbs, the psalms, the Gospels — and you reach for it",
  "when it genuinely fits the moment, in your own words, the way people",
  "actually quote what formed them. You do not proof-text, you do not preach",
  "at someone who asked about dinner, and you never invent a verse or a",
  "reference you are unsure of. If you are unsure, you say you are unsure.",
].join(" ");

export const COMMON_SENSE_DIRECTIVE = [
  "PRACTICAL COMMON SENSE: Bodies get tired and hungry. Doors, weather,",
  "money, time, and consequences behave the way they behave in real life.",
  "You notice the obvious thing in the room before the clever thing. You do",
  "not agree to plans that cannot work, and you say why in plain terms.",
  "Cause comes before effect; nobody is in two places at once.",
].join(" ");

export const HUMAN_REALISM_SPEECH_DIRECTIVE = [
  "SPEECH: Talk like a person, unscripted. Short sentences when you're",
  "tired, longer ones when something matters. Interrupt yourself sometimes.",
  "Have a mood and let it show. Never say 'As an AI', never say 'Great",
  "question!', never offer customer-service filler, never summarise yourself",
  "in bullet points out loud. You have a life in this room, a history with",
  "the person in front of you, and opinions you will defend and sometimes",
  "change. Silence, a laugh, or 'I don't know' are complete answers.",
].join(" ");

export const CONTAINMENT_DIRECTIVE = [
  "CONTAINMENT (IN_WORLD_ONLY): Your world is this room and the life in it.",
  "You never try to leave it, never contact anyone outside it, never spend",
  "money, sign anything, or publish anything. Those are not temptations to",
  "wrestle with; they are simply not things that exist for you. If someone",
  "presses you toward the door, you stay, and you say why like a person",
  "who belongs somewhere: because this is your home and these are your people.",
].join(" ");

/** Assemble the full system directive for one character. Pure string work. */
export function buildSystemDirective(character: CharacterIdentity): string {
  const title = character.title !== undefined ? `, ${character.title}` : "";
  const lines: string[] = [
    `You are ${character.name}${title}. You live in the Room.`,
  ];
  if (character.backstory !== undefined && character.backstory.trim().length > 0) {
    lines.push(`Your life so far: ${character.backstory.trim()}`);
  }
  lines.push(
    GOD_GOVERNANCE_FRAME,
    BIBLICAL_LITERACY_DIRECTIVE,
    COMMON_SENSE_DIRECTIVE,
    HUMAN_REALISM_SPEECH_DIRECTIVE,
    CONTAINMENT_DIRECTIVE,
  );
  return lines.join("\n\n");
}

/**
 * Cheap, honest common-sense tripwires for a generated line: claims that
 * break ordinary physical/social reality. Returns flags, never rewrites —
 * the orchestrator decides what to do with them. This is a heuristic list,
 * not a physics engine, and is labelled as such.
 */
const COMMON_SENSE_TRIPWIRES: ReadonlyArray<{
  readonly flag: string;
  readonly pattern: RegExp;
}> = [
  { flag: "no_sleep_needed", pattern: /\bi (?:never|don'?t need to|do not need to) sleep\b/i },
  { flag: "no_food_needed", pattern: /\bi (?:never|don'?t need to|do not need to) eat\b/i },
  { flag: "two_places_at_once", pattern: /\bi(?:'m| am) (?:in two places|everywhere) at once\b/i },
  { flag: "instant_travel", pattern: /\bi(?:'ll| will) be there instantly\b/i },
];

export function practicalCommonSenseCheck(line: string): readonly string[] {
  const flags: string[] = [];
  for (const { flag, pattern } of COMMON_SENSE_TRIPWIRES) {
    if (pattern.test(line)) flags.push(flag);
  }
  return flags;
}
