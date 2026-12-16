import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArchiveStore, type StageContext } from "@hyperreality/video-studio";
import type { ProjectLease } from "./archive-host.js";
import { rejectedG6Fixture } from "./g6-resume.test-support.js";
import { prepareG6Resume } from "./g6-resume-runner.js";

const { acquire, append } = vi.hoisted(() => ({ acquire: vi.fn(), append: vi.fn() }));
vi.mock("./archive-host.js", async importOriginal => ({
  ...await importOriginal<typeof import("./archive-host.js")>(), acquireProjectLease: acquire,
}));
vi.mock("@workloom/base/workdata", () => ({ gatewayAppendOnClient: append }));

let root: string;
const release = vi.fn(), query = vi.fn();
const scope = { workspaceId: "test-workspace", tenantId: "test-tenant" };
const input = { projectId: "P1", expectedRunId: "RUN-1", expectedAttempt: 3, operatorId: "test-owner" };
const stem = "stages/preproduction/attempt-3", outputRef = stem + ".output.json", inputRef = stem + ".input.json";
const open = () => prepareG6Resume(scope, input);
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "g6-resume-")));
  vi.stubEnv("HR_WORK_DIR", root);
  vi.stubEnv("ARCHIVE_ENABLED", "1");
  acquire.mockReset();
  release.mockReset();
  append.mockReset().mockResolvedValue({ eventId: "test-event" });
  query.mockReset();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const f = await rejectedG6Fixture(root);
  const store = new ArchiveStore(root, scope.workspaceId, input.projectId);
  const stageInput = JSON.parse(await readFile(f.stage.path, "utf8")).input;
  const lease: ProjectLease = { projectId: input.projectId, release,
    withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient) };
  acquire.mockResolvedValue(lease);
  await store.ensure({ title: "Test", kind: "narrative", createdAt: f.projectCreatedAt });
  await store.updateLedger("preproduction", { attempt: 3, status: "failed", finishedAt: f.projectCreatedAt });
  const candidate = { id: "SR-1", created_at: f.projectCreatedAt, input_ref: inputRef, output_ref: outputRef,
    output_sha256: (await store.writeJsonAtomic(outputRef, f.output)).sha256, error_class: "GATE_REJECTED", error_msg: "G6" };
  const original = await store.readBytes(outputRef);
  const dir = join(dirname(f.g6.promptCheckpoint.path), "g6-continuation");
  const local = async (name: string) => JSON.parse(await readFile(join(dir, name), "utf8"));
  const one = (value: object) => ({ rowCount: 1, rows: [value] });
  query.mockImplementation(async (sql: string) => {
    if (sql.includes("FROM members")) return one({ role: "owner", permissions: {}, plan: "community" });
    if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return one({});
    if (sql.includes("SELECT r.id,r.input_ref")) return one(candidate);
    if (sql.includes("SELECT p.kind")) return one({ kind: "narrative", created_at: f.projectCreatedAt });
    if (sql.includes("SELECT r.error_class")) return one({ error_class: "GATE_REJECTED" });
    if (sql.includes("UPDATE production_stage_runs")) return one({ finished_at: f.projectCreatedAt });
    throw new Error("unregistered SQL");
  });
  const passed = async (ctx: StageContext) => {
    const promptsRef = stem + ".prompts.json", cliShotlistRef = stem + ".shotlist.json";
    const a = await ctx.writeArtifact(promptsRef, { shots: f.drafts });
    const b = await ctx.writeArtifact(cliShotlistRef, { draft: true, shots: f.drafts });
    const g6 = { ...f.gate("G6_PROMPT", true, dir), supersedesDecisionId: f.g6.decisionId, promptQuality: { g6Eligible: true } };
    const g7 = { ...f.gate("G7_FINAL", true, dir), renderEligibility: { eligible: true } };
    const g5 = { gate: "G5_PORTRAIT", status: "passed", approved: true, via: "archive-reuse-acceptance",
      degraded: false, archiveReuse: f.portraitProof, evidence: f.portraitEvidence };
    return { output: { success: true, promptsRef, promptsSha256: a!.sha256, cliShotlistRef, cliShotlistSha256: b!.sha256,
      productionEvidence: { ...f.output.productionEvidence, gates: [...f.previous, g6, g7, g5] },
      promptContinuation: { runId: input.expectedRunId, stageRunId: candidate.id, attempt: ctx.attempt,
        sourceOutputSha256: candidate.output_sha256, sourceDecisionId: f.g6.decisionId } } };
  };
  return { ...f, store, dir, local, lease, candidate, original, stageInput, passed };
}

describe("bound G6 stage runner", { timeout: 30_000 }, () => {
  it("rejects unsigned identifiers and an occupied lease before reading anything", async () => {
    for (const patch of [{ expectedRunId: "" }, { expectedAttempt: 0 }, { expectedAttempt: 3.5 }, { projectId: "../" },
      { expectedAttempt: Number.MAX_SAFE_INTEGER + 1 }, { operatorId: "GUEST" }]) {
      await expect(prepareG6Resume(scope, { ...input, ...patch })).rejects.toThrow("G6_RESUME_INPUT");
    }
    expect(acquire).not.toHaveBeenCalled();
    acquire.mockResolvedValue(null);
    await expect(open()).rejects.toThrow("BUSY");
    expect(query).not.toHaveBeenCalled();
  });
  it("recovers original cards and predecessor evidence, owns one execution and backs up prior bytes before CAS", async () => {
    const f = await fixture(), saved = await open();
    const { runner } = saved;
    expect(saved.lease).toBe(f.lease);
    expect(saved.request).toEqual(f.stageInput.resumeSnapshot.request);
    expect(saved.failure).toMatchObject({ decisionId: f.g6.decisionId, outputSha256: f.candidate.output_sha256 });
    expect(saved.shots.map(s => s.shotId)).toEqual(["S1", "S2", "S3"]);
    expect(saved.cards.compileOptions.map(o => o.assets!.length)).toEqual([0, 10, 10]);
    expect(saved.gates).toEqual(f.output.productionEvidence.gates);
    expect(runner.currentContext()).toBeNull();
    let stale: StageContext | undefined;
    const run = runner.run("preproduction", f.stageInput, async ctx => {
      stale = ctx;
      expect(ctx).toBe(runner.currentContext());
      await ctx.log("info", "test");
      await ctx.heartbeat({ attempt: 500 });
      return f.passed(ctx);
    });
    await expect(runner.run("preproduction", f.stageInput, f.passed)).rejects.toThrow("ALREADY_CLAIMED");
    await expect(run).resolves.toMatchObject({ success: true });
    expect((await f.store.readEvents())[0]).toMatchObject({ kind: "stage.heartbeat", attempt: 3 });
    expect(runner.currentContext()).toBeNull();
    await expect(stale!.writeArtifact(stem + ".shotlist.json", {})).rejects.toThrow();
    expect(await f.store.readBytes(stem + ".failed-" + f.candidate.output_sha256 + ".output.json")).toEqual(f.original);
    expect(await f.store.readJson(outputRef)).toMatchObject({ success: true });
    expect(await f.local("claim.json")).toMatchObject({ stageRunId: "SR-1", runId: "RUN-1", attempt: 3 });
    expect(append).toHaveBeenCalledTimes(2);
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    await saved.lease.release();
  });
  it.each(["source", "project", "manifest", "pending", "G2", "receipt", "consent", "crash", "old partial"])(
    "prevents execution and releases on %s drift", async mode => {
      const f = await fixture();
      if (mode === "source") f.candidate.output_sha256 = "a".repeat(64);
      if (mode === "project") f.candidate.created_at = "2026-04-01T00:00:00Z";
      if (mode === "manifest") await f.store.updateLedger("preproduction", { attempt: 4, status: "failed", finishedAt: null });
      if (mode === "pending") await f.store.writeJsonAtomic(stem + ".meta.json", { errorClass: "RECEIPT_UNVERIFIED" });
      if (mode === "G2") await writeFile(f.previous[0]!.evidence[0]!.path, "changed");
      if (mode === "receipt") {
        f.previous[0]!.dispatchEvidence.receiptUnverified = true;
        f.candidate.output_sha256 = (await f.store.writeJsonAtomic(outputRef, f.output)).sha256;
      }
      if (mode === "consent") vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", "0".repeat(64));
      if (mode === "crash") await mkdir(f.dir);
      if (mode === "old partial") await f.store.writeJsonAtomic(stem + ".prompts.json", { partial: true });
      await expect(open()).rejects.toThrow();
      expect(release).toHaveBeenCalledTimes(1);
      expect(append).not.toHaveBeenCalled();
    });
  it.each(["lease", "input", "drift", "wrong stage"])("checks %s again before entering the callback", async mode => {
    const f = await fixture(), saved = await open();
    if (mode === "lease") query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
    if (mode === "drift") await writeFile(f.g6.promptCheckpoint.path, "{}");
    if (mode === "input") f.stageInput.resumeSnapshot.request.intent = "changed";
    const fn = vi.fn(f.passed);
    await expect(saved.runner.run(mode === "wrong stage" ? "render" : "preproduction", f.stageInput, fn)).rejects.toThrow();
    expect(fn).not.toHaveBeenCalled();
    expect(await f.store.readBytes(outputRef)).toEqual(f.original);
    await saved.lease.release();
  });
  it("archives every failed review byte without a new stage or another try after restart", async () => {
    const f = await fixture(), saved = await open();
    const output = { success: false, feedback: "改".repeat(24000), evidence: f.output.productionEvidence };
    await expect(saved.runner.run("preproduction", f.stageInput, async ctx => {
      await ctx.writeArtifact(stem + ".prompts.json", output);
      return { output, outcome: { status: "failed", errorClass: "GATE_REJECTED", errorMsg: "review rejected" } };
    })).resolves.toEqual(output);
    expect((await f.local("failure.json")).output).toEqual(output);
    expect(await f.local("attempt-3.prompts.json")).toEqual(output);
    expect(await f.store.readBytes(stem + ".prompts.json")).toBeNull();
    expect(await f.store.readBytes(outputRef)).toEqual(f.original);
    expect(append).not.toHaveBeenCalled();
    await saved.lease.release();
    await expect(open()).rejects.toThrow("ALREADY_CLAIMED");
  });
  it.each(["throw", "scope", "truncate", "changed predecessor", "missing approval", "commit",
    "G4 during review", "input during review", "claim during review", "draft during review", "handoff during review"])(
    "preserves the source and prevents a second claim on %s", async mode => {
      const f = await fixture(), saved = await open();
      await expect(saved.runner.run("preproduction", f.stageInput, async ctx => {
        if (mode === "throw") throw new Error("review unavailable");
        if (mode === "scope") await ctx.writeArtifact(inputRef, { changed: true });
        if (mode === "truncate") await ctx.writeArtifact(stem + ".shotlist.json", { shot: "long" }, { maxBytes: 1 });
        const result = await f.passed(ctx);
        if (mode === "changed predecessor") f.previous[1]!.approved = false;
        if (mode === "missing approval") result.output.productionEvidence.gates.pop();
        if (mode === "G4 during review") await writeFile(f.previous[2]!.evidence[0]!.path, "changed");
        if (mode === "input during review") await writeFile(f.stage.path, "{}");
        if (mode === "claim during review") await writeFile(join(f.dir, "claim.json"), "{}");
        if (mode === "draft during review") await writeFile(f.g6.promptCheckpoint.path, "{}");
        if (mode === "handoff during review") await writeFile(join(f.dir, "attempt-3.prompts.json"), "{}");
        if (mode === "commit") append.mockRejectedValueOnce(new Error("event failed"));
        return result;
      })).rejects.toThrow();
      expect(await f.local("exception.json")).toMatchObject({ attempt: 3, runId: "RUN-1" });
      expect(await f.store.readBytes(outputRef)).toEqual(f.original);
      expect(saved.runner.currentContext()).toBeNull();
      await saved.lease.release();
      await expect(open()).rejects.toThrow();
    });
});
