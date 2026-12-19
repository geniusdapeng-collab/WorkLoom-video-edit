import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { dirname, join, relative } from "node:path";
import { ArchiveStore } from "@hyperreality/video-studio";
import { realPortraitReuseFixture } from "./real-portrait-reuse.test-support.js";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";
import { createPreproductionResumeSnapshot } from "./archive-resume.js";
import { NarrativeEarlyResumeFallback, prepareNarrativeEarlyResume } from "./narrative-early-resume-runner.js";
import type { ProjectLease } from "./archive-host.js";

const { acquire, append } = vi.hoisted(() => ({ acquire: vi.fn(), append: vi.fn() }));
vi.mock("./archive-host.js", async importOriginal => ({
  ...await importOriginal<typeof import("./archive-host.js")>(), acquireProjectLease: acquire,
}));
vi.mock("@workloom/base/workdata", () => ({ gatewayAppendOnClient: append }));

let root: string;
const release = vi.fn(), query = vi.fn();
const scope = { workspaceId: "test-workspace", tenantId: "test-tenant" };
const projectId = "P1", runId = "RUN-1", attempt = 1, projectCreatedAt = "2026-01-01T00:00:00.000Z";
const outputRef = `stages/preproduction/attempt-${attempt}.output.json`;
const inputRef = `stages/preproduction/attempt-${attempt}.input.json`;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const one = (value: object) => ({ rowCount: 1, rows: [value] });

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "narrative-early-")));
  vi.stubEnv("HR_WORK_DIR", root);
  vi.stubEnv("ARCHIVE_ENABLED", "1");
  acquire.mockReset(); release.mockReset(); append.mockReset(); query.mockReset();
  append.mockResolvedValue({ eventId: "test-event" });
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function fixture(resumeGate: "G2_THEME" | "G3_INSIGHT" | "G4_PRD" | "G6_PROMPT" = "G3_INSIGHT", g6Shape = false) {
  const store = new ArchiveStore(root, scope.workspaceId, projectId);
  await store.ensure({ kind: "narrative", title: "Test", createdAt: projectCreatedAt });
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  await mkdir(gateDir, { recursive: true, mode: 0o700 });
  const scopeForGate = { tenantId: scope.tenantId, workspaceId: scope.workspaceId, projectId, runId, attempt };
  const resumeSnapshot = createPreproductionResumeSnapshot({ scope: { ...scope, projectId, runId },
    projectCreatedAt, request: { intent: "灯塔", rawIntent: "灯塔", metadata: {}, isMarketing: false } });
  const input = { stageId: "preproduction", attempt,
    input: { pipelineKind: "narrative", isMarketing: false, resumeSnapshot } };
  const inputRefAbs = join(store.root, inputRef), outputRefAbs = join(store.root, outputRef);
  void inputRefAbs; void outputRefAbs;
  await store.writeJsonAtomic(inputRef, input);
  const gates: Record<string, unknown>[] = [];
  const actions = new Map([["G2_THEME", "theme.confirm"], ["G3_INSIGHT", "insight.confirm"], ["G4_PRD", "prd.confirm"],
    ["G6_PROMPT", "prompt.confirm"], ["G7_FINAL", "preproduction.finalize"]]);
  const gate = async (key: string, approved: boolean, dir = gateDir, extra: Record<string, unknown> = {}) => {
    const file = join(dir, key + ".md");
    const report = `${key} ${approved ? "通过" : "退修"} 报告`;
    await writeFile(file, report, { mode: 0o600 });
    const sha256 = hash(report);
    const passed = { status: "passed" as const, detail: "fixture", evidenceRef: "fixture" };
    const { receipt } = evaluateVideoSystemAutoApproval(true, {
      gateKey: key, action: actions.get(key)!, artifactSha256: sha256, factHash: sha256, expectedFactHash: sha256,
      deterministicChecks: [{ ...passed, id: "fixture", category: "deterministic", status: approved ? "passed" : "failed" }],
      budget: passed, qualification: passed, permission: passed, fence: passed,
      evidenceRefs: [{ id: "gate:" + key, kind: "file", sha256, ref: relative(workDir, file) }],
    });
    return { gate: key, approved, status: approved ? "passed" : "failed", degraded: false, via: "llm",
      model: "fixture", rerun: !approved,
      autoApproval: receipt,
      dispatchEvidence: { invocations: 1, receiptUnverified: false },
      receipts: [{ finishReason: "stop", requestHash: sha256, responseHash: hash("response"), responseId: "test-id", modelId: "fixture" }],
      evidence: [{ path: file, sha256, scope: "complete-text" }],
      reason: approved ? "通过" : "场景重复，逐项修订", ...extra };
  };
  const order = ["G2_THEME", "G3_INSIGHT", "G4_PRD"] as const;
  if (resumeGate === "G6_PROMPT") {
    for (const key of order) gates.push(await gate(key, true));
  } else {
    for (const key of order.slice(0, order.indexOf(resumeGate))) gates.push(await gate(key, true));
    gates.push(await gate(resumeGate, false));
  }
  if (g6Shape) gates.push({ gate: "G6_PROMPT", approved: false, status: "failed" });
  const artifacts: { path: string; sha256: string; bytes: number }[] = [];
  const snapshot = async (step: string, value: unknown) => {
    await mkdir(join(gateDir, "native"), { recursive: true, mode: 0o700 });
    const file = join(gateDir, "native", step + "-1.json"), text = JSON.stringify(value);
    await writeFile(file, text, { mode: 0o600 });
    await writeFile(file + ".sha256", hash(text) + "\n", { mode: 0o600 });
    artifacts.push({ path: file, sha256: hash(text), bytes: Buffer.byteLength(text) });
  };
  if (resumeGate !== "G2_THEME") await snapshot("theme", { approved: true, theme: { theme: "灯塔", description: "海边灯塔", type: "story", duration_sec: 10 } });
  if (resumeGate === "G4_PRD" || resumeGate === "G6_PROMPT") {
    await snapshot("discovery", { sceneStructure: { opening: {}, scenes: [] }, audienceProfile: {} });
    await snapshot("requirements", { characters: [], _workloomRequirementContract: { hash: "b".repeat(64) } });
    await snapshot("G3", { approved: true });
  }
  if (resumeGate === "G6_PROMPT") {
    await snapshot("prd", { productPositioning: {} });
    await snapshot("G4", { approved: true, prd: { productPositioning: {} } });
  }
  artifacts.sort((a, b) => a.path < b.path ? -1 : 1);
  const output: Record<string, unknown> = { success: false, degraded: false,
    productionEvidence: { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker",
      pipelineKind: "narrative", ...scopeForGate, gates },
    vendorConfirmations: {}, narrativeArtifacts: artifacts };
  if (resumeGate === "G6_PROMPT") {
    output.failureMessage = "PHASE3_FUSION_UNVERIFIED: phase3 local";
    output.narrativeInterruption = { schemaVersion: "workloom.narrative-interruption/v1", gate: "G6_PROMPT",
      dispatchOutcome: "not-dispatched", errorName: "CinematicSkillError", errorCode: "PHASE3_FUSION_UNVERIFIED",
      errorMessage: "PHASE3_FUSION_UNVERIFIED: phase3 local", dispatchState: { pending: 0, unverified: 0, verified: 3,
        receiptsSha256: "c".repeat(64) } };
  }
  const outputSha = (await store.writeJsonAtomic(outputRef, output)).sha256;
  await store.updateLedger("preproduction", { attempt, status: "failed", finishedAt: projectCreatedAt });
  const candidate = { id: "SR-1", created_at: projectCreatedAt, input_ref: inputRef, output_ref: outputRef,
    output_sha256: outputSha, error_class: resumeGate === "G6_PROMPT" ? "LOCAL_PREPARATION_FAILED" : "GATE_REJECTED",
    error_msg: resumeGate === "G6_PROMPT" ? "PHASE3_FUSION_UNVERIFIED: phase3 local" : "G3 rejected" };
  const lease: ProjectLease = { projectId, release, withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient) };
  acquire.mockResolvedValue(lease);
  query.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM members")) return one({ role: "owner", permissions: {}, plan: "community" });
    if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return one({});
    if (sql.includes("SELECT r.id,r.input_ref")) return one({ ...candidate });
    if (sql.includes("SELECT p.kind")) return one({ kind: "narrative", created_at: projectCreatedAt });
    if (sql.includes("SELECT r.error_class")) return one({ error_class: candidate.error_class, error_msg: candidate.error_msg });
    if (sql.includes("UPDATE production_stage_runs")) return one({ finished_at: projectCreatedAt });
    throw new Error("unregistered SQL: " + sql.slice(0, 80));
  });
  const args = (sha = outputSha) => ({ projectId, expectedRunId: runId, expectedAttempt: attempt,
    operatorId: "test-owner", expectedOutputSha256: sha });
  return { store, gateDir, gates, output, outputSha, lease, args, inputRefAbs, outputRefAbs, gate, workDir, projectId };
}

describe("narrative early gate resume verifier", () => {
  it("accepts only a verified G2–G4 rejection and builds the same-attempt continuation without portrait manifests", async () => {
    const f = await fixture(); const saved = await prepareNarrativeEarlyResume(scope, f.args());
    expect(saved.lease).toBe(f.lease);
    expect(saved.resumeGate).toBe("G3_INSIGHT");
    expect(saved.failure.outputSha256).toBe(f.outputSha);
    expect(saved.passedGates.map(g => g.gate)).toEqual(["G2_THEME"]);
    expect(saved.note).toContain("场景重复");
    expect(saved.continuationDir).toBe(join(f.gateDir, "narrative-continuation", f.outputSha));
    expect(saved.request.intent).toBe("灯塔");
    await saved.lease.release();
  });

  it("accepts a verified G4 rejection with the required native snapshots", async () => {
    const f = await fixture("G4_PRD"); const saved = await prepareNarrativeEarlyResume(scope, f.args());
    expect(saved.resumeGate).toBe("G4_PRD");
    expect(saved.passedGates.map(g => g.gate)).toEqual(["G2_THEME", "G3_INSIGHT"]);
    await saved.lease.release();
  });

  it("accepts a verified G4-passed phase3 interruption without treating it as a rejected gate", async () => {
    const f = await fixture("G6_PROMPT"); const saved = await prepareNarrativeEarlyResume(scope, f.args());
    expect(saved.resumeGate).toBe("G6_PROMPT");
    expect(saved.passedGates.map(g => g.gate)).toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD"]);
    expect(saved.failure.decisionId).toBe("local-" + f.outputSha);
    expect(saved.note).toContain("PHASE3_FUSION_UNVERIFIED");
    expect(f.gates.every(g => g.approved === true)).toBe(true);
    await saved.lease.release();
  });

  it("rejects an invalid narrative interruption marker by falling back instead of resuming", async () => {
    const f = await fixture("G6_PROMPT");
    const bad = structuredClone(f.output);
    (bad.narrativeInterruption as Record<string, unknown>).dispatchState = { pending: 1, unverified: 0, verified: 3,
      receiptsSha256: "c".repeat(64) };
    const candidate = { id: "SR-1", created_at: projectCreatedAt, input_ref: inputRef, output_ref: outputRef,
      output_sha256: (await f.store.writeJsonAtomic(outputRef, bad)).sha256, error_class: "LOCAL_PREPARATION_FAILED",
      error_msg: "PHASE3_FUSION_UNVERIFIED: phase3 local" };
    query.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM members")) return one({ role: "owner", permissions: {}, plan: "community" });
      if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return one({});
      if (sql.includes("SELECT r.id,r.input_ref")) return one({ ...candidate });
      throw new Error("unregistered SQL");
    });
    await expect(prepareNarrativeEarlyResume(scope, f.args(candidate.output_sha256))).rejects.toBeInstanceOf(NarrativeEarlyResumeFallback);
  });

  it("binds the expected output digest and refuses a stale source before claiming", async () => {
    const f = await fixture();
    await expect(prepareNarrativeEarlyResume(scope, f.args("f".repeat(64)))).rejects.toThrow("NARRATIVE_RESUME_STALE");
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("retries locally before the rejected gate without unlocking an unexplained claim", async () => {
    const f = await fixture(), first = await prepareNarrativeEarlyResume(scope, f.args());
    const stageInput = (JSON.parse(await readFile(join(f.store.root, inputRef), "utf8")) as { input: unknown }).input;
    const message = "REQUIREMENT_DISCOVERY_UNVERIFIED: 本次需求洞察失败，不能用规则兜底冒充完整合同";
    await expect(first.runner.run("preproduction", stageInput as Record<string, unknown>, async () => ({
      output: { success: false, degraded: false, failureMessage: message,
        productionEvidence: { ...(f.output.productionEvidence as Record<string, unknown>), gates: first.passedGates },
        promptContinuation: { runId, stageRunId: first.stageRunId, attempt,
          sourceOutputSha256: first.failure.outputSha256, sourceDecisionId: first.failure.decisionId },
        failures: [{ stage: "HYPERREALITY_SYSTEM", message,
          stack: "RequirementContractError: " + message }] },
      outcome: { status: "failed", errorClass: "BUG", errorMsg: message },
    }))).rejects.toThrow("NARRATIVE_RESUME_GATES");
    expect(JSON.parse(await readFile(path.join(first.continuationDir, "exception.json"), "utf8")).message)
      .toBe("NARRATIVE_RESUME_GATES");
    const second = await prepareNarrativeEarlyResume(scope, f.args());
    expect(second.continuationDir).toBe(path.join(first.continuationDir, "retry-1"));
    const dir = second.continuationDir;
    const stageInput2 = (JSON.parse(await readFile(join(f.store.root, inputRef), "utf8")) as { input: unknown }).input;
    const result = await second.runner.run("preproduction", stageInput2 as Record<string, unknown>, async ctx => {
      const g3 = await f.gate("G3_INSIGHT", true, dir, { supersedesDecisionId: second.failure.decisionId });
      const g4 = await f.gate("G4_PRD", true, dir);
      const g6 = await f.gate("G6_PROMPT", true, dir, { promptQuality: { status: "passed", g6Eligible: true } });
      const g7 = await f.gate("G7_FINAL", true, dir, { renderEligibility: { eligible: true } });
      const g5 = { gate: "G5_PORTRAIT", approved: true, status: "passed", degraded: false, via: "deterministic" };
      const a = await ctx.writeArtifact("stages/preproduction/attempt-1.prompts.json", { shots: [] });
      const b = await ctx.writeArtifact("stages/preproduction/attempt-1.shotlist.json", { shots: [] });
      return { output: { success: true, degraded: false,
        productionEvidence: { ...(f.output.productionEvidence as Record<string, unknown>), gates: [second.passedGates[0]!, g3, g4, g6, g7, g5] },
        promptContinuation: { runId, stageRunId: second.stageRunId, attempt, sourceOutputSha256: second.failure.outputSha256,
          sourceDecisionId: second.failure.decisionId },
        promptsRef: "stages/preproduction/attempt-1.prompts.json", promptsSha256: a!.sha256,
        cliShotlistRef: "stages/preproduction/attempt-1.shotlist.json", cliShotlistSha256: b!.sha256 }, outcome: { status: "done" } };
    });
    expect(result).toMatchObject({ success: true });
    expect(((await f.store.readJson(outputRef)) as Record<string, unknown> | null)?.success).toBe(true);
  });

  it("keeps ALREADY_CLAIMED when the prior continuation has no verified terminal result", async () => {
    const f = await fixture(), saved = await prepareNarrativeEarlyResume(scope, f.args());
    const stageInput = (JSON.parse(await readFile(join(f.store.root, inputRef), "utf8")) as { input: unknown }).input;
    await expect(saved.runner.run("preproduction", stageInput as Record<string, unknown>, async () => {
      throw new Error("unexpected local crash");
    })).rejects.toThrow("unexpected local crash");
    await expect(prepareNarrativeEarlyResume(scope, f.args())).rejects.toThrow("NARRATIVE_RESUME_ALREADY_CLAIMED");
  });

  it("does not retry a pre-gate result whose dispatch receipt is unverified", async () => {
    const f = await fixture(), saved = await prepareNarrativeEarlyResume(scope, f.args());
    const stageInput = (JSON.parse(await readFile(join(f.store.root, inputRef), "utf8")) as { input: unknown }).input;
    await expect(saved.runner.run("preproduction", stageInput as Record<string, unknown>, async () => ({
      output: { success: false, degraded: false,
        productionEvidence: { ...(f.output.productionEvidence as Record<string, unknown>), gates: saved.passedGates },
        promptContinuation: { runId, stageRunId: saved.stageRunId, attempt,
          sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.failure.decisionId } },
      outcome: { status: "failed", errorClass: "RECEIPT_UNVERIFIED", errorMsg: "RECEIPT_UNVERIFIED: 模型回执未确认" },
    }))).rejects.toThrow("NARRATIVE_RESUME_");
    await expect(prepareNarrativeEarlyResume(scope, f.args())).rejects.toThrow("NARRATIVE_RESUME_ALREADY_CLAIMED");
  });

  it("commits a verified successful continuation with a re-reviewed gate while preserving the prior passed proof", async () => {
    const f = await fixture(), saved = await prepareNarrativeEarlyResume(scope, f.args());
    const dir = saved.continuationDir;
    const stageInput = (JSON.parse(await readFile(join(f.store.root, inputRef), "utf8")) as { input: unknown }).input;
    const result = await saved.runner.run("preproduction", stageInput as Record<string, unknown>, async ctx => {
      const g3 = await f.gate("G3_INSIGHT", true, dir, { supersedesDecisionId: saved.failure.decisionId });
      const g4 = await f.gate("G4_PRD", true, dir);
      const g6 = await f.gate("G6_PROMPT", true, dir, { promptQuality: { status: "passed", g6Eligible: true } });
      const g7 = await f.gate("G7_FINAL", true, dir, { renderEligibility: { eligible: true } });
      const g5 = { gate: "G5_PORTRAIT", approved: true, status: "passed", degraded: false, via: "deterministic" };
      const a = await ctx.writeArtifact("stages/preproduction/attempt-1.prompts.json", { shots: [] });
      const b = await ctx.writeArtifact("stages/preproduction/attempt-1.shotlist.json", { shots: [] });
      return { output: { success: true, degraded: false,
        productionEvidence: { ...(f.output.productionEvidence as Record<string, unknown>), gates: [saved.passedGates[0]!, g3, g4, g6, g7, g5] },
        promptContinuation: { runId, stageRunId: saved.stageRunId, attempt, sourceOutputSha256: saved.failure.outputSha256,
          sourceDecisionId: saved.failure.decisionId },
        promptsRef: "stages/preproduction/attempt-1.prompts.json", promptsSha256: a!.sha256,
        cliShotlistRef: "stages/preproduction/attempt-1.shotlist.json", cliShotlistSha256: b!.sha256 }, outcome: { status: "done" } };
    });
    expect(result).toMatchObject({ success: true, promptContinuation: { sourceDecisionId: saved.failure.decisionId } });
    expect(((await f.store.readJson(outputRef)) as Record<string, unknown> | null)?.success).toBe(true);
  });

  it("commits a post-G4 phase3 continuation and leaves the approved G2–G4 proofs unchanged", async () => {
    const f = await fixture("G6_PROMPT"), saved = await prepareNarrativeEarlyResume(scope, f.args());
    const dir = saved.continuationDir;
    const stageInput = (JSON.parse(await readFile(join(f.store.root, inputRef), "utf8")) as { input: unknown }).input;
    const result = await saved.runner.run("preproduction", stageInput as Record<string, unknown>, async ctx => {
      const g6 = await f.gate("G6_PROMPT", true, dir, { promptQuality: { status: "passed", g6Eligible: true } });
      const g7 = await f.gate("G7_FINAL", true, dir, { renderEligibility: { eligible: true } });
      const g5 = { gate: "G5_PORTRAIT", approved: true, status: "passed", degraded: false, via: "deterministic" };
      const a = await ctx.writeArtifact("stages/preproduction/attempt-1.prompts.json", { shots: [] });
      const b = await ctx.writeArtifact("stages/preproduction/attempt-1.shotlist.json", { shots: [] });
      return { output: { success: true, degraded: false,
        productionEvidence: { ...(f.output.productionEvidence as Record<string, unknown>), gates: [...saved.gates, g6, g7, g5] },
        promptContinuation: { runId, stageRunId: saved.stageRunId, attempt, sourceOutputSha256: saved.failure.outputSha256,
          sourceDecisionId: saved.failure.decisionId },
        promptsRef: "stages/preproduction/attempt-1.prompts.json", promptsSha256: a!.sha256,
        cliShotlistRef: "stages/preproduction/attempt-1.shotlist.json", cliShotlistSha256: b!.sha256 }, outcome: { status: "done" } };
    });
    expect(result).toMatchObject({ success: true, promptContinuation: { sourceDecisionId: saved.failure.decisionId } });
    expect((await f.store.readJson(outputRef) as Record<string, unknown>).success).toBe(true);
  });

  it("keeps realArchive portrait reuse evidence required on a resumed success", async () => {
    const f = await fixture(), saved = await prepareNarrativeEarlyResume(scope, f.args());
    const real = await realPortraitReuseFixture(join(root, "workspaces", scope.workspaceId), projectId, scope);
    const dir = saved.continuationDir;
    const stageInput = (JSON.parse(await readFile(join(f.store.root, inputRef), "utf8")) as { input: unknown }).input;
    const result = await saved.runner.run("preproduction", stageInput as Record<string, unknown>, async ctx => {
      const g3 = await f.gate("G3_INSIGHT", true, dir, { supersedesDecisionId: saved.failure.decisionId });
      const g4 = await f.gate("G4_PRD", true, dir);
      const g6 = await f.gate("G6_PROMPT", true, dir, { promptQuality: { status: "passed", g6Eligible: true } });
      const g7 = await f.gate("G7_FINAL", true, dir, { renderEligibility: { eligible: true } });
      const g5 = { gate: "G5_PORTRAIT", approved: true, status: "passed", degraded: false,
        via: "archive-reuse-acceptance", archiveReuse: real.proof, evidence: real.evidence };
      const a = await ctx.writeArtifact("stages/preproduction/attempt-1.prompts.json", { shots: [] });
      const b = await ctx.writeArtifact("stages/preproduction/attempt-1.shotlist.json", { shots: [] });
      return { output: { success: true, degraded: false,
        productionEvidence: { ...(f.output.productionEvidence as Record<string, unknown>), gates: [saved.passedGates[0]!, g3, g4, g6, g7, g5] },
        promptContinuation: { runId, stageRunId: saved.stageRunId, attempt, sourceOutputSha256: saved.failure.outputSha256,
          sourceDecisionId: saved.failure.decisionId },
        promptsRef: "stages/preproduction/attempt-1.prompts.json", promptsSha256: a!.sha256,
        cliShotlistRef: "stages/preproduction/attempt-1.shotlist.json", cliShotlistSha256: b!.sha256 }, outcome: { status: "done" } };
    });
    expect(result).toMatchObject({ success: true,
      productionEvidence: { gates: expect.arrayContaining([expect.objectContaining({ gate: "G5_PORTRAIT",
        archiveReuse: real.proof })]) } });
  });

  it("fails closed on a tampered gate artifact and on a G6-shaped output (the caller may use the G6 path)", async () => {
    const f = await fixture();
    await writeFile(join(f.gateDir, "G2_THEME.md"), "tampered");
    await expect(prepareNarrativeEarlyResume(scope, f.args())).rejects.toThrow(/NARRATIVE_RESUME_|G6_RESUME_|STAGE_CONTINUATION_/);
    const g6 = await fixture("G3_INSIGHT", true);
    await expect(prepareNarrativeEarlyResume(scope, g6.args())).rejects.toBeInstanceOf(NarrativeEarlyResumeFallback);
  });
});
