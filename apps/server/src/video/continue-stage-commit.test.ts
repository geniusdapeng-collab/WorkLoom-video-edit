/**
 * Isolated tests for commitContinuedStage in this folder. The fixture must use
 * a disposable archive and a test-only lease, with no production connections.
 * Cover latest-failed-only CAS, approval/submission isolation, immutable backup,
 * successful completion with gateway events and rollback on gateway failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveStore } from "@hyperreality/video-studio";
import type { ProjectLease } from "./archive-host.js";
import { projectRunLockKey } from "./archive-host.js";
import { bindMarketingG4, commitContinuedStage, commitG6RejectedStage, commitNarrativeGateRejectedStage, readContinuationCandidate } from "./continue-stage-commit.js";

const append = vi.hoisted(() => vi.fn());
vi.mock("@workloom/base/workdata", () => ({ gatewayAppendOnClient: append }));

const scope = { tenantId: "tenant-test", workspaceId: "ws-test" };
const projectId = "VID-7777", attempt = 8, runId = "RUN-8", stageRunId = "SR-8";
const stem = "stages/preproduction/attempt-8";
const outputRef = stem + ".output.json";
const failed = { success: false, failureMessage: "G6 rejected" };
const finished = new Date("2026-12-01T00:00:00.000Z");
const query = vi.fn();
let root: string;
let store: ArchiveStore;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "continued-stage-")));
  vi.stubEnv("HR_WORK_DIR", root);
  store = new ArchiveStore(root, scope.workspaceId, projectId);
  await store.ensure({ kind: "narrative", title: "Test", createdAt: finished.toISOString() });
  await store.updateLedger("preproduction", { attempt, status: "failed", finishedAt: finished.toISOString() });
  await store.appendJsonl("events.jsonl", { kind: "stage.failed", attempt });
  append.mockReset().mockResolvedValue({ eventId: "EV-test" });
  query.mockReset().mockImplementation(async (sql: string) => {
    if (sql.includes("FROM members")) return { rowCount: 1, rows: [{ role: "owner", permissions: {}, plan: "community" }] };
    if (sql.includes("SELECT p.kind")) return { rowCount: 1, rows: [{ kind: "narrative", created_at: finished }] };
    if (sql.includes("SELECT r.error_class")) return { rowCount: 1, rows: [{ error_class: "GATE_REJECTED", finished_at: finished }] };
    if (sql.includes("UPDATE production_stage_runs")) return { rowCount: 1, rows: [{ finished_at: finished }] };
    if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return { rowCount: 1, rows: [{}] };
    throw new Error("Unexpected SQL");
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const lease: ProjectLease = {
    projectId,
    withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient),
    release: vi.fn(),
  };
  const expectedOutputSha256 = (await store.writeJsonAtomic(outputRef, failed)).sha256;
  const promptsRef = stem + ".prompts.json", cliShotlistRef = stem + ".shotlist.json";
  const promptsSha256 = (await store.writeJsonAtomic(promptsRef, { attempt })).sha256;
  const cliShotlistSha256 = (await store.writeJsonAtomic(cliShotlistRef, { draft: true })).sha256;
  return { lease, scope, projectId, stageRunId, runId, attempt, expectedOutputSha256, operatorId: "test-worker",
    output: { success: true, degraded: false, promptsRef, promptsSha256, cliShotlistRef, cliShotlistSha256,
      productionEvidence: { ...scope, projectId, runId, attempt, pipelineKind: "narrative",
        issuer: "workloom.studio-worker", schemaVersion: "workloom.preproduction-authority/v1",
        gates: ["G6_PROMPT", "G7_FINAL"].map(gate =>
          ({ gate, status: "passed", approved: true, degraded: false, evidence: [{ scope: "complete-text" }] })) } } };
}

async function rejectionFixture(lease: ProjectLease) {
  const evidence = { ...scope, projectId, runId, attempt, pipelineKind: "narrative",
    issuer: "workloom.studio-worker", schemaVersion: "workloom.preproduction-authority/v1" };
  const accepted = ["G2_THEME", "G3_INSIGHT", "G4_PRD"].map(gate => ({
    gate, status: "passed", approved: true, degraded: false, via: "llm",
  }));
  const rejected = { gate: "G6_PROMPT", status: "blocked", approved: false, degraded: false, via: "llm",
    decisionId: "PQ-1", evidence: [{ scope: "complete-text" }],
    promptQuality: { mode: "enforce", status: "stalled", decisionId: "PQ-1", g6Eligible: false } };
  const source = { success: false, productionEvidence: { ...evidence, gates: [...accepted, rejected] } };
  const inputSha256 = (await store.writeJsonAtomic(stem + ".input.json", { attempt, stageId: "preproduction" })).sha256;
  const expectedOutputSha256 = (await store.writeJsonAtomic(outputRef, source)).sha256;
  const next = { ...rejected, supersedesDecisionId: "PQ-1", decisionId: "PQ-2",
    promptQuality: { ...rejected.promptQuality, decisionId: "PQ-2" } };
  const output = { success: false, productionEvidence: { ...evidence, gates: [...accepted, next] },
    promptContinuation: { runId, stageRunId, attempt, sourceOutputSha256: expectedOutputSha256, sourceDecisionId: "PQ-1" } };
  return { next, source, request: { lease, scope, projectId, stageRunId, runId, attempt, expectedOutputSha256,
    operatorId: "test-worker", output }, transition: { inputSha256, sourceDecisionId: "PQ-1",
    failure: { errorClass: "GATE_REJECTED", errorMsg: "G6 needs revision" } } };
}

describe("same-attempt narrative G6 rejection", () => {
  it.each(["accepted", "source", "previous decision", "unverified", "input", "other gate", "earlier approval",
    "bad status", "changed quality", "changed scope", "prompt", "unresolved call", "no evidence", "blank error"])(
    "does not turn %s into a retryable rejection", async mode => {
      const { request, transition, next } = await rejectionFixture((await fixture()).lease);
      const original = await store.readBytes(outputRef);
      if (mode === "accepted") request.output.success = true;
      if (mode === "source") request.output.promptContinuation.sourceOutputSha256 = "0".repeat(64);
      if (mode === "previous decision") next.supersedesDecisionId = "wrong";
      if (mode === "unverified") transition.failure.errorClass = "RECEIPT_UNVERIFIED";
      if (mode === "input") transition.inputSha256 = "0".repeat(64);
      if (mode === "other gate") next.gate = "G7_FINAL";
      if (mode === "earlier approval") request.output.productionEvidence.gates[0]!.via = "injected";
      if (mode === "bad status") next.promptQuality.status = "unverified";
      if (mode === "changed quality") next.promptQuality.decisionId = "wrong";
      if (mode === "changed scope") request.output.productionEvidence.pipelineKind = "marketing";
      if (mode === "prompt") Object.assign(request.output, { promptsRef: "partial.json" });
      if (mode === "unresolved call") Object.assign(request.output, { modelCallOutcomes: [{ dispatchOutcome: "unknown" }] });
      if (mode === "no evidence") next.evidence = [];
      if (mode === "blank error") transition.failure.errorMsg = "  ";
      await expect(commitG6RejectedStage(request, transition)).rejects.toThrow("STAGE_CONTINUATION_");
      expect(await store.readBytes(outputRef)).toEqual(original);
      expect(append).not.toHaveBeenCalled();
    });

  it("records a rejection without superseding its stage or authorizing a success", async () => {
    const { request, transition } = await rejectionFixture((await fixture()).lease);
    const original = await store.readBytes(outputRef);
    await expect(commitContinuedStage(request)).rejects.toThrow("OUTPUT_UNVERIFIED");
    const receipt = await commitG6RejectedStage(request, transition);
    expect(await store.readBytes(receipt.backupRef)).toEqual(original);
    expect(await store.readJson(outputRef)).toEqual(request.output);
    expect((await store.readManifest())?.ledger.preproduction).toMatchObject({ attempt, status: "failed" });
    expect(append.mock.calls.map(c => c[2].decision.action)).toEqual([
      "video.preproduction.failure_preserved", "video.preproduction.continuation_failed",
    ]);
    await expect(commitG6RejectedStage(request, transition)).rejects.toThrow("FAILURE_MISMATCH");
  });
});


async function earlyRejectionFixture(lease: ProjectLease) {
  const evidence = { ...scope, projectId, runId, attempt, pipelineKind: "narrative",
    issuer: "workloom.studio-worker", schemaVersion: "workloom.preproduction-authority/v1" };
  const base = { degraded: false, via: "llm" };
  const old = [{ ...base, gate: "G2_THEME", status: "passed", approved: true },
    { ...base, gate: "G3_INSIGHT", status: "failed", approved: false, decisionId: "INS-1", evidence: [{ scope: "complete-text" }] }];
  const source = { success: false, productionEvidence: { ...evidence, gates: old } };
  const inputSha256 = (await store.writeJsonAtomic(stem + ".input.json", { attempt, stageId: "preproduction" })).sha256;
  const expectedOutputSha256 = (await store.writeJsonAtomic(outputRef, source)).sha256;
  const next = [{ ...old[0] }, { ...base, gate: "G3_INSIGHT", status: "passed", approved: true, supersedesDecisionId: "INS-1" },
    { ...base, gate: "G4_PRD", status: "failed", approved: false, evidence: [{ scope: "complete-text" }] }];
  const output = { success: false, productionEvidence: { ...evidence, gates: next },
    promptContinuation: { runId, stageRunId, attempt, sourceOutputSha256: expectedOutputSha256, sourceDecisionId: "INS-1" } };
  return { next, source, request: { lease, scope, projectId, stageRunId, runId, attempt, expectedOutputSha256,
    operatorId: "test-worker", output }, transition: { inputSha256, sourceDecisionId: "INS-1",
    failure: { errorClass: "GATE_REJECTED", errorMsg: "G4 needs revision" } } };
}

describe("same-attempt narrative G2–G4 continuation", () => {
  it("records a later rejection after a re-reviewed gate, preserving the passed predecessor and supersede link", async () => {
    const lease: ProjectLease = { projectId, withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient), release: vi.fn() };
    const { request, transition, next } = await earlyRejectionFixture(lease);
    void next;
    const original = await store.readBytes(outputRef);
    await expect(commitNarrativeGateRejectedStage({ ...request, output: { ...request.output, productionEvidence: {
      ...request.output.productionEvidence, gates: next.map((gate, i) => i === 1 ? { ...gate, supersedesDecisionId: "WRONG" } : gate) } } },
      transition)).rejects.toThrow("STAGE_CONTINUATION_");
    const receipt = await commitNarrativeGateRejectedStage(request, transition);
    expect(await store.readJson(outputRef)).toEqual(request.output);
    expect(await store.readBytes(receipt.backupRef)).toEqual(original);
  });
});


async function interruptionFixture(lease: ProjectLease) {
  const evidence = { ...scope, projectId, runId, attempt, pipelineKind: "narrative",
    issuer: "workloom.studio-worker", schemaVersion: "workloom.preproduction-authority/v1" };
  const gates = ["G2_THEME", "G3_INSIGHT", "G4_PRD"].map(gate => (
    { gate, approved: true, status: "passed", degraded: false, via: "llm" }));
  const interruption = { schemaVersion: "workloom.narrative-interruption/v1", gate: "G6_PROMPT",
    dispatchOutcome: "not-dispatched", errorName: "CinematicSkillError", errorCode: "PHASE3_FUSION_UNVERIFIED",
    errorMessage: "PHASE3_FUSION_UNVERIFIED: phase3 local", dispatchState: { pending: 0, unverified: 0, verified: 3,
      receiptsSha256: "c".repeat(64) } };
  const source = { success: false, productionEvidence: { ...evidence, gates }, narrativeInterruption: interruption };
  const inputSha256 = (await store.writeJsonAtomic(stem + ".input.json", { attempt, stageId: "preproduction" })).sha256;
  const expectedOutputSha256 = (await store.writeJsonAtomic(outputRef, source)).sha256;
  const output = { success: false, failureMessage: "PHASE3_FUSION_UNVERIFIED: phase3 local",
    productionEvidence: { ...evidence, gates: structuredClone(gates) }, narrativeInterruption: structuredClone(interruption),
    promptContinuation: { runId, stageRunId, attempt, sourceOutputSha256: expectedOutputSha256,
      sourceDecisionId: "local-" + expectedOutputSha256 } };
  return { source, request: { lease, scope, projectId, stageRunId, runId, attempt, expectedOutputSha256,
    operatorId: "test-worker", output }, transition: { inputSha256, sourceDecisionId: "local-" + expectedOutputSha256,
    failure: { errorClass: "LOCAL_PREPARATION_FAILED", errorMsg: output.failureMessage } } };
}

describe("same-attempt narrative phase3 interruption", () => {
  it("accepts an interruption after a resumed gate rejection with the superseding G4 approval", async () => {
    const lease: ProjectLease = { projectId, withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient), release: vi.fn() };
    const f = await earlyRejectionFixture(lease);
    const gates = (f.request.output.productionEvidence.gates as Array<Record<string, unknown>>).map(gate =>
      gate.gate === "G4_PRD" ? { ...gate, approved: true, status: "passed" } : gate);
    const output = { ...f.request.output, failureMessage: "PHASE3_FUSION_UNVERIFIED: after resume", productionEvidence: {
      ...f.request.output.productionEvidence, gates }, narrativeInterruption: {
      schemaVersion: "workloom.narrative-interruption/v1", gate: "G6_PROMPT", dispatchOutcome: "not-dispatched",
      errorName: "CinematicSkillError", errorCode: "PHASE3_FUSION_UNVERIFIED",
      errorMessage: "PHASE3_FUSION_UNVERIFIED: after resume", dispatchState: { pending: 0, unverified: 0, verified: 3,
        receiptsSha256: "c".repeat(64) } } };
    const transition = { ...f.transition, failure: { errorClass: "LOCAL_PREPARATION_FAILED",
      errorMsg: "PHASE3_FUSION_UNVERIFIED: after resume" } };
    const receipt = await commitNarrativeGateRejectedStage({ ...f.request, output }, transition);
    expect(await store.readJson(outputRef)).toEqual(output);
    expect(receipt.backupRef).toMatch(/\.failed-/u);
  });

  it("records a repeated local interruption without altering the passed G2–G4 proofs", async () => {
    const lease: ProjectLease = { projectId, withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient), release: vi.fn() };
    const { request, transition } = await interruptionFixture(lease);
    const original = await store.readBytes(outputRef);
    await expect(commitContinuedStage(request)).rejects.toThrow("OUTPUT_UNVERIFIED");
    const receipt = await commitNarrativeGateRejectedStage(request, transition);
    expect(await store.readJson(outputRef)).toEqual(request.output);
    expect(await store.readBytes(receipt.backupRef)).toEqual(original);
  });
});

describe("worker-only same attempt continuation", () => {
  it("preserves failure bytes and audit history and updates the original receipt exactly once", async () => {
    const input = await fixture(), original = await store.readBytes(outputRef);
    const receipt = await commitContinuedStage(input);
    expect(await store.readBytes(receipt.backupRef)).toEqual(original);
    expect((await stat(join(store.root, receipt.backupRef))).mode & 0o777).toBe(0o400);
    expect(await store.readJson(outputRef)).toEqual(input.output);
    expect((await store.readManifest())?.ledger.preproduction).toMatchObject({ attempt, status: "done" });
    expect((await store.readEvents()).map(e => e.kind)).toEqual(["stage.failed", "stage.done"]);
    expect(append.mock.calls.map(c => c[2].decision.action)).toEqual([
      "video.preproduction.failure_preserved", "video.preproduction.continuation_completed",
    ]);
    expect(query.mock.calls.find(([sql]) => sql.includes("UPDATE production_stage_runs"))?.[1]).toEqual([
      scope.tenantId, scope.workspaceId, projectId, stageRunId, attempt, runId, outputRef, input.expectedOutputSha256, receipt.outputSha256,
    ]);
    await expect(commitContinuedStage(input)).rejects.toThrow("FAILURE_MISMATCH");
    expect(input.lease.release).not.toHaveBeenCalled();
  });
  it.each(["lease", "operator", "project", "stale", "CAS", "event", "gate", "wrong scope", "changed prompts", "changed original", "backup conflict"])(
    "denies or compensates %s without changing the failed attempt", async mode => {
      const input = await fixture();
      const run = query.getMockImplementation()!;
      const stop = { lease: "pg_locks", operator: "FROM members", project: "SELECT p.kind", stale: "SELECT r.error_class", CAS: "UPDATE production_stage_runs" }[mode];
      if (stop) query.mockImplementation((sql: string) => sql.includes(stop) ? { rowCount: 0, rows: [] } : run(sql));
      if (mode === "event") append.mockResolvedValueOnce({ eventId: "EV-prev" }).mockRejectedValueOnce(new Error("event-fault"));
      if (mode === "gate") input.output.productionEvidence.gates[1]!.approved = false;
      if (mode === "wrong scope") input.output.productionEvidence.workspaceId = "other";
      if (mode === "changed prompts") await store.writeJsonAtomic(input.output.promptsRef, { attempt: 1 });
      if (mode === "changed original") input.expectedOutputSha256 = "f".repeat(64);
      if (mode === "backup conflict") await writeFile(join(store.root, stem + ".failed-" + input.expectedOutputSha256 + ".output.json"), "other");
      await expect(commitContinuedStage(input)).rejects.toThrow(mode === "event" ? "event-fault" : "STAGE_CONTINUATION_");
      expect(await store.readJson(outputRef)).toEqual(failed);
      expect((await store.readManifest())?.ledger.preproduction?.status).toBe("failed");
      expect(await store.readEvents()).toHaveLength(1);
    });
  it("rejects unsafe identities before SQL", async () => {
    await expect(commitContinuedStage({ ...await fixture(), runId: "../other" })).rejects.toThrow("INVALID_INPUT");
    expect(query).not.toHaveBeenCalled();
  });
});

// Only a disposable Unix socket under the dedicated test prefix is allowed.
// Every table is connection-local; this test never uses application configuration.
const socket = process.env.EDIT_CONTINUE_TEST_SOCKET;
it.skipIf(!socket).each(["success", "G6 rejection", "marketing G4"])("real PostgreSQL locks, scope, CAS and submission fences for %s", async mode => {
  if (!socket || !/^\/tmp\/edit-continue\.[a-zA-Z0-9]+$/u.test(socket)) throw new Error("TEST_SOCKET_REQUIRED");
  const { Client } = await import("pg");
  const c = new Client({ host: socket, user: "fixture", port: 52341, database: "postgres" });
  await c.connect();
  try {
    await c.query(`SET search_path=pg_temp,pg_catalog;
      CREATE TEMP TABLE video_projects(id text,workspace_id text,kind text,created_at timestamptz,status text);
      CREATE TEMP TABLE workspaces(id text,tenant_id text);
      CREATE TEMP TABLE tenants(id text,plan text,status text);
      CREATE TEMP TABLE members(workspace_id text,member_no text,role text,status text,permissions jsonb);
      CREATE TEMP TABLE production_stage_runs(id text,workspace_id text,project_id text,run_id text,stage_id text,
        attempt int,status text,pipeline_run_id text,output_ref text,output_sha256 text,error_class text,error_msg text,
        finished_at timestamptz,duration_ms int,cost jsonb,input_ref text);
      CREATE TEMP TABLE production_qualifications(workspace_id text,project_id text);
      CREATE TEMP TABLE generation_submissions(workspace_id text,project_id text);
      CREATE TEMP TABLE render_jobs(workspace_id text,project_id text);
      CREATE TEMP TABLE approvals(event_id text,workspace_id text,tenant_id text,status text);
      CREATE TEMP TABLE biz_events(event_id text,workspace_id text,tenant_id text,payload jsonb);
    `);
    const input = await fixture();
    input.lease.withScopedTransaction = async fn => {
      await c.query("BEGIN");
      try {
        await c.query("SELECT set_config('app.workspace_id',$1,true),set_config('app.tenant_id',$2,true)", [scope.workspaceId,scope.tenantId]);
        const value = await fn(c as unknown as import("pg").PoolClient);
        await c.query("COMMIT");
        return value;
      } catch (error) { await c.query("ROLLBACK"); throw error; }
    };
    await c.query("INSERT INTO workspaces VALUES($1,$2)", [scope.workspaceId,scope.tenantId]);
    await c.query("INSERT INTO tenants VALUES($1,'community','active')", [scope.tenantId]);
    await c.query("INSERT INTO members VALUES($1,$2,'owner','active','{}')", [scope.workspaceId,input.operatorId]);
    await c.query("INSERT INTO video_projects VALUES($1,$2,'narrative',$3,'preproduction')", [projectId,scope.workspaceId,finished]);
    await c.query(`INSERT INTO production_stage_runs VALUES($1,$2,$3,$4,'preproduction',8,'failed',NULL,$5,$6,
        'GATE_REJECTED','rejected',now(),100,'{}',$7)`, [stageRunId,scope.workspaceId,projectId,runId,outputRef,input.expectedOutputSha256,stem+".input.json"]);
    await expect(commitContinuedStage(input)).rejects.toThrow("LEASE_REQUIRED");
    await c.query("SELECT pg_advisory_lock(hashtext($1))", [projectRunLockKey(scope,projectId)]);
    if (mode === "marketing G4") {
      let counter = 100;
      append.mockImplementation(async (client, _context, event) => {
        expect(client).toBe(c);
        const eventId = "E-" + ++counter;
        await c.query("INSERT INTO biz_events VALUES($1,$2,$3,$4)", [eventId,scope.workspaceId,scope.tenantId,event]);
        return { eventId };
      });
      const initial = { inputSha256: "a".repeat(64), sourceOutputSha256: null, claimSha256: null,
        approvalSha256: "b".repeat(64), reportSha256: "c".repeat(64), nativeSha256: "d".repeat(64) };
      const record = { record: true } as const, verify = { record: false, stageRunId } as const;
      await c.query("UPDATE video_projects SET kind='marketing'");
      await expect(bindMarketingG4(input, initial, record)).rejects.toThrow("G4_STALE");
      await c.query("UPDATE production_stage_runs SET status='running',output_ref=NULL,output_sha256=NULL,finished_at=NULL");
      expect(await bindMarketingG4(input, initial, record)).toBe(stageRunId);
      await expect(bindMarketingG4(input, initial, record)).rejects.toThrow("G4_ALREADY_RECORDED");
      expect(await bindMarketingG4(input, initial, verify)).toBe(stageRunId);
      await expect(bindMarketingG4(input, { ...initial, approvalSha256: "f".repeat(64) }, verify)).rejects.toThrow("G4_UNVERIFIED");
      const continuation = { ...initial, sourceOutputSha256: input.expectedOutputSha256, claimSha256: "e".repeat(64) };
      const resumed = { ...record, continuation: { stageRunId, operatorId: input.operatorId } };
      await expect(bindMarketingG4(input, continuation, resumed)).rejects.toThrow("G4_STALE");
      await c.query("UPDATE production_stage_runs SET status='failed',output_ref=$1,output_sha256=$2,finished_at=now()",
        [outputRef,input.expectedOutputSha256]);
      await expect(bindMarketingG4(input, continuation, { ...record, continuation: { stageRunId, operatorId: "other" } }))
        .rejects.toThrow("FORBIDDEN");
      expect(await bindMarketingG4(input, continuation, resumed)).toBe(stageRunId);
      expect(await bindMarketingG4(input, continuation, verify)).toBe(stageRunId);
      await c.query("INSERT INTO biz_events SELECT * FROM biz_events WHERE event_id='E-102'");
      await expect(bindMarketingG4(input, continuation, verify)).rejects.toThrow("G4_UNVERIFIED");
      expect(append).toHaveBeenCalledTimes(2);
      return;
    }
    expect((await readContinuationCandidate(input)).id).toBe(stageRunId);
    await expect(readContinuationCandidate({ ...input, runId: "wrong" })).rejects.toThrow("STALE_OR_BUSY");
    await expect(readContinuationCandidate({ ...input, operatorId: "other" })).rejects.toThrow("FORBIDDEN");
    await c.query(`UPDATE members SET permissions='{"deny":["workspace.write"]}'`);
    await expect(readContinuationCandidate(input)).rejects.toThrow("FORBIDDEN");
    await c.query("UPDATE members SET permissions='{}'");
    await c.query("INSERT INTO approvals VALUES('EV-pending',$1,$2,'pending')", [scope.workspaceId,scope.tenantId]);
    await c.query("INSERT INTO biz_events VALUES('EV-pending',$1,$2,$3)", [scope.workspaceId,scope.tenantId,
      { object: { id: projectId + ":g6_prompt" } }]);
    await expect(readContinuationCandidate(input)).rejects.toThrow("STALE_OR_BUSY");
    await c.query("UPDATE approvals SET status='resolved'");
    await expect(commitContinuedStage({ ...input, stageRunId: "SR-stale" })).rejects.toThrow("STALE_OR_BUSY");
    for (const table of ["generation_submissions", "production_qualifications", "render_jobs"]) {
      await c.query("INSERT INTO pg_temp." + table + " VALUES($1,$2)", [scope.workspaceId,projectId]);
      await expect(readContinuationCandidate(input)).rejects.toThrow("STALE_OR_BUSY");
      await expect(commitContinuedStage(input)).rejects.toThrow("STALE_OR_BUSY");
      await c.query("TRUNCATE pg_temp." + table);
    }
    await c.query("INSERT INTO production_stage_runs SELECT 'SR-next',workspace_id,project_id,run_id,stage_id,9,'done' FROM production_stage_runs");
    await expect(readContinuationCandidate(input)).rejects.toThrow("STALE_OR_BUSY");
    await expect(commitContinuedStage(input)).rejects.toThrow("STALE_OR_BUSY");
    await c.query("DELETE FROM pg_temp.production_stage_runs WHERE attempt=9");
    if (mode === "G6 rejection") {
      const { request, transition } = await rejectionFixture(input.lease);
      await c.query("UPDATE pg_temp.production_stage_runs SET output_sha256=$1", [request.expectedOutputSha256]);
      const receipt = await commitG6RejectedStage(request, transition);
      const row = await c.query("SELECT id,status,output_sha256,attempt,cost,error_class,error_msg FROM pg_temp.production_stage_runs");
      expect(row.rows).toEqual([{ id: stageRunId, status: "failed", output_sha256: receipt.outputSha256, attempt, cost: {},
        error_class: transition.failure.errorClass, error_msg: transition.failure.errorMsg }]);
      await expect(commitG6RejectedStage(request, transition)).rejects.toThrow("STALE_OR_BUSY");
      expect((await readContinuationCandidate(request)).output_sha256).toBe(receipt.outputSha256);
      return;
    }
    const proof = await commitContinuedStage(input);
    const row = await c.query("SELECT id,status,output_sha256 FROM pg_temp.production_stage_runs");
    expect(row.rows).toEqual([{ id: stageRunId, status: "done", output_sha256: proof.outputSha256 }]);
    await expect(commitContinuedStage(input)).rejects.toThrow("STALE_OR_BUSY");
    expect(await readFile(join(store.root, proof.backupRef), "utf8")).toBe(JSON.stringify(failed, null, 2));
  } finally { await c.end(); }
});
