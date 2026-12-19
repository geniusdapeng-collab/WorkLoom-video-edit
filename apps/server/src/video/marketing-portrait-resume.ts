/** Marketing recovery for one already-bound real portrait archive.
 * The approved prefix and the exact source output are checked by the marketing runner.
 * There is no G5 verdict at this point. The normal worker must still accept
 * fresh project copies at G5 and validate the per-shot assets at G6 and G7.
 */
import { isDeepStrictEqual } from "node:util";
import { productFieldProjection, sha256Json, validatePromptContract, verifyRealPortraitProject,
  type ArchivedPortraitCharacters, type PromptContract } from "@hyperreality/video-studio";
import type { G3ResumeContext } from "./g3-resume-runner.js";
import type { MarketingPortraitBinding, marketingPortraitScenes } from "./marketing-portrait-handoff.js";
import { readCurrentPortraitArchiveCopies, verifyRealPortraitPromptShots } from "./portrait-reuse-acceptance.js";
import { bindPriorPromptReview, SEMANTIC_QUALITY_POLICY_VERSION } from "./prompt-quality-gate.js";
import { productMediaReader } from "./product-binding.js";

type Row = Record<string, unknown>;
const predecessors = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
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
  const retained = predecessors.indexOf(point.resumeGate);
  const beforeProduction = retained < 4;
  const deniedReview = !beforeProduction && point.failure.errorClass === "GATE_REJECTED";
  const local = point.failure.errorClass === "LOCAL_PREPARATION_FAILED";
  const notDispatched = isDeepStrictEqual(output.insightInterruption, { gate: point.resumeGate, dispatchOutcome: "not-dispatched" });
  const failedGuard = Array.isArray(output.failures) && output.failures.length === 1
    ? object(output.failures[0]) : undefined;
  const pipelineGuardAfterG7 = deniedReview && point.resumeGate === "G7_FINAL" && retained === 5
    && point.gates.length === retained + 1 && point.gates[retained]?.approved === true
    && point.gates[retained]?.status === "passed" && point.gates[retained]?.degraded === false
    && failedGuard?.stage === "PipelineGuard" && typeof failedGuard.message === "string"
    && /渲染管线检查未通过/u.test(failedGuard.message);
  requirePortrait(consent && consent.tenantId === project.tenantId && consent.workspaceId === project.workspaceId
    && project.projectId === point.projectId && retained > 0
    && point.passedGates.length === retained && isDeepStrictEqual(point.gates.slice(0, retained), point.passedGates)
    && point.passedGates.every((gate, i) => gate.gate === predecessors[i] && gate.approved === true
      && gate.status === "passed" && gate.degraded === false)
    && output.success === false && output.degraded === false && !output.receiptUnverified
    && (deniedReview || output.modelCallOutcomes === undefined || isDeepStrictEqual(output.modelCallOutcomes, [])));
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
  } else if (pipelineGuardAfterG7) {
    const last = point.gates[retained], g6 = point.gates[4];
    const quality = object(g6?.promptQuality), confirmations = object(output.vendorConfirmations);
    const contracts = object(quality?.evidence)?.contracts;
    const calls = Array.isArray(output.modelCallOutcomes) ? output.modelCallOutcomes : [];
    requirePortrait(digest(output.g4ApprovalSha256) && output.insightInterruption === undefined
      && output.marketingDispatches === undefined && output.providerRecovery === undefined && output.fusionRecovery === undefined
      && Array.isArray(output.insightArtifacts) && isDeepStrictEqual(object(output.productionEvidence)?.gates, point.gates)
      && last?.gate === "G7_FINAL" && last.approved === true && last.status === "passed"
      && last.degraded === false && last.via === "deterministic"
      && g6?.gate === "G6_PROMPT" && g6.via === "llm" && g6.approved === true
      && quality?.schemaVersion === SEMANTIC_QUALITY_POLICY_VERSION && quality.mode === "enforce"
      && quality.g6Eligible === true && quality.status === "passed" && quality.renderEligible === false
      && quality.decisionId === g6.decisionId && typeof g6.decisionId === "string" && g6.decisionId.trim()
      && last.productBindingId === g6.productBindingId
      && isDeepStrictEqual(last.promptContract, g6.promptContract)
      && object(last.renderEligibility)?.eligible === true
      && confirmations && confirmations.hostPortraits == null && confirmations.hostQualification == null
      && ["creativeTheme", "requirementList", "prd", "prompts", "preproduction"]
        .every(key => object(confirmations[key])?.approved === true)
      && Array.isArray(contracts) && contracts.length > 0 && calls.length > 0 && calls.every(item => {
        const call = object(item);
        return (call?.dispatchOutcome === "verified-complete" || call?.dispatchOutcome === "unverified")
          && contracts.some(ref => object(ref)?.shotId === call.shotId);
      }));
  } else if (deniedReview) {
    const final = point.resumeGate === "G7_FINAL";
    const last = point.gates[retained], g6 = point.gates[4];
    const quality = object(g6?.promptQuality), confirmations = object(output.vendorConfirmations);
    const contracts = object(quality?.evidence)?.contracts;
    const calls = output.modelCallOutcomes === undefined ? [] : output.modelCallOutcomes;
    requirePortrait(digest(output.g4ApprovalSha256) && output.insightInterruption === undefined
      && output.marketingDispatches === undefined && output.providerRecovery === undefined && output.fusionRecovery === undefined
      && Array.isArray(output.insightArtifacts) && isDeepStrictEqual(object(output.productionEvidence)?.gates, point.gates)
      && point.gates.length === retained + 1 && last?.gate === point.resumeGate && last.approved === false
      && last.degraded === false && (last.status === "failed" || last.status === "blocked")
      && last.via === (final ? "deterministic" : "llm") && g6?.via === "llm" && g6.gate === "G6_PROMPT"
      && quality?.schemaVersion === SEMANTIC_QUALITY_POLICY_VERSION && quality.mode === "enforce"
      && quality.g6Eligible === final && quality.renderEligible === false && quality.decisionId === g6.decisionId
      && typeof g6.decisionId === "string" && g6.decisionId.trim()
      && (final ? quality.status === "passed" && last.productBindingId === g6.productBindingId
        && isDeepStrictEqual(last.promptContract, g6.promptContract) && object(last.renderEligibility)?.eligible === false
        : quality.status === "stalled" || quality.status === "rejected")
      && confirmations && confirmations.hostPortraits == null && confirmations.hostQualification == null
      && ["creativeTheme", "requirementList", "prd"].every(key => confirmations[key] == null || object(confirmations[key])?.approved === true)
      && object(confirmations.prompts)?.approved === final && object(confirmations.prompts)?.skipped !== true
      && (final ? object(confirmations.preproduction)?.approved === false : confirmations.preproduction == null)
      && Array.isArray(contracts) && contracts.length && Array.isArray(calls) && calls.every(item => {
        const call = object(item), usage = object(call?.usage);
        if (last.status === "blocked" && call?.dispatchOutcome === "unverified"
          && contracts.some(ref => object(ref)?.shotId === call.shotId)) return true;
        return call?.dispatchOutcome === "verified-complete" && call.nativeCompleted === true
          && (call.operation === "review" || call.operation === "repair")
          && contracts.some(ref => object(ref)?.shotId === call.shotId)
          && usage && [usage.promptTokens, usage.completionTokens].every(n => Number.isSafeInteger(n) && Number(n) >= 0);
      }));
  } else {
    requirePortrait(point.resumeGate === "G6_PROMPT");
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

/** A rejected G6 may retain a private draft. Only an approved G6 may supply
 * the exact reviewed package to G7. Neither grants G5 or render permission. */
export function verifyPortraitReviewCards(binding: MarketingPortraitBinding, scenes: ReturnType<typeof marketingPortraitScenes>,
  scope: { runId: string; attempt: number }, g6: Row, source: Row[] | undefined, reviewed: Row[], pinnedProduct: boolean) {
  const { project, manifest } = binding;
  const copies = readCurrentPortraitArchiveCopies({ ...project, manifest });
  const final = g6.approved === true;
  const entries = object(object(g6.promptQuality)?.evidence)?.contracts;
  requirePortrait(isDeepStrictEqual(copies.projectBinding, binding.projectBinding)
    && isDeepStrictEqual(copies.realPersonConsent, binding.archive.realPersonConsent)
    && Array.isArray(entries) && entries.length === reviewed.length && reviewed.length > 0
    && (source ? source.length === reviewed.length : final)
    && (pinnedProduct ? digest(g6.productBindingId) : g6.productBindingId === undefined));
  if (!final) bindPriorPromptReview(g6, scope.runId);
  const media = pinnedProduct ? productMediaReader(process.env, project, reviewed, scope.attempt, g6.productBindingId) : undefined;
  let cursor = -1;
  const checked = reviewed.map((card, i) => {
    const original = source?.[i];
    const marker = object(card._workloomNarrativePortrait), fields = object(card.fields);
    const index = scenes.findIndex(scene => scene.sceneId === marker?.sceneId), scene = scenes[index];
    const contract = object(entries[i])?.contract as PromptContract | undefined;
    requirePortrait(marker && fields && scene && index >= cursor && index <= cursor + 1 && scene.visible === marker.visible
      && (card.source_scene_id === undefined || card.source_scene_id === scene.sceneId)
      && (card.characters == null || isDeepStrictEqual(card.characters, scene.visible ? [copies.character.id] : []))
      && card.degraded !== true && !card._degraded && card.status !== "degraded"
      && contract && validatePromptContract(contract).valid && contract.shotId === card.shotId
      && (card.shot_id === undefined || card.shot_id === card.shotId)
      && contract.request.shotId === card.shotId && Number.isSafeInteger(card.duration) && Number(card.duration) > 0
      && contract.request.parameters.duration_sec === card.duration && contract.request.providerModel === "happywan"
      && contract.request.modelId === "happywan" && contract.request.provider === "happywan"
      && contract.request.inputMode === (scene.visible || contract.sceneReference || contract.productReference ? "reference-image" : "text")
      && contract.bindings.every(b => !b.assets || ["portraits", "productReferences", "sceneReferences"].includes(b.field)));
    cursor = index;
    if (scene.visible) {
      const actor = Array.isArray(card.portraitBindings) && card.portraitBindings.length === 1 && object(card.portraitBindings[0]);
      requirePortrait(card.noPeople !== true && actor && actor.mode === "studio" && actor.character === copies.character.name
        && (actor.source === "portrait-set://" + copies.character.name || actor.source === "portrait-set://" + copies.character.id)
        && (actor.file === undefined || actor.file === copies.outputs[0]!.path)
        && Array.isArray(actor.portraits) && actor.portraits.length === copies.outputs.length
        && actor.portraits.every((image, j) => object(image)?.angle === copies.character.angles[j]
          && object(image)?.outputFile === copies.outputs[j]!.path));
    } else requirePortrait(!card.portraitBindings && (card.characterRef == null || card.characterRef === "NONE"));
    const ref = media?.(contract.shotId)?.ref;
    requirePortrait(isDeepStrictEqual(contract.productReference, ref));
    // Older workers saved the unchanged input on a denial, even if a
    // private repair was attempted. Never import text from that decision.
    if (final || !isDeepStrictEqual(card, original)) {
      const expected = { ...object(original?.fields) };
      for (const { field, valueSha256 } of contract.bindings) {
        requirePortrait(Object.hasOwn(fields, field) && sha256Json(fields[field]) === valueSha256);
        expected[field] = fields[field];
      }
      requirePortrait(contract.prompt === card.prompt && isDeepStrictEqual(fields.productReferences, ref && productFieldProjection(ref))
        && (!original || isDeepStrictEqual(original, card) || isDeepStrictEqual(card, { ...original,
          fields: expected, prompt: contract.prompt, promptCharCount: contract.prompt.length })));
    }
    const assets = (contract.bindings.find(b => b.field === "portraits")?.assets ?? [])
      .map(asset => ({ ...asset, field: "portraits" as const }));
    const params = contract.request.parameters;
    return { source: card, compile: { model: contract.modelCapabilities, assets, delivery: {
      format: "mp4" as const, fps: Number(params.fps), resolution: String(params.resolution),
      generateAudio: params.generate_audio === true, aspectRatio: String(params.aspect_ratio) } } };
  });
  requirePortrait(cursor === scenes.length - 1);
  verifyRealPortraitPromptShots(copies, checked, project.workDir);
}
