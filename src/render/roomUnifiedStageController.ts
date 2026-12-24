/**
 * Room unified stage controller — one tick drives shader, soundstage and
 * avatar together so they can never drift out of sync.
 *
 * Framework-agnostic by design: no WebGL, WebRTC, or audio imports. The
 * host app supplies bridges (a real GL uniform setter, a WebAudio graph, a
 * Simli/LiveAvatar session) through the interfaces below; this controller
 * owns pacing, cue application, and interruption semantics only.
 *
 * Interruption: when the user barges in, interrupt() fires the Simli
 * ClearBuffer callback (and the audio/avatar equivalents) exactly once per
 * interruption, so stale speech never plays over the user.
 */

import type { StageCues } from "../core/roomSeamlessOrchestrator";

export interface ShaderUniformBridge {
  setUniform(name: "uWarmth" | "uGlowIntensity" | "uVignette", value: number): void;
}

export interface SoundstageBridge {
  setRoomTone(level: number): void;
  setSubBass(level: number): void;
  playSting(kind: "soft" | "weighty"): void;
  /** Stop queued/playing character audio immediately (barge-in). */
  clearAudioQueue(): void;
}

export interface AvatarBridge {
  setExpression(expression: StageCues["avatar"]["expression"]): void;
  playGesture(gesture: StageCues["avatar"]["gesture"]): void;
  setSpeechEnergy(level: number): void;
  /**
   * Simli ClearBuffer equivalent: drop buffered avatar speech/frames so an
   * interruption takes effect now, not after the buffer drains.
   */
  clearBuffer(): void;
}

export interface StageBridges {
  readonly shader?: ShaderUniformBridge;
  readonly soundstage?: SoundstageBridge;
  readonly avatar?: AvatarBridge;
}

export interface StageControllerOptions {
  /** Frame pacing target. Default 60. */
  readonly targetFps?: number;
  readonly bridges?: StageBridges;
  /** Called on every interruption, after bridges are cleared. */
  readonly onInterrupt?: (reason: string) => void;
}

export interface TickResult {
  /** False when the pacing governor held this frame. */
  readonly rendered: boolean;
  readonly dtMs: number;
  readonly fpsEstimate: number;
  readonly cuesApplied: boolean;
}

export class RoomUnifiedStageController {
  private readonly frameIntervalMs: number;
  private readonly bridges: StageBridges;
  private readonly onInterrupt: ((reason: string) => void) | undefined;
  private lastTickMs: number | null = null;
  private pendingCues: StageCues | null = null;
  private interrupted = false;
  private framesRendered = 0;
  private framesHeld = 0;

  constructor(options: StageControllerOptions = {}) {
    const fps = options.targetFps ?? 60;
    if (!Number.isFinite(fps) || fps <= 0 || fps > 240) {
      throw new Error(`targetFps must be in (0, 240], got ${String(fps)}`);
    }
    this.frameIntervalMs = 1000 / fps;
    this.bridges = options.bridges ?? {};
    this.onInterrupt = options.onInterrupt;
  }

  /** Queue cues from a turn; they apply on the next rendered tick. */
  queueCues(cues: StageCues): void {
    this.pendingCues = cues;
    this.interrupted = false;
  }

  /**
   * Single tick. `nowMs` is supplied by the host (requestAnimationFrame
   * timestamp or equivalent) so the controller stays testable and clock-free.
   */
  tick(nowMs: number): TickResult {
    if (!Number.isFinite(nowMs)) {
      // A NaN timestamp would poison lastTickMs and render every frame
      // unpaced forever; hold the frame and keep the last good clock.
      this.framesHeld += 1;
      return { rendered: false, dtMs: 0, fpsEstimate: 0, cuesApplied: false };
    }
    if (this.lastTickMs === null) {
      this.lastTickMs = nowMs;
      const applied = this.applyPendingCues();
      this.framesRendered += 1;
      return { rendered: true, dtMs: 0, fpsEstimate: 0, cuesApplied: applied };
    }

    const dtMs = nowMs - this.lastTickMs;
    if (dtMs < 0) {
      // Clock stepped backwards: resync instead of holding frames until
      // wall time catches up with the stale timestamp.
      this.lastTickMs = nowMs;
      this.framesHeld += 1;
      return { rendered: false, dtMs: 0, fpsEstimate: 0, cuesApplied: false };
    }
    // Pacing governor: hold frames that arrive early; never spiral trying
    // to catch up — a late frame just renders with its real dt.
    if (dtMs < this.frameIntervalMs) {
      this.framesHeld += 1;
      return {
        rendered: false,
        dtMs,
        fpsEstimate: dtMs > 0 ? 1000 / dtMs : 0,
        cuesApplied: false,
      };
    }

    this.lastTickMs = nowMs;
    const applied = this.interrupted ? false : this.applyPendingCues();
    this.framesRendered += 1;
    return {
      rendered: true,
      dtMs,
      fpsEstimate: dtMs > 0 ? 1000 / dtMs : 0,
      cuesApplied: applied,
    };
  }

  /**
   * Barge-in: clear avatar buffer (Simli ClearBuffer), stop audio, drop
   * pending cues. Safe to call repeatedly; bridges are cleared each call so
   * a second interruption during recovery still silences output.
   */
  interrupt(reason: string): void {
    this.interrupted = true;
    this.pendingCues = null;
    // Isolate bridges: avatar clearBuffer throwing must not leave audio
    // playing over the user (the exact failure interrupt exists to stop).
    try { this.bridges.avatar?.clearBuffer(); } catch { /* keep silencing */ }
    try { this.bridges.soundstage?.clearAudioQueue(); } catch { /* keep silencing */ }
    try { this.onInterrupt?.(reason); } catch { /* host callback */ }
  }

  get stats(): { readonly framesRendered: number; readonly framesHeld: number } {
    return { framesRendered: this.framesRendered, framesHeld: this.framesHeld };
  }

  private applyPendingCues(): boolean {
    const cues = this.pendingCues;
    if (cues === null) return false;
    this.pendingCues = null;

    const { shader, soundstage, avatar } = this.bridges;
    const clamp01 = (v: number): number =>
      Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
    // Each bridge isolated: one throwing bridge (dead GL context, audio
    // graph torn down) must not kill the host's rAF loop or starve the
    // other bridges of their cues.
    const safe = (fn: () => void): void => { try { fn(); } catch { /* bridge down */ } };
    safe(() => shader?.setUniform("uWarmth", clamp01(cues.shader.warmth)));
    safe(() => shader?.setUniform("uGlowIntensity", clamp01(cues.shader.glowIntensity)));
    safe(() => shader?.setUniform("uVignette", clamp01(cues.shader.vignette)));

    safe(() => soundstage?.setRoomTone(clamp01(cues.soundstage.roomTone)));
    safe(() => soundstage?.setSubBass(clamp01(cues.soundstage.subBass)));
    const sting = cues.soundstage.sting;
    if (sting !== "none") {
      safe(() => soundstage?.playSting(sting));
    }

    safe(() => avatar?.setExpression(cues.avatar.expression));
    safe(() => avatar?.playGesture(cues.avatar.gesture));
    safe(() => avatar?.setSpeechEnergy(clamp01(cues.avatar.speechEnergy)));
    return true;
  }
}
