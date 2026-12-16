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
import { commitContinuedStage, readContinuationCandidate } from "./continue-stage-commit.js";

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
it.skipIf(!socket)("uses real PostgreSQL locks, tenant filters, latest-only CAS and submission fences", async () => {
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
    const proof = await commitContinuedStage(input);
    const row = await c.query("SELECT id,status,output_sha256 FROM pg_temp.production_stage_runs");
    expect(row.rows).toEqual([{ id: stageRunId, status: "done", output_sha256: proof.outputSha256 }]);
    await expect(commitContinuedStage(input)).rejects.toThrow("STALE_OR_BUSY");
    expect(await readFile(join(store.root, proof.backupRef), "utf8")).toBe(JSON.stringify(failed, null, 2));
  } finally { await c.end(); }
});
