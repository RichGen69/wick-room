/**
 * Pixel Streaming 2 status/config. No signal server exists yet: when
 * PIXEL_STREAMING_SIGNAL_URL is unset everything reports dry_run and the
 * frontend shows a labeled placeholder instead of a fake video feed.
 * TURN credentials come from env only and are never returned to clients
 * by the status endpoint (only whether they are configured).
 */
export interface Ps2Status {
  readonly configured: boolean;
  readonly mode: "dry_run" | "configured";
  readonly signalUrl: string | undefined;
  readonly turnConfigured: boolean;
  readonly note: string;
}

export function getPs2Status(
  env: Readonly<Record<string, string | undefined>>,
): Ps2Status {
  const signalUrl = (env["PIXEL_STREAMING_SIGNAL_URL"] ?? "").trim();
  const turnConfigured =
    (env["TURN_URL"] ?? "").trim() !== "" &&
    (env["TURN_USER"] ?? "").trim() !== "" &&
    (env["TURN_PASS"] ?? "").trim() !== "";
  if (signalUrl === "") {
    return {
      configured: false,
      mode: "dry_run",
      signalUrl: undefined,
      turnConfigured,
      note: "No PS2 signal server configured; sessions render a labeled dry-run placeholder. Set PIXEL_STREAMING_SIGNAL_URL (+ TURN_*) to go live.",
    };
  }
  return {
    configured: true,
    mode: "configured",
    signalUrl,
    turnConfigured,
    note: turnConfigured
      ? "Signal URL and TURN configured (connectivity not verified by this status check)."
      : "Signal URL set but TURN incomplete; NAT traversal may fail.",
  };
}
