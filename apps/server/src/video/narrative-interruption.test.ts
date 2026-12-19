import { describe, expect, it } from "vitest";
import { narrativeInterruptionRecord, narrativePhase3Interruption } from "./narrative-interruption.js";

function gates(extra: Record<string, unknown> = {}) {
  const map = new Map<string, Record<string, unknown>>();
  for (const key of ["G2_THEME", "G3_INSIGHT", "G4_PRD"]) map.set(key, {
    approved: true, status: "passed", degraded: false, via: "llm", ...extra,
  });
  return map;
}
const state = { pending: 0, unverified: 0, verified: 4, receiptsSha256: "c".repeat(64) };
const error = () => Object.assign(new Error("PHASE3_FUSION_UNVERIFIED: phase3 local"), {
  name: "CinematicSkillError", code: "PHASE3_FUSION_UNVERIFIED",
});

describe("narrative phase3 interruption gate", () => {
  it("accepts only a known local phase3 error after three passed gates and a settled dispatch state", () => {
    const value = narrativePhase3Interruption(error(), gates(), () => state);
    expect(value).toMatchObject({ gate: "G6_PROMPT", dispatchOutcome: "not-dispatched",
      errorCode: "PHASE3_FUSION_UNVERIFIED", dispatchState: { pending: 0, unverified: 0, verified: 4 } });
    expect(narrativeInterruptionRecord(value)).toEqual(value);
    expect(narrativePhase3Interruption(Object.assign(new Error("PHASE3_EXECUTION_FAILED: x"), {
      name: "CinematicSkillError", code: "PHASE3_EXECUTION_FAILED" }), gates(), () => state)).toBeNull();
    expect(narrativePhase3Interruption(error(), gates(), () => ({ ...state, pending: 1 }))).toBeNull();
    expect(narrativePhase3Interruption(error(), gates(), () => ({ ...state, unverified: 1 }))).toBeNull();
    expect(narrativePhase3Interruption(error(), gates({ via: "deterministic" }), () => state)).toBeNull();
    expect(narrativePhase3Interruption(error(), new Map([...gates()].slice(0, 2)), () => state)).toBeNull();
    const withG6 = gates(); withG6.set("G6_PROMPT", { approved: true, status: "passed", degraded: false, via: "llm" });
    expect(narrativePhase3Interruption(error(), withG6, () => state)).toBeNull();
    expect(narrativeInterruptionRecord({ ...value!, dispatchState: { ...value!.dispatchState, pending: 1 } })).toBeNull();
  });
});
