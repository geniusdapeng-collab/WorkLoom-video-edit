import { createHash } from "node:crypto";

type Row = Record<string, unknown>;
function record(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
const expected = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G5_PORTRAIT", "G6_PROMPT", "G7_FINAL"];
const message = "Cannot read properties of undefined (reading 'title')";

/** Recognize the legacy report writer crash, never an approval. The caller
 * must authenticate the worker result, lineage, originals and gate receipts
 * before allowing a deterministic final review of the same G6 package. */
export function isMarketingReportInterruption(output: Row): boolean {
  const proof = record(output.productionEvidence);
  const failures = output.failures;
  if (output.success !== false || output.degraded !== false || output.resumed !== true
    || output.insightInterruption !== undefined || output.receiptUnverified || output.promptContinuation
    || output.promptsRef || output.cliShotlistRef || output.marketingFactsRef || output.shotlistRef || output.scenePolicyReportRef
    || proof.issuer !== "workloom.studio-worker" || proof.schemaVersion !== "workloom.preproduction-authority/v1"
    || proof.pipelineKind !== "marketing" || !Array.isArray(proof.gates) || proof.gates.length !== expected.length
    || !Array.isArray(failures) || failures.length !== 1 || output.failureMessage !== message
    || !Array.isArray(output.modelCallOutcomes) || output.modelCallOutcomes.some(c => record(c).dispatchOutcome !== "verified-complete")
    || !/^[a-f0-9]{64}$/.test(String(record(output.insightContinuation).sourceOutputSha256))) return false;
  const failure = record(failures[0]);
  if (failure.stage !== "HYPERREALITY_SYSTEM" || failure.message !== message || typeof failure.stack !== "string") return false;
  const [error, frame] = failure.stack.split(/\r?\n/, 3);
  if (error !== "TypeError: " + message || !frame
    || !/^\s+at HyperrealitySystem\._generateFinalReport \(.+\/vendor\/supermickey\/hyperreality-system\/index\.js:\d+:\d+\)$/.test(frame)) return false;
  const gates = proof.gates.map(record);
  if (gates.some((gate,i) => gate.gate !== expected[i] || gate.approved !== true || gate.degraded !== false
    || (i === 4 ? gate.status !== "not_applicable" || gate.via !== "deterministic" || gate.basis !== "no-characters-or-products"
      : gate.status !== "passed" || record(gate.autoApproval).outcome !== "passed"))) return false;
  const final = gates[6]!;
  const confirmation = record(record(output.vendorConfirmations).preproduction);
  return record(gates[5]!.promptQuality).g6Eligible === true && final.via === "deterministic"
    && record(final.renderEligibility).eligible === true && confirmation.approved === true && !confirmation.fatal
    && typeof confirmation.report === "string" && !!confirmation.report.trim()
    && createHash("sha256").update(confirmation.report).digest("hex") === record(final.autoApproval).artifactSha256;
}
