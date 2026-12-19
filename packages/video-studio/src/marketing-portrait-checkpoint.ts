import type { MarketingResume } from "./marketing-g3-resume.js";

const sequence = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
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
  // G6/G7 may be approved and then the vendor PipelineGuard can still reject
  // the same exact prompt package before handoff. That is a report-stage
  // interruption, not a failed gate: keep all six approved gates retryable.
  const afterPipelineGuard = gate === "G7_FINAL" && !interrupted && previous.success === false
    && Array.isArray(gates) && gates.length === sequence.length
    && (() => {
      const failed = Array.isArray(previous.failures) && previous.failures.length === 1
        ? row(previous.failures[0]) : undefined;
      const confirmations = row(previous.vendorConfirmations);
      return failed?.stage === "PipelineGuard" && typeof failed.message === "string"
        && /渲染管线检查未通过/u.test(failed.message)
        && gates.every((value, i) => {
          const saved = row(value);
          if (!saved) return false;
          return saved.gate === sequence[i] && saved.approved === true && saved.status === "passed"
            && saved.degraded === false && saved.via === (i === 5 ? "deterministic" : "llm");
        })
        && row(confirmations?.preproduction)?.approved === true;
    })();
  if (prefix < 1 || !Array.isArray(gates) || gates.length !== prefix + (interrupted ? 0 : 1)) return false;
  if (!afterPipelineGuard) {
    for (let i = 0; i < gates.length; i++) {
      const saved = row(gates[i]);
      if (!saved || saved.gate !== sequence[i] || saved.degraded !== false || saved.via !== (saved.gate === "G7_FINAL" ? "deterministic" : "llm")) return false;
      if (i < prefix ? saved.approved !== true || saved.status !== "passed"
        : saved.approved !== false || (saved.status !== "failed" && saved.status !== "blocked")) return false;
    }
  }
  if (interrupted) {
    const interruption = row(previous.insightInterruption);
    if (interruption?.gate !== gate || interruption.dispatchOutcome !== "not-dispatched") return false;
  }
  if (gate === "G6_PROMPT" || gate === "G7_FINAL") {
    if (typeof previous.g4ApprovalSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(previous.g4ApprovalSha256)) return false;
    if (interrupted) return gate === "G6_PROMPT";
    const g6 = row(gates[4]), quality = row(g6?.promptQuality);
    const final = gate === "G7_FINAL";
    const confirmations = row(previous.vendorConfirmations), prompts = row(confirmations?.prompts);
    return previous.marketingDispatches === undefined && !previous.receiptUnverified
      && previous.providerRecovery === undefined && previous.fusionRecovery === undefined
      && confirmations?.hostPortraits == null && confirmations?.hostQualification == null
      && prompts?.approved === final && prompts.skipped !== true
      && (afterPipelineGuard ? row(row(gates[5])?.renderEligibility)?.eligible === true
        && row(gates[5])?.productBindingId === g6?.productBindingId
        : final ? row(confirmations?.preproduction)?.approved === false && row(row(gates[5])?.renderEligibility)?.eligible === false
        && row(gates[5])?.productBindingId === g6?.productBindingId : confirmations?.preproduction == null)
      && typeof g6?.decisionId === "string" && !!g6.decisionId && quality?.decisionId === g6.decisionId
      && quality.mode === "enforce" && quality.renderEligible === false && quality.g6Eligible === final
      && (final ? quality.status === "passed" : quality.status === "rejected" || quality.status === "stalled");
  }
  return previous.g4ApprovalSha256 === undefined && previous.marketingDispatches === undefined;
}
