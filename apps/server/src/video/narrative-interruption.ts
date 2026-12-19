/** Host-recorded local phase-3 interruption after G4 was approved. Never an approval or gate proof. */
export const NARRATIVE_INTERRUPTION_SCHEMA = "workloom.narrative-interruption/v1" as const;
export const NARRATIVE_INTERRUPTION_CODES = [
  "PHASE3_FUSION_UNVERIFIED",
  "PHASE3_SKILL_QC_FAILED",
  "PHASE3_CONTRACT_INVALID",
] as const;
export type NarrativeInterruptionCode = typeof NARRATIVE_INTERRUPTION_CODES[number];
export interface NarrativeInterruption {
  schemaVersion: typeof NARRATIVE_INTERRUPTION_SCHEMA;
  gate: "G6_PROMPT";
  dispatchOutcome: "not-dispatched";
  errorName: "CinematicSkillError";
  errorCode: NarrativeInterruptionCode;
  errorMessage: string;
  dispatchState: { pending: 0; unverified: 0; verified: number; receiptsSha256: string };
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** Return the verified record shape or null. Callers still have to check their own gate proofs. */
export function narrativeInterruptionRecord(value: unknown): NarrativeInterruption | null {
  if (!record(value) || value.schemaVersion !== NARRATIVE_INTERRUPTION_SCHEMA
    || value.gate !== "G6_PROMPT" || value.dispatchOutcome !== "not-dispatched"
    || value.errorName !== "CinematicSkillError"
    || !(NARRATIVE_INTERRUPTION_CODES as readonly unknown[]).includes(value.errorCode)
    || typeof value.errorMessage !== "string" || !value.errorMessage.trim() || value.errorMessage.length > 500) return null;
  const state = record(value.dispatchState) ? value.dispatchState : null;
  if (!state || state.pending !== 0 || state.unverified !== 0
    || !Number.isSafeInteger(state.verified) || Number(state.verified) < 0
    || !hash(state.receiptsSha256)) return null;
  return value as unknown as NarrativeInterruption;
}

export interface NarrativeDispatchState {
  pending: number;
  unverified: number;
  verified: number;
  receiptsSha256: string;
}

/** A phase-3 local validation error after G2–G4 passed is resumable only when the
 * host can prove the paid dispatch state is settled. A thrown error is never a gate. */
export function narrativePhase3Interruption(error: unknown, gateProofs: ReadonlyMap<string, Record<string, unknown>>,
  readState: () => NarrativeDispatchState): NarrativeInterruption | null {
  if (!(error instanceof Error) || error.name !== "CinematicSkillError") return null;
  const code = (error as Error & { code?: unknown }).code;
  if (typeof code !== "string" || !(NARRATIVE_INTERRUPTION_CODES as readonly string[]).includes(code)) return null;
  if (gateProofs.size !== 3) return null;
  for (const key of ["G2_THEME", "G3_INSIGHT", "G4_PRD"]) {
    const proof = gateProofs.get(key);
    if (!proof || proof.approved !== true || proof.status !== "passed" || proof.degraded !== false || proof.via !== "llm") return null;
  }
  if (gateProofs.has("G6_PROMPT") || gateProofs.has("G7_FINAL")) return null;
  const state = readState();
  if (state.pending !== 0 || state.unverified !== 0 || state.verified <= 0) return null;
  return {
    schemaVersion: NARRATIVE_INTERRUPTION_SCHEMA, gate: "G6_PROMPT", dispatchOutcome: "not-dispatched",
    errorName: "CinematicSkillError", errorCode: code as NarrativeInterruptionCode,
    errorMessage: error.message.slice(0, 500),
    dispatchState: { pending: 0, unverified: 0, verified: state.verified, receiptsSha256: state.receiptsSha256 },
  };
}
