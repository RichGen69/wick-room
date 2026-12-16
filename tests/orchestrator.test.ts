import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DEFAULT_BOND,
  MAX_BOND_DELTA_PER_TURN,
  MAX_SKILL_XP_PER_TURN,
  processTurn,
  type CharacterState,
} from "../src/core/roomSeamlessOrchestrator";

function freshState(): CharacterState {
  return {
    characterKey: "freddy",
    name: "Freddy",
    bond: { ...DEFAULT_BOND },
    skills: {},
    lessons: [],
  };
}

describe("orchestrator bond drift", () => {
  test("kind words move affection up, gradually and bounded", () => {
    const result = processTurn(freshState(), {
      userText: "Thank you, that means a lot. I appreciate you.",
      generatedLine: "Anytime. That's what I'm here for.",
    });
    assert.ok(result.bondDeltas.affection > 0);
    assert.ok(result.bondDeltas.affection <= MAX_BOND_DELTA_PER_TURN);
    assert.ok(result.bondAfter.affection > result.bondBefore.affection);
    assert.ok(result.bondAfter.affection <= 1);
  });

  test("no axis ever moves more than the per-turn bound, even stacked", () => {
    const result = processTurn(freshState(), {
      userText:
        "Thank you, I trust you, I believe you, well said, good point, " +
        "I've never told anyone this, between you and me, I respect you.",
      generatedLine: "Then we understand each other.",
    });
    for (const axis of ["affection", "trust", "intimacy", "respect"] as const) {
      assert.ok(
        Math.abs(result.bondDeltas[axis]) <= MAX_BOND_DELTA_PER_TURN,
        `${axis} delta ${result.bondDeltas[axis]} exceeds bound`,
      );
    }
  });

  test("hostility moves affection down, still bounded", () => {
    const result = processTurn(freshState(), {
      userText: "You're useless. Shut up.",
      generatedLine: "Alright. I'll give you space.",
    });
    assert.ok(result.bondDeltas.affection < 0);
    assert.ok(result.bondDeltas.affection >= -MAX_BOND_DELTA_PER_TURN);
    assert.ok(result.bondAfter.affection >= 0);
  });

  test("bond axes stay within [0,1] at the ceiling", () => {
    const state: CharacterState = {
      ...freshState(),
      bond: { affection: 0.99, trust: 0.99, intimacy: 0.99, respect: 0.99 },
    };
    const result = processTurn(state, {
      userText: "Thank you, I trust you, well said.",
      generatedLine: "Always.",
    });
    for (const axis of ["affection", "trust", "intimacy", "respect"] as const) {
      assert.ok(result.bondAfter[axis] <= 1, `${axis} above 1`);
    }
  });

  test("neutral turn leaves the bond unchanged", () => {
    const result = processTurn(freshState(), {
      userText: "What time is dinner?",
      generatedLine: "Seven, if the kitchen behaves.",
    });
    assert.deepEqual(result.bondAfter, result.bondBefore);
  });
});

describe("orchestrator lessons and skills", () => {
  test("captures a taught lesson once", () => {
    const first = processTurn(freshState(), {
      userText: "Remember that the blue door sticks in winter.",
      generatedLine: "Blue door. Winter. Got it.",
    });
    assert.equal(first.lessonsTaught.length, 1);
    assert.match(first.lessonsTaught[0] ?? "", /blue door/);
    const second = processTurn(first.nextState, {
      userText: "Remember that the blue door sticks in winter.",
      generatedLine: "Still got it.",
    });
    assert.equal(second.lessonsTaught.length, 0);
  });

  test("skill practice grants bounded xp and accumulates", () => {
    const result = processTurn(freshState(), {
      userText: "Let's practice piano tonight.",
      generatedLine: "Pull up the bench.",
    });
    assert.equal(result.skillUpdates.length, 1);
    const update = result.skillUpdates[0];
    assert.ok(update !== undefined);
    assert.equal(update.skill, "piano");
    assert.ok(update.xpGained > 0 && update.xpGained <= MAX_SKILL_XP_PER_TURN);
    assert.equal(result.nextState.skills["piano"], update.totalXp);
  });
});

describe("orchestrator turn shape", () => {
  test("emits synchronized shader/soundstage/avatar cues", () => {
    const result = processTurn(freshState(), {
      userText: "Thank you for staying.",
      generatedLine: "I'm not going anywhere.",
    });
    assert.ok(result.cues.shader.warmth >= 0 && result.cues.shader.warmth <= 1);
    assert.ok(result.cues.soundstage.subBass >= 0);
    assert.ok(result.cues.avatar.speechEnergy > 0);
    assert.equal(result.containmentStatus, "contained");
  });

  test("missing generated line uses labelled template fallback", () => {
    const result = processTurn(freshState(), { userText: "Hello." });
    assert.equal(result.spokenLineSource, "template_fallback_no_provider");
    assert.ok(result.spokenLine.length > 0);
  });
});
