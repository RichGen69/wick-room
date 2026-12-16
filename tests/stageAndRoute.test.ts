import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { RoomUnifiedStageController } from "../src/render/roomUnifiedStageController";
import { processTurn, DEFAULT_BOND } from "../src/core/roomSeamlessOrchestrator";
import { POST } from "../src/app/api/room/turn/route";
import { middleware, resetRateLimits } from "../src/middleware";

function cues() {
  return processTurn(
    {
      characterKey: "freddy",
      name: "Freddy",
      bond: { ...DEFAULT_BOND },
      skills: {},
      lessons: [],
    },
    { userText: "Thank you.", generatedLine: "Anytime." },
  ).cues;
}

describe("stage controller", () => {
  test("pacing governor holds early frames, renders on interval", () => {
    const controller = new RoomUnifiedStageController({ targetFps: 60 });
    controller.queueCues(cues());
    const first = controller.tick(0);
    assert.equal(first.rendered, true);
    assert.equal(first.cuesApplied, true);
    const early = controller.tick(4); // < 16.7ms interval
    assert.equal(early.rendered, false);
    const onTime = controller.tick(20);
    assert.equal(onTime.rendered, true);
  });

  test("interrupt clears avatar buffer and audio queue", () => {
    let cleared = 0;
    let audioCleared = 0;
    const controller = new RoomUnifiedStageController({
      bridges: {
        avatar: {
          setExpression: () => undefined,
          playGesture: () => undefined,
          setSpeechEnergy: () => undefined,
          clearBuffer: () => {
            cleared += 1;
          },
        },
        soundstage: {
          setRoomTone: () => undefined,
          setSubBass: () => undefined,
          playSting: () => undefined,
          clearAudioQueue: () => {
            audioCleared += 1;
          },
        },
      },
    });
    controller.queueCues(cues());
    controller.interrupt("user_barge_in");
    assert.equal(cleared, 1);
    assert.equal(audioCleared, 1);
    const tick = controller.tick(1000);
    assert.equal(tick.cuesApplied, false);
  });
});

describe("turn route", () => {
  test("valid turn returns spoken line, containment, bond, cues", async () => {
    const response = await POST(
      new Request("http://localhost/api/room/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accountId: "acct-test",
          characterKey: "freddy",
          characterName: "Freddy",
          userText: "Thank you for staying.",
          generatedLine: "I'm not going anywhere.",
        }),
      }),
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      spokenLine: string;
      containment: { status: string };
      bond: { after: { affection: number } };
      cues: { shader: { warmth: number } };
      persistence: string;
    };
    assert.equal(body.spokenLine, "I'm not going anywhere.");
    assert.equal(body.containment.status, "contained");
    assert.ok(body.bond.after.affection > DEFAULT_BOND.affection);
    assert.ok(body.cues.shader.warmth > 0);
    assert.equal(body.persistence, "in_memory_ephemeral");
  });

  test("invalid body is rejected with 400", async () => {
    const response = await POST(
      new Request("http://localhost/api/room/turn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userText: "" }),
      }),
    );
    assert.equal(response.status, 400);
  });
});

describe("middleware", () => {
  test("fails closed when no token configured", () => {
    resetRateLimits();
    delete process.env["ROOM_SESSION_TOKEN"];
    delete process.env["WICK_ROOM_ALLOW_UNAUTHENTICATED_DEV"];
    const response = middleware(
      new Request("http://localhost/api/room/turn", { method: "POST" }),
    );
    assert.ok(response !== undefined);
    assert.equal(response.status, 503);
  });

  test("accepts correct bearer, rejects wrong bearer", () => {
    resetRateLimits();
    process.env["ROOM_SESSION_TOKEN"] = "test-token-not-a-real-secret";
    try {
      const ok = middleware(
        new Request("http://localhost/api/room/turn", {
          method: "POST",
          headers: { authorization: "Bearer test-token-not-a-real-secret" },
        }),
      );
      assert.equal(ok, undefined);
      const bad = middleware(
        new Request("http://localhost/api/room/turn", {
          method: "POST",
          headers: { authorization: "Bearer wrong" },
        }),
      );
      assert.ok(bad !== undefined);
      assert.equal(bad.status, 401);
    } finally {
      delete process.env["ROOM_SESSION_TOKEN"];
    }
  });

  test("non-room paths pass through", () => {
    const response = middleware(new Request("http://localhost/"));
    assert.equal(response, undefined);
  });
});
