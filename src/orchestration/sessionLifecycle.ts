/**
 * Session lifecycle tracking — provisioning → streaming → draining → ended
 * (failed reachable from provisioning/streaming). Every transition emits
 * an event to a JARVIS monitor interface so provisioning and streaming
 * sessions are observable end to end.
 */

import type { SessionMode } from "./sessionModes";

export type SessionState =
  | "provisioning"
  | "streaming"
  | "draining"
  | "ended"
  | "failed";

const ALLOWED_TRANSITIONS: Readonly<Record<SessionState, readonly SessionState[]>> = {
  provisioning: ["streaming", "failed", "draining"],
  streaming: ["draining", "failed"],
  draining: ["ended", "failed"],
  ended: [],
  failed: [],
};

export interface SessionEvent {
  readonly sessionId: string;
  readonly mode: SessionMode;
  readonly from: SessionState | "created";
  readonly to: SessionState;
  readonly atMs: number;
  readonly detail?: string;
}

/** What JARVIS implements to watch provisioning/streaming sessions. */
export interface JarvisMonitor {
  onSessionEvent(event: SessionEvent): void;
}

export const MAX_MONITOR_EVENTS = 1000;

export class InMemoryJarvisMonitor implements JarvisMonitor {
  public readonly events: SessionEvent[] = [];

  public onSessionEvent(event: SessionEvent): void {
    this.events.push(event);
    if (this.events.length > MAX_MONITOR_EVENTS) {
      this.events.splice(0, this.events.length - MAX_MONITOR_EVENTS);
    }
  }

  public eventsFor(sessionId: string): SessionEvent[] {
    return this.events.filter((event) => event.sessionId === sessionId);
  }
}

export class SessionTransitionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "SessionTransitionError";
  }
}

export class SessionLifecycle {
  public readonly sessionId: string;
  public readonly mode: SessionMode;
  readonly #monitor: JarvisMonitor | undefined;
  readonly #now: () => number;
  #state: SessionState = "provisioning";
  public readonly history: SessionEvent[] = [];

  public constructor(options: {
    sessionId: string;
    mode: SessionMode;
    monitor?: JarvisMonitor;
    now?: () => number;
  }) {
    this.sessionId = options.sessionId;
    this.mode = options.mode;
    this.#monitor = options.monitor;
    this.#now = options.now ?? Date.now;
    this.#record("created", "provisioning");
  }

  public get state(): SessionState {
    return this.#state;
  }

  public transition(to: SessionState, detail?: string): SessionEvent {
    if (!ALLOWED_TRANSITIONS[this.#state].includes(to)) {
      throw new SessionTransitionError(
        `session ${this.sessionId}: ${this.#state} -> ${to} is not allowed`,
      );
    }
    const from = this.#state;
    this.#state = to;
    return this.#record(from, to, detail);
  }

  #record(
    from: SessionState | "created",
    to: SessionState,
    detail?: string,
  ): SessionEvent {
    const event: SessionEvent =
      detail === undefined
        ? {
            sessionId: this.sessionId,
            mode: this.mode,
            from,
            to,
            atMs: this.#now(),
          }
        : {
            sessionId: this.sessionId,
            mode: this.mode,
            from,
            to,
            atMs: this.#now(),
            detail,
          };
    this.history.push(event);
    try {
      this.#monitor?.onSessionEvent(event);
    } catch {
      // Observability must never break the lifecycle it observes: the
      // transition already happened, so a throwing monitor is swallowed.
    }
    return event;
  }
}
