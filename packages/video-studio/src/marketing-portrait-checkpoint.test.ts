import { describe, expect, it } from "vitest";
import { portraitCheckpointAllowed } from "./marketing-portrait-checkpoint.js";

const order = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD"];
const pass = (gate: string) => ({ gate, approved: true, status: "passed", via: "llm", degraded: false });
const prev = (count: number, interrupted = false) => {
  const gate = order[count] ?? "G6_PROMPT";
  const gates = order.slice(0, count).map(pass);
  if (!interrupted) gates.push({ ...pass(gate), approved: false, status: "failed" });
  return {
    productionEvidence: { gates },
    ...(interrupted ? { insightInterruption: { gate, dispatchOutcome: "not-dispatched" } } : {}),
    ...(count === 4 ? { g4ApprovalSha256: "a".repeat(64) } : {}),
  };
};

describe("host-bound marketing portrait checkpoints before native recovery", () => {
  it.each([[1, "G2_THEME"], [2, "G3_INSIGHT"], [3, "G4_PRD"]] as const)(
    "requires exactly %i earlier approvals for %s", (count, gate) => {
      const output = prev(count);
      expect(portraitCheckpointAllowed(gate, output)).toBe(true);
      expect(portraitCheckpointAllowed(gate, prev(count, true))).toBe(true);
      expect(portraitCheckpointAllowed(gate, { ...output, g4ApprovalSha256: "a".repeat(64) })).toBe(false);
      expect(portraitCheckpointAllowed(gate, { ...output, marketingDispatches: {} })).toBe(false);
      expect(portraitCheckpointAllowed(gate, { ...output, insightInterruption: { gate, dispatchOutcome: "not-dispatched" } })).toBe(false);
      expect(portraitCheckpointAllowed(gate, { ...prev(count, true), insightInterruption: { gate, dispatchOutcome: "unknown" } })).toBe(false);
      const gates = output.productionEvidence.gates;
      for (const invalid of [
        gates.slice(1), [...gates, pass("G5_PORTRAIT")], [...gates.slice(0, count), pass(gate)],
        [...gates].reverse(), [{ ...pass(order[0]!), degraded: true }, ...gates.slice(1)],
        [{ ...pass(order[0]!), via: "manual" }, ...gates.slice(1)],
      ]) {
        expect(portraitCheckpointAllowed(gate, { productionEvidence: { gates: invalid } })).toBe(false);
      }
    });
  it("still requires an independent signature after G4 and never restores a portrait from submitted prompts", () => {
    const signed = prev(4, true);
    expect(portraitCheckpointAllowed("G6_PROMPT", signed)).toBe(true);
    expect(portraitCheckpointAllowed("G6_PROMPT", { ...signed, g4ApprovalSha256: "missing" })).toBe(false);
    expect(portraitCheckpointAllowed("G6_PROMPT", prev(4))).toBe(false);
    expect(portraitCheckpointAllowed("G7_FINAL", signed)).toBe(false);
    expect(portraitCheckpointAllowed(undefined, prev(2))).toBe(false);
  });
});
