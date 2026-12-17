/** Marketing recovery for one already-bound real portrait archive.
 * G1–G4 and the exact source output are checked by the marketing runner.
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
  const dispatch = object(output.marketingDispatches);
  const consent = archive.realPersonConsent;
  requirePortrait(consent && consent.tenantId === project.tenantId && consent.workspaceId === project.workspaceId
    && project.projectId === point.projectId && point.resumeGate === "G6_PROMPT"
    && point.gates.length === predecessors.length && isDeepStrictEqual(point.gates, point.passedGates)
    && predecessors.every((id, i) => {
      const gate = point.gates[i];
      return gate?.gate === id && gate.approved === true && gate.status === "passed" && gate.degraded === false;
    })
    && output.success === false && output.degraded === false && !output.receiptUnverified
    && digest(output.g4ApprovalSha256)
    && isDeepStrictEqual(output.insightInterruption, { gate: "G6_PROMPT", dispatchOutcome: "not-dispatched" })
    && (output.modelCallOutcomes === undefined || isDeepStrictEqual(output.modelCallOutcomes, []))
    && (point.failure.errorClass === "LOCAL_PREPARATION_FAILED" && dispatch?.pending === 0
      && dispatch.unverified === 0 && digest(dispatch.receiptsSha256)
      && Number.isSafeInteger(dispatch.verified) && Number(dispatch.verified) >= 0
      || point.failure.errorClass === "PRODUCTION_FUSION_INVALID" && digest(object(output.fusionRecovery)?.journalSha256)));
  // Unlike a new job, a continuation must never recreate a missing claim.
  // This verifies the original manifest, current authorization, ordered JPEGs,
  // wardrobe, actor profile and the immutable task-to-project binding.
  return verifyRealPortraitProject(archive, project);
}
