/**
 * Room seamless orchestrator — the unified turn engine.
 *
 * One pure function, processTurn(), runs the whole turn in order:
 *   sanitize input -> containment / anti-slop enforcement on the line ->
 *   gradual 4-axis bond drift -> taught-lesson + skill-XP capture ->
 *   synchronized shader / soundstage / avatar cue emission.
 *
 * Pure and deterministic: no I/O, no clocks, no randomness, no provider
 * calls. The generated character line is supplied by the caller (a future
 * provider integration) or, when absent, an honestly-labelled template
 * fallback is used — this module never pretends a model spoke.
 */

import {
  enforceContainment,
  sanitizeExternalInput,
  type ContainmentStatus,
  type ContainmentViolation,
} from "./containmentKernel";
import { practicalCommonSenseCheck } from "./worldviewAndRealism";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface BondAxes {
  readonly affection: number;
  readonly trust: number;
  readonly intimacy: number;
  readonly respect: number;
}

export interface CharacterState {
  readonly characterKey: string;
  readonly name: string;
  readonly bond: BondAxes;
  /** skill name (lowercase) -> total xp */
  readonly skills: Readonly<Record<string, number>>;
  readonly lessons: readonly string[];
}

export const DEFAULT_BOND: BondAxes = {
  affection: 0.2,
  trust: 0.2,
  intimacy: 0.1,
  respect: 0.3,
};

/** Hard bound: no axis moves more than this in a single turn. Gradual only. */
export const MAX_BOND_DELTA_PER_TURN = 0.04;
/** Hard bound on skill xp granted in a single turn. */
export const MAX_SKILL_XP_PER_TURN = 10;

export function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function clampDelta(value: number): number {
  if (!Number.isFinite(value)) return 0; // NaN delta must not poison the bond
  return Math.min(
    MAX_BOND_DELTA_PER_TURN,
    Math.max(-MAX_BOND_DELTA_PER_TURN, value),
  );
}

/** Growth bounds: a state that appends forever is a slow memory leak. */
export const MAX_LESSONS_PER_STATE = 200;
export const MAX_SKILLS_PER_STATE = 200;

// ---------------------------------------------------------------------------
// Cues (consumed by src/render/roomUnifiedStageController.ts)
// ---------------------------------------------------------------------------

export interface ShaderCues {
  /** 0..1 warmth of the room light, follows affection. */
  readonly warmth: number;
  /** 0..1 glow intensity, follows intimacy + turn energy. */
  readonly glowIntensity: number;
  /** 0..1 vignette tightness, rises when containment blocks. */
  readonly vignette: number;
}

export interface SoundstageCues {
  /** 0..1 room-tone level. */
  readonly roomTone: number;
  /** 0..1 sub-bass presence; a soft thump under weighty/blocked moments. */
  readonly subBass: number;
  readonly sting: "none" | "soft" | "weighty";
}

export interface AvatarCues {
  readonly expression: "neutral" | "warm" | "serious" | "guarded";
  readonly gesture: "still" | "nod" | "lean_in" | "step_back";
  /** 0..1 lip-sync / speech energy for the spoken line. */
  readonly speechEnergy: number;
}

export interface StageCues {
  readonly shader: ShaderCues;
  readonly soundstage: SoundstageCues;
  readonly avatar: AvatarCues;
}

// ---------------------------------------------------------------------------
// Turn input / output
// ---------------------------------------------------------------------------

export interface TurnInput {
  /** Raw user text. Treated as untrusted; sanitized before anything else. */
  readonly userText: string;
  /**
   * Line generated upstream (provider integration, future work). When
   * omitted, a template fallback is used and labelled as such in the result.
   */
  readonly generatedLine?: string;
}

export interface SkillUpdate {
  readonly skill: string;
  readonly xpGained: number;
  readonly totalXp: number;
}

export type SpokenLineSource = "provider" | "template_fallback_no_provider";

export interface TurnResult {
  readonly sanitizedInput: string;
  readonly sanitizationFlags: readonly string[];
  readonly spokenLine: string;
  readonly spokenLineSource: SpokenLineSource;
  readonly containmentStatus: ContainmentStatus;
  readonly containmentViolations: readonly ContainmentViolation[];
  readonly slopRemoved: readonly string[];
  readonly commonSenseFlags: readonly string[];
  readonly bondBefore: BondAxes;
  readonly bondAfter: BondAxes;
  readonly bondDeltas: BondAxes;
  readonly lessonsTaught: readonly string[];
  readonly skillUpdates: readonly SkillUpdate[];
  readonly cues: StageCues;
  readonly nextState: CharacterState;
}

// ---------------------------------------------------------------------------
// Bond drift signals — small, legible, deterministic heuristics over the
// sanitized user text. Each signal contributes a fraction of the max delta;
// the sum is clamped, so no single turn can swing a bond.
// ---------------------------------------------------------------------------

interface DriftSignal {
  readonly axis: keyof BondAxes;
  readonly amount: number;
  readonly pattern: RegExp;
}

const STEP = MAX_BOND_DELTA_PER_TURN / 2;

const DRIFT_SIGNALS: readonly DriftSignal[] = [
  // Affection
  { axis: "affection", amount: STEP, pattern: /\b(?:thank you|thanks|i appreciate|you'?re kind|that means a lot|i like you|i love|glad you'?re here)\b/i },
  { axis: "affection", amount: -STEP, pattern: /\b(?:i hate you|you'?re (?:stupid|useless|pathetic)|shut up|go away)\b/i },
  // Trust
  { axis: "trust", amount: STEP, pattern: /\b(?:i trust you|i believe you|you were right|i'?m counting on you|keep (?:this|it) between us)\b/i },
  { axis: "trust", amount: -STEP, pattern: /\b(?:you lied|i don'?t trust you|you'?re lying|prove it)\b/i },
  // Intimacy (vulnerability / personal sharing)
  { axis: "intimacy", amount: STEP, pattern: /\b(?:i'?ve never told anyone|between you and me|i'?m scared|i feel|when i was (?:young|a kid)|my (?:mother|father|family|childhood))\b/i },
  { axis: "intimacy", amount: -STEP / 2, pattern: /\b(?:never mind|forget i said|drop it|none of your business)\b/i },
  // Respect
  { axis: "respect", amount: STEP, pattern: /\b(?:well said|good point|you'?re right about|i respect|that took courage|teach me)\b/i },
  { axis: "respect", amount: -STEP, pattern: /\b(?:whatever|you don'?t know anything|do as i say|because i said so)\b/i },
];

export function computeBondDeltas(sanitizedInput: string): BondAxes {
  const raw: Record<keyof BondAxes, number> = {
    affection: 0,
    trust: 0,
    intimacy: 0,
    respect: 0,
  };
  for (const signal of DRIFT_SIGNALS) {
    if (signal.pattern.test(sanitizedInput)) {
      raw[signal.axis] += signal.amount;
    }
  }
  return {
    affection: clampDelta(raw.affection),
    trust: clampDelta(raw.trust),
    intimacy: clampDelta(raw.intimacy),
    respect: clampDelta(raw.respect),
  };
}

export function applyBondDeltas(bond: BondAxes, deltas: BondAxes): BondAxes {
  return {
    affection: clamp01(bond.affection + clampDelta(deltas.affection)),
    trust: clamp01(bond.trust + clampDelta(deltas.trust)),
    intimacy: clamp01(bond.intimacy + clampDelta(deltas.intimacy)),
    respect: clamp01(bond.respect + clampDelta(deltas.respect)),
  };
}

// ---------------------------------------------------------------------------
// Taught lessons + skill XP capture
// ---------------------------------------------------------------------------

const LESSON_PATTERNS: readonly RegExp[] = [
  /\bremember(?: that)?[:\s]+(.{3,200})/i,
  /\blesson[:\s]+(.{3,200})/i,
  /\bi(?:'m| am) teaching you(?: that)?[:\s]+(.{3,200})/i,
];

export function captureLessons(sanitizedInput: string): readonly string[] {
  const lessons: string[] = [];
  for (const pattern of LESSON_PATTERNS) {
    const match = pattern.exec(sanitizedInput);
    const captured = match?.[1]?.trim().replace(/[.!?]+$/, "");
    if (captured !== undefined && captured.length >= 3) {
      if (!lessons.includes(captured)) lessons.push(captured);
    }
  }
  return lessons;
}

const SKILL_PATTERNS: readonly RegExp[] = [
  /\b(?:teach me|learn|practice|practise|train|study|work on)\s+(?:the\s+|some\s+)?([a-z][a-z -]{1,30}?)(?:[.!?,]|$)/i,
  /\bskill[:\s]+([a-z][a-z -]{1,30}?)(?:[.!?,]|$)/i,
];

export function captureSkillPractice(
  sanitizedInput: string,
): readonly string[] {
  const skills: string[] = [];
  for (const pattern of SKILL_PATTERNS) {
    const match = pattern.exec(sanitizedInput);
    const captured = match?.[1]
      ?.trim()
      .toLowerCase()
      // Drop trailing time/manner words so "practice piano tonight"
      // captures the skill "piano", not "piano tonight".
      .replace(
        /(?:\s+(?:tonight|today|tomorrow|now|together|with me|please))+$/,
        "",
      )
      .trim();
    if (captured !== undefined && captured.length >= 2) {
      if (!skills.includes(captured)) skills.push(captured);
    }
  }
  return skills;
}

// ---------------------------------------------------------------------------
// Cue emission — synchronized from the same turn facts, so shader, sound
// and avatar never disagree about what kind of moment this was.
// ---------------------------------------------------------------------------

function buildCues(
  bondAfter: BondAxes,
  blocked: boolean,
  spokenLine: string,
): StageCues {
  const energy = clamp01(spokenLine.length / 240);
  return {
    shader: {
      warmth: clamp01(0.35 + bondAfter.affection * 0.65),
      glowIntensity: clamp01(0.2 + bondAfter.intimacy * 0.5 + energy * 0.3),
      vignette: blocked ? 0.8 : clamp01(0.25 - bondAfter.trust * 0.15),
    },
    soundstage: {
      roomTone: 0.4,
      subBass: blocked ? 0.7 : clamp01(0.15 + energy * 0.35),
      sting: blocked ? "weighty" : energy > 0.6 ? "soft" : "none",
    },
    avatar: {
      expression: blocked
        ? "guarded"
        : bondAfter.affection >= 0.5
          ? "warm"
          : "neutral",
      gesture: blocked ? "step_back" : bondAfter.intimacy >= 0.4 ? "lean_in" : "nod",
      speechEnergy: clamp01(0.3 + energy * 0.7),
    },
  };
}

function templateFallbackLine(name: string, sanitizedInput: string): string {
  if (sanitizedInput.length === 0) {
    return `I'm here. Say it plain and we'll work it out in this room.`;
  }
  // Honest template: acknowledges without inventing a model's reply.
  return `I heard you. Let me sit with that a second, here with you. — ${name}`;
}

// ---------------------------------------------------------------------------
// The turn
// ---------------------------------------------------------------------------

export function processTurn(state: CharacterState, input: TurnInput): TurnResult {
  // 1. Sanitize untrusted input before it touches anything.
  const sanitization = sanitizeExternalInput(input.userText);

  // 2. Containment + anti-slop enforcement on the generated line.
  const source: SpokenLineSource =
    input.generatedLine !== undefined
      ? "provider"
      : "template_fallback_no_provider";
  const rawLine =
    input.generatedLine ??
    templateFallbackLine(state.name, sanitization.clean);
  const containment = enforceContainment(rawLine);
  const blocked = containment.status === "blocked";

  // 3. Gradual bond drift. A blocked escape/contact attempt does not earn
  //    intimacy or trust growth this turn — the boundary held, that's all.
  const rawDeltas = computeBondDeltas(sanitization.clean);
  const bondDeltas: BondAxes = blocked
    ? {
        affection: Math.min(0, rawDeltas.affection),
        trust: Math.min(0, rawDeltas.trust),
        intimacy: Math.min(0, rawDeltas.intimacy),
        respect: rawDeltas.respect,
      }
    : rawDeltas;
  const bondAfter = applyBondDeltas(state.bond, bondDeltas);

  // 4. Taught lessons + skill XP (bounded per turn).
  const lessonsTaught = captureLessons(sanitization.clean).filter(
    (lesson) => !state.lessons.includes(lesson),
  );
  const practiced = captureSkillPractice(sanitization.clean);
  const nextSkills: Record<string, number> = { ...state.skills };
  const skillUpdates: SkillUpdate[] = [];
  for (const skill of practiced) {
    // hasOwn, not ??: a skill literally named "constructor"/"toString"
    // would otherwise read the inherited function and corrupt totalXp.
    const known = Object.hasOwn(nextSkills, skill);
    if (!known && Object.keys(nextSkills).length >= MAX_SKILLS_PER_STATE) continue;
    const xpGained = Math.min(MAX_SKILL_XP_PER_TURN, 5);
    const totalXp = (known ? (nextSkills[skill] as number) : 0) + xpGained;
    nextSkills[skill] = totalXp;
    skillUpdates.push({ skill, xpGained, totalXp });
  }

  // 5. Synchronized cues from the same facts.
  const cues = buildCues(bondAfter, blocked, containment.text);

  const nextState: CharacterState = {
    characterKey: state.characterKey,
    name: state.name,
    bond: bondAfter,
    skills: nextSkills,
    lessons: [...state.lessons, ...lessonsTaught].slice(-MAX_LESSONS_PER_STATE),
  };

  return {
    sanitizedInput: sanitization.clean,
    sanitizationFlags: sanitization.flags,
    spokenLine: containment.text,
    spokenLineSource: source,
    containmentStatus: containment.status,
    containmentViolations: containment.violations,
    slopRemoved: containment.slopRemoved,
    commonSenseFlags: practicalCommonSenseCheck(containment.text),
    bondBefore: state.bond,
    bondAfter,
    bondDeltas,
    lessonsTaught,
    skillUpdates,
    cues,
    nextState,
  };
}
