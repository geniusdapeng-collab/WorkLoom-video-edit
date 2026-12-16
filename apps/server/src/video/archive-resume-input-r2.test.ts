import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArchiveStore } from "@hyperreality/video-studio";
import { canonicalRenderJson, renderSha256 } from "./gen/compiled-request.js";

const db = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn(), connect: vi.fn() }));
vi.mock("@workloom/db", () => ({ getAppPool: () => ({ connect: db.connect }) }));

import { prepareProjectStart, resumeProject, verifyPreproductionResumeSource, type ResumeOptions } from "./archive-resume.js";
import type { ProjectLease } from "./archive-host.js";

const scope = { tenantId: "tenant-r2", workspaceId: "ws-r2" };
const projectId = "VID-R2";
const runId = "RUN-origin";
const sourceStageRunId = "SR-origin";
const createdAt = "2026-11-03T00:00:00.000Z";
const inputRef = "stages/preproduction/attempt-2.input.json";
const rawIntent = "客户原始营销请求。" + "完整保留原文与限制。".repeat(40) + "结尾要求，不显示价格。";
const request = {
  intent: `[需求口径] 时长：35秒；平台：xiaohongshu\n${rawIntent}`,
  rawIntent,
  isMarketing: true,
  metadata: {
    platform: "xiaohongshu",
    dataMining: { name: "MODEL-R2", brand: "BRAND-R2" },
    brief: { product: "MODEL-R2", duration: 35, productionRequirements: { frameRate: 60, audio: false } },
    characters: [{ id: "owner-selected" }],
  },
};
const snapshotBody = () => ({
  schemaVersion: "workloom.preproduction-resume-input/v1",
  scope: { ...scope, projectId, runId },
  projectCreatedAt: createdAt,
  request: structuredClone(request),
});

let workDir: string;
let archive: ArchiveStore;
let origin: Record<string, unknown>;

beforeEach(async () => {
  vi.resetAllMocks();
  workDir = await mkdtemp(path.join(tmpdir(), "archive-resume-input-r2-"));
  vi.stubEnv("HR_WORK_DIR", workDir);
  archive = new ArchiveStore(workDir, scope.workspaceId, projectId, "marketing");
  await archive.ensure({ kind: "marketing", title: rawIntent.slice(0, 200), createdAt });
  origin = { id: sourceStageRunId, attempt: 2, run_id: runId, input_ref: inputRef, status: "failed",
    kind: "marketing", project_created_at: createdAt, error_class: "NETWORK" };
  db.connect.mockResolvedValue({ query: db.query, release: db.release });
  db.query.mockImplementation(async (sql: string) => {
    if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ ok: true }], rowCount: 1 };
    if (sql.startsWith("SELECT stage_id AS")) return { rows: [
      { stageId: "preproduction", attempt: 2, status: "failed", errorClass: "NETWORK", startedAt: createdAt },
    ], rowCount: 1 };
    if (sql.includes("SELECT title, kind")) return { rows: [
      { title: rawIntent.slice(0, 200), kind: "marketing", thread_id: null, created_at: createdAt },
    ], rowCount: 1 };
    if (sql.includes("input_ref")) return { rows: [origin], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(workDir, { recursive: true, force: true });
});

async function save(body = snapshotBody(), hash = renderSha256(canonicalRenderJson(body))) {
  await archive.writeJsonAtomic(inputRef, {
    stageId: "preproduction", attempt: 2, input: { resumeSnapshot: { ...body, sha256: hash } }, startedAt: createdAt,
  });
}

const restart = { restartPreproduction: true, expectedRunId: runId, expectedAttempt: 2 };
function start(options: Pick<ResumeOptions, "fromStage" | "intent" | "restartPreproduction" | "expectedRunId" | "expectedAttempt">) {
  const startRun = vi.fn<ResumeOptions["startRun"]>().mockReturnValue({ kind: "started", runId: "RUN-new" });
  const run = () => resumeProject(scope, {
    projectId, startRun, actor: { id: "MEM-R2", type: "human" }, ...options,
  });
  return { startRun, run };
}

describe("preproduction resume input provenance", () => {
  it("hands exact scoped source row identity and the archived byte digest to the real start seam", async () => {
    await save();
    const { run, startRun } = start(restart);
    expect(await run()).toMatchObject({ kind: "resumed", mode: "restart", sourceAttempt: 2, sourceRunId: runId });
    const [workerInput, guard] = startRun.mock.calls[0] as unknown as [unknown, unknown];
    expect(workerInput).toEqual({ projectId, ...request });
    expect(guard).toMatchObject({
      ...scope, projectId, projectCreatedAt: createdAt, sourceStageRunId, attempt: 2, runId, inputRef,
      inputSha256: renderSha256(await readFile(path.join(archive.root, inputRef))), status: "failed",
    });
  });

  it("restores the archived raw intent, effective intent and full metadata without using the title", async () => {
    await save();
    const { run, startRun } = start(restart);
    const result = await run();
    expect(result).toMatchObject({ kind: "resumed", sourceAttempt: 2, runId: "RUN-new", sourceRunId: runId });
    expect(result).not.toHaveProperty("attempt");
    expect(startRun).toHaveBeenCalledExactlyOnceWith({ projectId, ...request }, expect.any(Object));
  });

  it("retains full metadata when a caller explicitly supplies a new intent", async () => {
    await save();
    const intent = "修订要求：全片不显示价格。";
    const { run, startRun } = start({ ...restart, fromStage: "preproduction", intent });
    expect(await run()).toMatchObject({ kind: "resumed", sourceAttempt: 2 });
    expect(startRun).toHaveBeenCalledExactlyOnceWith({ projectId, ...request, intent, rawIntent: intent }, expect.any(Object));
  });

  it.each(["legacy", "missing", "hash mismatch", "foreign run", "foreign tenant", "old project identity"] as const)(
    "does not launch an unverifiable %s input even under forced resume", async (kind) => {
      if (kind === "legacy") {
        await archive.writeJsonAtomic(inputRef, { stageId: "preproduction", attempt: 2, input: { intent: rawIntent, isMarketing: true } });
      } else if (kind !== "missing") {
        const body = snapshotBody();
        if (kind === "foreign run") body.scope.runId = "RUN-other";
        if (kind === "foreign tenant") body.scope.tenantId = "tenant-other";
        if (kind === "old project identity") body.projectCreatedAt = "2026-01-01T00:00:00.000Z";
        await save(body, kind === "hash mismatch" ? "0".repeat(64) : undefined);
      }
      const { run, startRun } = start({ ...restart, fromStage: "preproduction" });
      expect(await run()).toMatchObject({ kind: "noaction", stage: "preproduction" });
      expect(startRun).not.toHaveBeenCalled();
    },
  );
});

describe("preproduction checkpoint protection", () => {
  it("keeps a partial G6 contract if the process stopped before storing its output", async () => {
    await save();
    const dir = path.join(workDir, "workspaces", scope.workspaceId, "gates", projectId, "attempt-2", "prompt-quality");
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, "prompt-contract-S1.json");
    const contract = JSON.stringify({ shotId: "S1", prompt: "原镜头提示" });
    await writeFile(file, contract);
    const { run, startRun } = start({ fromStage: "preproduction" });
    const result = await run();
    expect(result).toMatchObject({ kind: "noaction", code: "PREPRODUCTION_CHECKPOINT_REQUIRED", charged: false });
    expect(result.message).toContain("--continue --resume-preproduction");
    expect(startRun).not.toHaveBeenCalled();
    expect(await readFile(file, "utf8")).toBe(contract);
  });

  it.each([{}, { fromStage: "preproduction", intent: "重新来一次" }, { ...restart, restartPreproduction: false },
    { restartPreproduction: true }, { ...restart, expectedAttempt: 1 }, { ...restart, expectedRunId: "RUN-wrong" }])(
    "a complete request cannot grant restart authority %j", async options => {
      await save();
      const { run, startRun } = start(options);
      const result = await run();
      expect(result).toMatchObject({ kind: "noaction", code: "PREPRODUCTION_CHECKPOINT_REQUIRED",
        attempt: 2, runId, reviewedGates: [], firstIssue: "NETWORK", charged: false });
      expect(result.message).toContain("原任务工作单");
      expect(startRun).not.toHaveBeenCalled();
      if (!options.restartPreproduction) expect(db.query.mock.calls.some(([sql]) => /^\s*(UPDATE|INSERT)/u.test(sql))).toBe(false);
    });

  it.each(["current", "foreign", "tampered"] as const)("returns only scoped and digested gate details: %s", async fault => {
    await save();
    const ref = "stages/preproduction/attempt-2.output.json";
    const { sha256 } = await archive.writeJsonAtomic(ref, { success: false, productionEvidence: {
      schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker",
      ...scope, projectId, attempt: 2, runId: fault === "foreign" ? "RUN-foreign" : runId,
      gates: [{ gate: "G4_PRD", approved: true }, { gate: "G6_PROMPT", approved: false, issues: ["镜头二缺场景"],
        promptQuality: { evidence: { contracts: [{ shotId: "S2", contract: { prompt: "不得返回原始提示词" } }] } } }],
    } });
    origin.output_ref = ref;
    origin.output_sha256 = fault === "tampered" ? "0".repeat(64) : sha256;
    const { run, startRun } = start({});
    const result = await run();
    expect(result).toMatchObject({ kind: "noaction", charged: false, runId, attempt: 2, reviewedGates: fault === "current"
      ? [{ gate: "G4_PRD", approved: true }, { gate: "G6_PROMPT", approved: false }] : [] });
    expect(result.message.includes("镜头二缺场景")).toBe(fault === "current");
    expect(JSON.stringify(result)).not.toContain("不得返回原始提示词");
    expect(startRun).not.toHaveBeenCalled();
  });

  it.each(["first", "restart"] as const)("rechecks a %s start under the actual worker lease", async kind => {
    if (kind === "first") origin = { id: null, kind: "marketing", project_created_at: createdAt };
    const guard = await prepareProjectStart(scope, projectId, kind === "restart" ? restart : {});
    if (guard.kind !== "ready") throw new Error("guard missing");
    const lease: ProjectLease = {
      projectId, release: vi.fn(),
      withScopedTransaction: async fn => fn(await db.connect()),
    };
    const verify = () => verifyPreproductionResumeSource(scope, lease, guard.source);
    expect(await verify()).toBe(true);
    origin.pending_approval = "APR-late";
    expect(await verify()).toBe(false);
    origin.pending_approval = null;
    origin.production_started = true;
    expect(await verify()).toBe(false);
    origin.production_started = false;
    origin.open_stages = [{ stageId: "render", status: "interrupted", attempt: 1, errorClass: "RECEIPT_UNVERIFIED" }];
    expect(await verify()).toBe(false);
    origin.open_stages = [];
    origin = { ...origin, id: "SR-replaced", run_id: "RUN-other", attempt: 3 };
    expect(await verify()).toBe(false);
  });

  it("refuses a restart with malformed orphan output even when its JSON cannot be decoded", async () => {
    await save();
    await writeFile(path.join(archive.root, "stages/preproduction/attempt-2.output.json"), "{");
    origin.open_stages = [{ stageId: "preproduction", status: "interrupted", attempt: 2 }];
    const { run, startRun } = start(restart);
    expect((await run()).message).toContain("回执待核实");
    expect(startRun).not.toHaveBeenCalled();
  });

  it.each(["clean", "unknown", "reconcile", "missing", "tampered"] as const)(
    "checks archived G6 semantic dispatch results at restart: %s", async fault => {
      await save();
      const dir = path.join(workDir, "workspaces", scope.workspaceId, "gates", projectId, "attempt-2", "prompt-quality");
      await mkdir(dir, { recursive: true });
      const report = JSON.stringify({ shotOutcomes: [{
        status: fault === "unknown" ? "unknown_receipt" : "rejected",
        nextAction: fault === "reconcile" ? "reconcile" : "manual_fix",
      }] });
      if (fault !== "missing") await writeFile(path.join(dir, "semantic-quality-report.json"), report);
      const ref = "stages/preproduction/attempt-2.output.json";
      const evidence = { sha256: { semanticReport: fault === "tampered" ? "0".repeat(64) : renderSha256(report) } };
      const { sha256 } = await archive.writeJsonAtomic(ref, { success: false,
        productionEvidence: { ...scope, projectId, runId, attempt: 2,
          gates: [{ gate: "G6_PROMPT", promptQuality: { evidence } }] },
      });
      origin.output_ref = ref;
      origin.output_sha256 = sha256;
      const { run, startRun } = start(restart);
      expect((await prepareProjectStart(scope, projectId, restart)).kind).toBe(fault === "clean" ? "ready" : "blocked");
      expect((await run()).kind).toBe(fault === "clean" ? "resumed" : "noaction");
      expect(startRun).toHaveBeenCalledTimes(fault === "clean" ? 1 : 0);
    });

  it.each(["claim", "receipt", "dispatch", "gate", "digest", "foreign"] as const)(
    "neither entry point replays ambiguous or already claimed output: %s", async fault => {
      await save();
      if (fault === "claim") {
        await mkdir(path.join(workDir, "workspaces", scope.workspaceId, "gates", projectId,
          "attempt-2", "g6-continuation"), { recursive: true });
      }
      const ref = "stages/preproduction/attempt-2.output.json";
      const { sha256 } = await archive.writeJsonAtomic(ref, { success: false,
        receiptUnverified: fault === "receipt",
        modelCallOutcomes: [{ dispatchOutcome: fault === "dispatch" ? "unverified" : "verified-complete" }],
        productionEvidence: { ...scope, projectId, runId, attempt: 2,
          tenantId: fault === "foreign" ? "foreign" : scope.tenantId,
          gates: [{ dispatchEvidence: { receiptUnverified: fault === "gate" } }] },
      });
      origin.output_ref = ref;
      origin.output_sha256 = fault === "digest" ? "a".repeat(64) : sha256;
      const { run, startRun } = start(restart);
      expect(await prepareProjectStart(scope, projectId, restart)).toMatchObject({ kind: "blocked" });
      expect(await run()).toMatchObject({ kind: "noaction", message: expect.stringContaining("核对") });
      expect(startRun).not.toHaveBeenCalled();
    });
});
