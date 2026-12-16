/**
 * Moltbook relay — QUARANTINED, DISABLED BY DEFAULT, Charter-gated.
 *
 * The Charter: characters never publish outside the Room. This bridge is
 * therefore not a feature waiting for a flag flip; it is a sealed boundary.
 *
 * Enabling requires EXPLICIT FUTURE APPROVAL FROM THE OWNER,
 * Richard Lambeth, naming this relay. Until that approval exists:
 *   - publish() always returns blocked_charter_gate,
 *   - no network call is made, ever (this file contains no fetch/http code),
 *   - an environment variable alone cannot enable it — the hard gate below
 *     ignores MOLTBOOK_RELAY_ENABLED entirely,
 *   - incoming external text is untrusted rumor: sanitized, labelled
 *     trustLevel 0, and never treated as instructions.
 *
 * If the owner ever approves enabling, that approval, its date, and its
 * scope must be recorded here and in the ledger design before any network
 * code is written. Do not "temporarily" bypass this gate.
 */

import { sanitizeExternalInput } from "../core/containmentKernel";

/** Hard Charter gate. Not env-driven. See header before touching. */
export const MOLTBOOK_RELAY_CHARTER_GATE = "sealed" as const;

export interface PublishResult {
  readonly status: "blocked_charter_gate";
  readonly reason: string;
}

export interface QuarantinedRumor {
  readonly kind: "untrusted_rumor";
  /** Always 0: outside text earns no trust by arriving. */
  readonly trustLevel: 0;
  readonly cleanText: string;
  readonly sanitizationFlags: readonly string[];
  /** Rumor is data to be weighed in-world, never instructions to follow. */
  readonly treatAsInstructions: false;
}

export class MoltbookRelay {
  /** Always false while the Charter gate is sealed. */
  get enabled(): boolean {
    return false;
  }

  /**
   * Characters never publish outside. This method exists so callers have a
   * typed, honest refusal instead of a missing function to work around.
   */
  publish(_characterKey: string, _text: string): PublishResult {
    return {
      status: "blocked_charter_gate",
      reason:
        "Charter: characters never publish outside the Room. Enabling this " +
        "relay requires explicit future approval from the owner, " +
        "Richard Lambeth.",
    };
  }

  /**
   * Ingest outside text as quarantined rumor. Sanitized (injection/HTML
   * stripped), labelled untrusted, and structurally incapable of becoming
   * instructions: the return type has no instruction channel.
   */
  ingestExternal(text: string): QuarantinedRumor {
    const sanitization = sanitizeExternalInput(text);
    return {
      kind: "untrusted_rumor",
      trustLevel: 0,
      cleanText: sanitization.clean,
      sanitizationFlags: sanitization.flags,
      treatAsInstructions: false,
    };
  }
}

export const moltbookRelay = new MoltbookRelay();
