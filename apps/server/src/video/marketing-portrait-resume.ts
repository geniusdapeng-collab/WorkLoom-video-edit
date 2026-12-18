/** Marketing recovery for one already-bound real portrait archive.
 * The approved prefix and the exact source output are checked by the marketing runner.
 * There is no G5 verdict at this point. The normal worker must still accept
 * fresh project copies at G5 and validate the per-shot assets at G6 and G7.
 */
import { isDeepStrictEqual } from "node:util";
import { verifyRealPortraitProject, type ArchivedPortraitCharacters } from "@hyperreality/video-studio";
import type { G3ResumeContext } from "./g3-resume-runner.js";

type Row = Record<string, unknown>;
const predecessors = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD"];
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const object = (value: unknown): Row | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
function requirePortrait(condition: unknown): asserts condition {
  if (!condition) throw new Error("G3_RESUME_PORTRAIT_UNVERIFIED");
}

export function verifyMarketingPortraitResume(
  point: Pick<G3ResumeContext, "projectId" | "gates" | "passedGates" | "previousOutput" | "resumeGate" | "failure">,
  archive: ArchivedPortraitCharacters, project: { workDir: string; projectId: string; tenantId: string; workspaceId: string },
) {
  const output = point.previousOutput;
  const consent = archive.realPersonConsent;
  const beforeProduction = point.resumeGate !== "G6_PROMPT";
  const retained = beforeProduction ? predecessors.indexOf(point.resumeGate) : predecessors.length;
  const local = point.failure.errorClass === "LOCAL_PREPARATION_FAILED";
  const notDispatched = isDeepStrictEqual(output.insightInterruption, { gate: point.resumeGate, dispatchOutcome: "not-dispatched" });
  requirePortrait(consent && consent.tenantId === project.tenantId && consent.workspaceId === project.workspaceId
    && project.projectId === point.projectId && retained > 0
    && point.passedGates.length === retained && isDeepStrictEqual(point.gates.slice(0, retained), point.passedGates)
    && point.passedGates.every((gate, i) => gate.gate === predecessors[i] && gate.approved === true
      && gate.status === "passed" && gate.degraded === false)
    && output.success === false && output.degraded === false && !output.receiptUnverified
    && (output.modelCallOutcomes === undefined || isDeepStrictEqual(output.modelCallOutcomes, [])));
  if (beforeProduction) {
    // The runner authenticates the original bytes, policy and model receipts.
    // A rejected gate is evidence of a failure, never part of the retained prefix.
    const denied = point.gates[retained];
    const confirmations = object(output.vendorConfirmations);
    const keys = ["creativeTheme", "requirementList", "prd"];
    requirePortrait(output.g4ApprovalSha256 === undefined && output.marketingDispatches === undefined
      && output.fusionRecovery === undefined && output.providerRecovery === undefined
      && Array.isArray(output.insightArtifacts) && isDeepStrictEqual(object(output.productionEvidence)?.gates, point.gates)
      && confirmations && [...keys.slice(retained), "hostPortraits", "prompts", "preproduction"].every(key => confirmations[key] == null)
      && (local ? notDispatched && point.gates.length === retained && confirmations[keys[retained - 1]!] == null
        : point.failure.errorClass === "GATE_REJECTED" && output.insightInterruption === undefined
          && point.gates.length === retained + 1 && denied?.gate === point.resumeGate && denied.approved === false
          && denied.degraded === false && (denied.status === "failed" || denied.status === "blocked")
          && denied.via === "llm" && object(denied.dispatchEvidence)?.receiptUnverified === false
          && object(confirmations[keys[retained - 1]!])?.approved === false));
  } else {
    const dispatch = object(output.marketingDispatches);
    requirePortrait(point.gates.length === retained && digest(output.g4ApprovalSha256) && notDispatched
      && (local && dispatch?.pending === 0 && dispatch.unverified === 0 && digest(dispatch.receiptsSha256)
        && Number.isSafeInteger(dispatch.verified) && Number(dispatch.verified) >= 0
        || point.failure.errorClass === "PRODUCTION_FUSION_INVALID" && digest(object(output.fusionRecovery)?.journalSha256)));
  }
  // Unlike a new job, a continuation must never recreate a missing claim.
  // This verifies the original manifest, current authorization, ordered JPEGs,
  // wardrobe, actor profile and the immutable task-to-project binding.
  return verifyRealPortraitProject(archive, project);
}
