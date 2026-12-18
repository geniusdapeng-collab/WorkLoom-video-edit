import type { MarketingResume } from "./marketing-g3-resume.js";

const sequence = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT"];
const row = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;

// This only restricts where a verified portrait can re-enter the native loop.
// The host authenticates the history and consent. prepareMarketingG3Resume
// independently verifies original bytes, receipts and the current G1 scope.
export function portraitCheckpointAllowed(gate: MarketingResume["resumeGate"], previous: MarketingResume["previousOutput"]) {
  if (!gate) return false;
  const prefix = sequence.indexOf(gate);
  const gates = row(previous.productionEvidence)?.gates;
  const interrupted = previous.insightInterruption !== undefined;
  if (prefix < 1 || !Array.isArray(gates) || gates.length !== prefix + (interrupted ? 0 : 1)) return false;
  for (let i = 0; i < gates.length; i++) {
    const saved = row(gates[i]);
    if (!saved || saved.gate !== sequence[i] || saved.degraded !== false || saved.via !== "llm") return false;
    if (i < prefix ? saved.approved !== true || saved.status !== "passed"
      : saved.approved !== false || (saved.status !== "failed" && saved.status !== "blocked")) return false;
  }
  if (interrupted) {
    const interruption = row(previous.insightInterruption);
    if (interruption?.gate !== gate || interruption.dispatchOutcome !== "not-dispatched") return false;
  }
  if (gate === "G6_PROMPT") {
    return interrupted && typeof previous.g4ApprovalSha256 === "string" && /^[a-f0-9]{64}$/u.test(previous.g4ApprovalSha256);
  }
  return previous.g4ApprovalSha256 === undefined && previous.marketingDispatches === undefined;
}
