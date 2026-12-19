/** Real worker + review adapter + policy/compiler and vendor guard. The proof-loading/commit boundary,
 * SQL and model responses are isolated here. Their independent tests cover persistent claim semantics. */
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { compilePromptShot, fieldSpec, type ApprovalCallback, type StageContext } from "@hyperreality/video-studio";
import { rejectedG6Fixture } from "./g6-resume.test-support.js";
import { recoverCurrentCards } from "./recover-current-cards.js";
import type { G6ResumeContext } from "./g6-resume-runner.js";
import { reviewRecoveredPackage } from "./g6-resume-review.js";
import { g6FinalPromptMaxChars } from "./g6-prompt-length.js";
import { renderSha256 } from "./gen/compiled-request.js";

const mock = vi.hoisted(() => ({
  prepare: vi.fn(), release: vi.fn(), query: vi.fn(), claim: vi.fn(), acquire: vi.fn(),
  vendor: vi.fn(), approve: vi.fn(), gateway: vi.fn(), attach: vi.fn(),
}));
vi.mock("./g6-resume-runner.js", () => ({ prepareG6Resume: mock.prepare }));
vi.mock("@workloom/db", () => ({
  getAppPool: () => ({ connect: async () => ({ query: mock.query, release: vi.fn() }) }),
  getGatewayPool: () => ({}),
}));
vi.mock("@workloom/base/workdata", async original => ({
  ...await original<Record<string, unknown>>(), gatewayAppend: mock.gateway, gatewayAppendOnClient: mock.approve,
}));
vi.mock("@workloom/base/model-router", async original => ({
  ...await original<Record<string, unknown>>(),
  GatewayEventSink: class {
    recordModelTrace = vi.fn();
    recordDegradation = vi.fn();
    recordCircuitBreak = vi.fn();
  },
}));
vi.mock("../service/llm.js", () => ({ modelPolicyFor: () => undefined }));
vi.mock("./archive-host.js", async original => ({
  ...await original<Record<string, unknown>>(),
  acquireProjectLease: mock.acquire, makeLedgerWriter: mock.claim, serializeProjectArchive: () => undefined,
  readProjectMeta: async () => ({ kind: "narrative", title: "离线回归", createdAt: "2026-01-01T00:00:00.000Z" }),
}));
vi.mock("@hyperreality/video-studio", async original => ({
  ...await original<Record<string, unknown>>(), VideoStudio: mock.vendor,
  installVendorEngineBridge: vi.fn(), installVendorRenderCompatBridge: vi.fn(),
  installVendorPortraitBindingBridge: () => vi.fn(), attachStructuredLog: () => mock.attach,
}));

type Row = Record<string, unknown>;
const scope = { tenantId: "test-tenant", workspaceId: "test-workspace" };
const input = { projectId: "P1", expectedRunId: "RUN-1", expectedAttempt: 3, operatorId: "test-owner" };
let worker: typeof import("./studio-worker.js");
let root: string;
let fixture: Awaited<ReturnType<typeof rejectedG6Fixture>>;
let original: ReturnType<typeof recoverCurrentCards>;
let seq = 0;
const transport = vi.fn<typeof fetch>();
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "g6-actual-worker-")));
  for (const [name, value] of Object.entries({
    HR_WORK_DIR: root, BUNDLES_ROOT: resolve(import.meta.dirname, "../../../../bundles"),
    HR_PORTRAIT_ENABLED: "1", ARCHIVE_ENABLED: "1", HR_PRODUCER: "review", HR_DEFER_RENDER: "1",
    PROMPT_CONTRACT_V2: "enforce", PIPELINE_SYSTEM_AUTO_APPROVAL: "enforce", VM_PRODUCER_RETRY: "2",
    LLM_PROVIDER: "deepseek", LLM_BASE_URL: "http://g6-offline.invalid/v1",
    LLM_API_KEY: "fixture-only", LLM_MODEL: "deepseek-flash", LLM_FORCE_MODEL: "deepseek-flash",
  })) vi.stubEnv(name, value);
  vi.stubGlobal("fetch", transport);
  fixture = await rejectedG6Fixture(root);
  original = recoverCurrentCards(fixture.args());
  worker = await import("./studio-worker.js");
}, 60_000);
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("PIPELINE_SYSTEM_AUTO_APPROVAL", "enforce");
  vi.stubEnv("HR_PRODUCER_FALLBACK_APPROVE", "0");
  mock.query.mockResolvedValue({ rowCount: 1, rows: [] });
  mock.release.mockReset().mockResolvedValue(undefined);
  transport.mockReset().mockRejectedValue(new Error("unexpected offline request"));
});
afterEach(() => {
  expect(mock.acquire).not.toHaveBeenCalled();
  expect(mock.claim).not.toHaveBeenCalled();
  expect(mock.vendor).not.toHaveBeenCalled();
});

async function setup(short = true) {
  const cards = structuredClone(original);
  if (short) {
    // Make a second synthetic test case inside the size limit. The original rejected bytes stay intact.
    cards.shots.forEach((shot, index) => {
      const scene = "晨光落在湖面，水波随风轻晃。";
      for (const target of [shot, shot.fields]) Object.assign(target, { scene });
      const compiled = compilePromptShot(shot, cards.compileOptions[index]!);
      expect(compiled.hardErrors).toEqual([]);
      shot.prompt = compiled.contract.prompt;
      shot.promptCharCount = shot.prompt.length;
      cards.sourceContracts[index] = compiled.contract;
    });
  }
  const { projectId, runId, attempt, outputSha256 } = fixture.args();
  const request = JSON.parse(await readFile(fixture.stage.path, "utf8")).input.resumeSnapshot.request;
  Object.assign(request.metadata.brief, { aspectRatio: "16:9", productionRequirements: {
    resolution: "480p", frameRate: 24, titleCard: false,
  } });
  const dir = join(dirname(fixture.g6.promptCheckpoint.path), "review-" + (++seq));
  const gateProof = structuredClone(fixture.output.productionEvidence);
  const captured: Row[] = [];
  const writes = new Map<string, unknown>();
  const ctx: StageContext = {
    stageId: "preproduction", attempt, log: vi.fn(), heartbeat: vi.fn(),
    async writeArtifact(ref, value) {
      writes.set(ref, value);
      const data = Buffer.from(JSON.stringify(value));
      return { sha256: renderSha256(data), bytes: data.length, truncated: false };
    },
  };
  const run = vi.fn<G6ResumeContext["runner"]["run"]>(async (stage, body, fn) => {
    expect(stage).toBe("preproduction");
    const envelope = typeof body === "function" ? body(ctx) : body;
    expect(envelope.resumeSnapshot).toMatchObject({ scope: { ...scope, runId, projectId } });
    const result = await fn(ctx);
    captured.push(result.output);
    return result.output;
  });
  const checkpoint: G6ResumeContext = {
    projectId, runId, attempt, stageRunId: "SR-prior", request, cards, shots: cards.shots,
    gates: gateProof.gates, evidence: gateProof, previousOutput: structuredClone(fixture.output),
    failure: { outputSha256, errorClass: "GATE_REJECTED", errorMsg: "G6", decisionId: fixture.g6.decisionId },
    continuationDir: dir, runner: { run, currentContext: () => ctx },
    lease: { projectId, release: mock.release, withScopedTransaction: vi.fn() },
  };
  mock.prepare.mockResolvedValue(checkpoint);
  return { checkpoint, run, captured, writes, ctx };
}

describe("G6 review from verified cards", () => {
  it("rechecks G6 then G7 with the repaired content and preserves the source and ordered portrait copies", async () => {
    const { checkpoint } = await setup();
    const before = structuredClone(checkpoint.shots);
    const gates: string[] = [];
    const result = await reviewRecoveredPackage(checkpoint, async request => {
      gates.push(request.gate);
      expect(request.runId).toBe(input.expectedRunId);
      const shots = request.structuredArtifact as Row[];
      if (request.gate === "G6_PROMPT") {
        expect(shots).toEqual(before);
        shots[0]!.prompt += " 晨光照亮湖面。";
      } else expect(request.contentMd).toContain("晨光照亮湖面。");
      return { approved: true };
    });
    expect(gates).toEqual(["G6_PROMPT", "G7_FINAL"]);
    expect(result).toMatchObject({ success: true, resumed: true, stages: { pipelineGuard: { pass: true },
      portraitStudio: { reusedPortraits: 10, generatedPortraits: 0 } } });
    expect(checkpoint.shots).toEqual(before);
    expect(result.confirmations).toMatchObject({ priorPrompts: { approved: false }, prompts: { approved: true } });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(["G6_PROMPT", "G7_FINAL"])("stops at a rejected or fatal %s without a new generation", async gate => {
    const { checkpoint } = await setup();
    const review = vi.fn<ApprovalCallback>(async request => request.gate === gate
      ? gate === "G6_PROMPT" ? { approved: false } : { approved: true, fatal: "blocked" } : { approved: true });
    const result = await reviewRecoveredPackage(checkpoint, review);
    expect(result).toMatchObject({ success: false, resumed: true });
    expect(result).not.toHaveProperty("shots");
    expect(review).toHaveBeenCalledTimes(gate === "G6_PROMPT" ? 1 : 2);
  });

  it.each(["duration", "shotId", "portraits", "_workloomNarrativePortrait", "order", "count"])(
    "rejects %s drift between G6 and G7", async key => {
      const { checkpoint } = await setup();
      const review = vi.fn<ApprovalCallback>(async request => {
        const shots = request.structuredArtifact as Row[];
        if (key === "order") shots.reverse();
        else if (key === "count") shots.pop();
        else shots[1]![key] = "changed";
        return { approved: true };
      });
      await expect(reviewRecoveredPackage(checkpoint, review)).rejects.toThrow("G6_RESUME_SHOT_DRIFT");
      expect(review).toHaveBeenCalledTimes(1);
    });

  it.each(["SOURCE_CHANGED", "G7_DRIFT", "GUARD", "COPIES"])("does not bypass %s", async fault => {
    const { checkpoint } = await setup(fault !== "GUARD");
    if (fault === "SOURCE_CHANGED") checkpoint.shots[0]!.prompt = "changed";
    if (fault === "COPIES") checkpoint.cards.copies.outputs[0]!.bytes += 1;
    if (fault === "GUARD") {
      const pad = "长".repeat(g6FinalPromptMaxChars());
      checkpoint.shots[0]!.prompt = String(checkpoint.shots[0]!.prompt) + pad;
      const contracts = checkpoint.cards.sourceContracts;
      contracts[0]!.prompt = String(checkpoint.shots[0]!.prompt);
      expect(checkpoint.shots.some(s => String(s.prompt).length > g6FinalPromptMaxChars())).toBe(true);
    }
    const review = vi.fn<ApprovalCallback>(async request => {
      if (fault === "G7_DRIFT" && request.gate === "G7_FINAL") (request.structuredArtifact as Row[])[1]!.prompt = "changed";
      return { approved: true };
    });
    await expect(reviewRecoveredPackage(checkpoint, review)).rejects.toThrow("G6_RESUME_" + fault);
    expect(review).toHaveBeenCalledTimes(fault === "SOURCE_CHANGED" ? 0 : 2);
  });
});

function installLocalReviewer() {
  transport.mockImplementation(async (url, init) => {
    expect(String(url)).toBe("http://g6-offline.invalid/v1/chat/completions");
    const text = String(JSON.parse(String(init?.body)).messages.at(-1).content).split("\n\n【硬性输出要求】", 1)[0]!;
    const context = JSON.parse(text.slice(text.indexOf("\n{\n") + 1));
    const values = new Map<string, unknown>(context.fields.map((item: Row) => [item.field, item.value]));
    const checks = Object.entries(context.questions).map(([id, question]) => {
      const field = (question as { fields: string[] }).fields[0]!;
      return { id, field, evidence: String(values.get(field)), pass: true };
    });
    const content = { shotId: context.shotId, checks,
      commonSense: [{ field: "scene", evidence: values.get("scene"), expectation: "晨光在水面产生反射。", verdict: "plausible" }] };
    return Response.json({ model: "deepseek-flash", choices: [{ finish_reason: "stop", message: { content: JSON.stringify(content) } }],
      usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } });
  });
}

async function runWorker() {
  const receipt = await worker.continuePromptCheckpoint(scope, input);
  expect(mock.prepare).toHaveBeenCalledExactlyOnceWith(scope, input);
  expect(receipt).toEqual({ kind: "resumed", runId: input.expectedRunId, attempt: input.expectedAttempt, stage: "preproduction" });
  await vi.waitFor(() => expect(worker.getRun(input.expectedRunId, scope.workspaceId)?.finishedAt).toBeTruthy(),
    { timeout: 30000, interval: 15 });
  expect(mock.release).toHaveBeenCalledTimes(1);
  return worker.getRun(input.expectedRunId, scope.workspaceId)!;
}

describe("actual studio worker wiring", () => {
  it("reuses the run, three predecessor decisions and ten references through G6, G7, G5 and both handoff artifacts", async () => {
    const { checkpoint, run, captured, writes } = await setup();
    installLocalReviewer();
    const entry = await runWorker();
    expect(entry.status, String(entry.error)).toBe("finished");
    expect(run).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(checkpoint.shots.length);
    expect(captured).toHaveLength(1);
    const result = captured[0]!;
    expect(result).toMatchObject({ success: true, resumed: true, promptContinuation: {
      runId: input.expectedRunId, attempt: input.expectedAttempt, stageRunId: checkpoint.stageRunId,
      sourceOutputSha256: checkpoint.failure.outputSha256, sourceDecisionId: checkpoint.failure.decisionId,
    } });
    const evidence = result.productionEvidence as { gates: Row[] };
    expect(evidence).toMatchObject({ ...scope, projectId: input.projectId, runId: input.expectedRunId, attempt: input.expectedAttempt });
    expect(evidence.gates.slice(0,3)).toEqual(fixture.previous);
    expect(evidence.gates.slice(3)).toMatchObject([
      { gate: "G6_PROMPT", approved: true, supersedesDecisionId: fixture.g6.decisionId },
      { gate: "G7_FINAL", approved: true, renderEligibility: { eligible: true } },
      { gate: "G5_PORTRAIT", approved: true, archiveReuse: fixture.portraitProof },
    ]);
    expect([...writes.keys()].sort()).toEqual(["stages/preproduction/attempt-3.prompts.json","stages/preproduction/attempt-3.shotlist.json"]);
    expect(fixture.options.fetchImpl).not.toHaveBeenCalled();
  }, 45000);

  it("does not retry the original failed attempt or hand off output when the new G6 fails, even with producer retry enabled", async () => {
    const { checkpoint, run, writes, captured } = await setup(false);
    // 20-field prompts are shorter than the old 25-field fixture. Make this
    // shot exceed the G6 final prompt limit again so the new G6 is a real
    // deterministic failure, not an auto-released semantic-review gap.
    const shot = checkpoint.shots[1]!;
    shot.fields.scene = `${String(shot.fields.scene)}${"长".repeat(1000)}`;
    const compiled = compilePromptShot(shot, checkpoint.cards.compileOptions[1]!);
    expect(compiled.hardErrors).toEqual([]);
    shot.prompt = compiled.contract.prompt;
    checkpoint.cards.sourceContracts[1] = compiled.contract;
    const entry = await runWorker();
    expect(entry.status).toBe("failed");
    expect(run).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ success: false, resumed: true });
    expect((captured[0]!.productionEvidence as { gates: Row[] }).gates.map(g => g.gate))
      .toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT"]);
    expect(entry.resultSummary).toMatchObject({ producerAttempts: 1 });
    expect(writes.size).toBe(0);
  }, 45000);

  it.each(["attempt", "missing-gate"])("blocks a changed %s before review", async fault => {
    const { checkpoint, run, ctx } = await setup();
    if (fault === "attempt") ctx.attempt++;
    else checkpoint.gates.shift();
    const entry = await runWorker();
    expect(entry.error).toContain("G6_RESUME_PREDECESSORS");
    expect(run).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();
  }, 30000);

  it.each(["project", "run", "attempt", "lease"])("rejects a stale %s binding before acknowledging the request", async fault => {
    const { checkpoint, run } = await setup();
    const previous = worker.getRun(input.expectedRunId, scope.workspaceId);
    if (fault === "project") checkpoint.projectId = "P-other";
    if (fault === "run") checkpoint.runId = "RUN-other";
    if (fault === "attempt") checkpoint.attempt++;
    if (fault === "lease") checkpoint.lease.projectId = "P-other";
    await expect(worker.continuePromptCheckpoint(scope, input)).rejects.toThrow("G6_RESUME_BINDING_CHANGED");
    expect(worker.getRun(input.expectedRunId, scope.workspaceId)).toBe(previous);
    expect(worker.getRun("RUN-other", scope.workspaceId)).toBeNull();
    expect(mock.release).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it("retains both the binding and release errors without falling back to a fresh run", async () => {
    const { checkpoint, run } = await setup();
    checkpoint.attempt++;
    mock.release.mockRejectedValueOnce(new Error("test release failed"));
    await expect(worker.continuePromptCheckpoint(scope, input)).rejects.toMatchObject({
      message: "G6_RESUME_RELEASE_FAILED", errors: [new Error("G6_RESUME_BINDING_CHANGED"), new Error("test release failed")],
    });
    expect(run).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(["approval-off", "fallback", "marketing"])("rejects %s before registering work and releases the lease", async fault => {
    const { checkpoint, run } = await setup();
    if (fault === "approval-off") vi.stubEnv("PIPELINE_SYSTEM_AUTO_APPROVAL", "off");
    if (fault === "fallback") vi.stubEnv("HR_PRODUCER_FALLBACK_APPROVE", "1");
    if (fault === "marketing") checkpoint.request.isMarketing = true;
    await expect(worker.continuePromptCheckpoint(scope, input)).rejects.toThrow("G6_RESUME_CONFIGURATION_CHANGED");
    expect(mock.release).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  }, 30000);
});
