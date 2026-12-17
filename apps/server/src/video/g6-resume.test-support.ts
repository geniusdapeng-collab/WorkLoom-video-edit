import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect } from "vitest";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";
import { promptFieldPolicy, type PromptCompileOptions, SHOT_FIELD_SCHEMA_V2 } from "@hyperreality/video-studio";
import { realPortraitReuseFixture } from "./real-portrait-reuse.test-support.js";
import { evaluatePromptPackage, promptContractSummary, writePromptQualityEvidence } from "./prompt-quality-gate.js";
import { saveG6Checkpoint } from "./g6-checkpoint.js";
import { createPreproductionResumeSnapshot } from "./archive-resume.js";

import { sceneFixture } from "@hyperreality/video-studio/testing/scene-archive";
import { attachSceneBindings } from "./scene-binding.js";

const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
export async function rejectedG6Fixture(root: string, withScene = false) {
  const projectId = "P1", tenantId = "test-tenant", workspaceId = "test-workspace", runId = "RUN-1", attempt = 3;
  const workDir = join(root, "workspaces", workspaceId);
  const { copies, input, options, rawIntent, metadata, proof: portraitProof, evidence: portraitEvidence } = await realPortraitReuseFixture(workDir, projectId, { tenantId, workspaceId });
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  const dir = join(gateDir, "prompt-quality");
  mkdirSync(dir, { recursive: true });
  const save = (path: string, text: string) => {
    writeFileSync(path, text, { flag: "wx" });
    return { path, sha256: hash(text) };
  };
  const scope = { tenantId, workspaceId, projectId, runId };
  const archive = join(root, "archive", workspaceId, projectId, "stages", "preproduction");
  mkdirSync(archive, { recursive: true });
  const projectCreatedAt = "2026-01-01T00:00:00.000Z";
  const resumeSnapshot = createPreproductionResumeSnapshot({ scope, projectCreatedAt,
    request: { intent: "离线测试", rawIntent, metadata, isMarketing: false } });
  const stage = save(join(archive, "attempt-3.input.json"), JSON.stringify({ stageId: "preproduction", attempt,
    input: { pipelineKind: "narrative", isMarketing: false, resumeSnapshot } }));
  const actor = copies.character;
  const cuts = [false, true, true].map((visible, i) => {
    const shotId = "S" + (i + 1), sceneId = visible ? "ending" : "opening", duration = 4;
    const angles = visible ? actor.angles : [];
    const marker = { characterId: actor.id, portraitVersion: copies.selectionReceipt.selectedVersion, sceneId, visible, angles };
    const references = angles.map(angle => "portrait-set://" + actor.id + "/v" + marker.portraitVersion + "/" + angle);
    const fields = Object.fromEntries(promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields.map(field => [field.key, "正常文字"]));
    const card = { ...fields, timeline: "T00:00至T00:04", dialogue: "无台词。", character: visible ? actor.name : "无人物",
      portraits: visible ? references : "NONE", scene: visible ? "落日🌄和云海。\n".repeat(320) + "落幕。" : "清晨",
      constraint: "16:9画幅，480p分辨率，24fps，MP4格式" };
    const compile: PromptCompileOptions = {
      titleCard: false, delivery: { aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
      model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "unit",
        modes: ["t2v", "r2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"], resolutions: ["480p"],
        maxPromptChars: 25_000, maxReferenceImages: 50, cameraFixedSupported: false },
      assets: visible ? copies.outputs.map(item => ({ field: "portraits", role: "reference_image", sha256: item.sha256,
        bytes: item.bytes, mediaType: "image/jpeg", sourceRef: relative(workDir, item.path).split("\\").join("/") })) : [],
    };
    const draft = { shotId, sceneType: visible ? "resolution" : "opening", degraded: false, duration,
      timing: { start: i * duration, duration, end: (i + 1) * duration }, characters: visible ? [actor.id] : [],
      prompt: "早期确认前的草稿", fields: card, portraits: card.portraits, _workloomNarrativePortrait: marker,
      ...(visible ? { portraitBindings: [{ mode: "studio", source: "portrait-set://" + actor.id, character: actor.name,
        portraits: angles.map((angle, j) => ({ angle, outputFile: copies.outputs[j]!.path })) }] } : {}),
    };
    return { source: draft, compile };
  });
  const report = "原始 G6 报告，不解析 Markdown。";
  const gate = (key: string, approved = true, targetDir = gateDir) => {
    const { path, sha256 } = save(join(targetDir, key + ".md"), approved ? key : report);
    const status = approved ? "passed" : "blocked";
    const actions = new Map([["G2_THEME", "theme.confirm"], ["G3_INSIGHT", "insight.confirm"], ["G4_PRD", "prd.confirm"],
      ["G6_PROMPT", "prompt.confirm"], ["G7_FINAL", "preproduction.finalize"]]);
    const passed = { status: "passed" as const, detail: "fixture", evidenceRef: "fixture" };
    const { receipt } = evaluateVideoSystemAutoApproval(true, {
      gateKey: key, action: actions.get(key)!, artifactSha256: sha256, factHash: sha256, expectedFactHash: sha256,
      deterministicChecks: [{ ...passed, id: "fixture", category: approved ? "deterministic" : "policy", status: approved ? "passed" : "failed" }],
      budget: passed, qualification: passed, permission: passed, fence: passed,
      evidenceRefs: [{ id: "gate:" + key, kind: "file", sha256, ref: relative(workDir, path) }],
    });
    return { gate: key, approved, status, degraded: false, via: "llm", autoApproval: receipt,
      dispatchEvidence: { invocations: 1, receiptUnverified: false },
      receipts: [{ finishReason: "stop", requestHash: sha256, responseHash: hash("test-response"), responseId: "test-id" }],
      evidence: [{ path, sha256, scope: "complete-text" }] };
  };
  const previous = [gate("G2_THEME"), gate("G3_INSIGHT"), gate("G4_PRD")];
  const rejection = gate("G6_PROMPT", false);
  const context = { ...scope, attempt, workDir, manifest: input.manifest };
  const drafts = cuts.map(c => c.source);
  const promptCheckpoint = saveG6Checkpoint({ ...context, shots: drafts });
  const pin = withScene ? sceneFixture(root, { ...scope, shotIds: ["S1", "S2", "S3"],
    modelId: "happywan", aspectRatio: "16:9" }, ["S1", "S2"]) : undefined;
  attachSceneBindings(pin, scope, cuts);
  const quality = await evaluatePromptPackage({ projectId, runId, stageRunId: runId + ":g6", revision: attempt,
    mode: "enforce", shots: cuts, maxFinalPromptChars: 3000, reviewer: null });
  expect(quality.g6Eligible).toBe(false);
  expect(quality.decision.status).toBe("rejected");
  const proof = writePromptQualityEvidence(dir, quality);
  const entries = proof.contracts;
  const semantic = { path: proof.semanticReportPath, sha256: proof.sha256.semanticReport };
  const decision = { path: proof.decisionPath, sha256: proof.sha256.decision };
  const g6 = { ...rejection, ...(pin ? { sceneArchiveSha256: pin.sha256 } : {}), promptCheckpoint, decisionId: quality.decision.id, promptContract: promptContractSummary(entries.map(e => e.contract)),
    evidence: [...entries, decision, semantic].map(({ path, sha256 }) => ({ path, sha256, scope: "complete-text" })),
    promptQuality: { decisionId: quality.decision.id, mode: "enforce", status: quality.status, g6Eligible: false, evidence: proof } };
  const scenes = [{ sceneId: "opening", sequence: 1, duration: 4, contractActions: [{ actorId: "$scene" }] },
    { sceneId: "ending", sequence: 2, duration: 8, contractActions: [{ actorId: actor.id }] }];
  const output = { success: false, productionEvidence: { schemaVersion: "workloom.preproduction-authority/v1",
    issuer: "workloom.studio-worker", pipelineKind: "narrative", ...scope, attempt, gates: [...previous, g6] },
    vendorConfirmations: { prompts: { report, approved: false }, prd: { prd: { scenePlan: { scenes } } } } };
  const args = () => {
    const outputBytes = Buffer.from(JSON.stringify(output));
    return { ...context, inputSha256: stage.sha256, outputBytes, outputSha256: hash(outputBytes) };
  };
  return { args, pin, g6, entries, drafts, copies, options, semantic, stage, scenes, output, gate, previous, projectCreatedAt, portraitProof, portraitEvidence };
}
