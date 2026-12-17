import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkloomLLMEngine } from "@hyperreality/video-studio";
import { verifyMarketingPortraitResume } from "./marketing-portrait-resume.js";
import { realPortraitReuseFixture } from "./real-portrait-reuse.test-support.js";

const boundary = vi.hoisted(() => ({ prepare: vi.fn(), readProject: vi.fn() }));
vi.mock("./archive-host.js", async importOriginal => ({
  ...await importOriginal<typeof import("./archive-host.js")>(), readProjectMeta: boundary.readProject,
}));
vi.mock("./g3-resume-runner.js", async importOriginal => ({
  ...await importOriginal<typeof import("./g3-resume-runner.js")>(), prepareG3Resume: boundary.prepare,
}));

type Point = Parameters<typeof verifyMarketingPortraitResume>[0];
function point(): Point {
  const gates = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD"]
    .map(gate => ({ gate, approved: true, degraded: false, status: "passed" }));
  return {
    gates, passedGates: structuredClone(gates), projectId: "P1", resumeGate: "G6_PROMPT",
    failure: { errorClass: "LOCAL_PREPARATION_FAILED", errorMsg: "Phase3", decisionId: "local-test", outputSha256: "d".repeat(64) },
    previousOutput: { success: false, degraded: false, g4ApprovalSha256: "a".repeat(64),
      insightInterruption: { gate: "G6_PROMPT", dispatchOutcome: "not-dispatched" },
      marketingDispatches: { pending: 0, unverified: 0, verified: 5, receiptsSha256: "b".repeat(64) } },
  };
}

describe("实名营销 G4 后续办", () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  async function fixture() {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "marketing-portrait-checkpoint-")));
    roots.push(root);
    const scope = { tenantId: "T1", workspaceId: "W1" };
    return realPortraitReuseFixture(path.join(root, "workspaces", scope.workspaceId), "P1", scope);
  }

  it("按已绑定的人物档案重新读取选图与项目授权，G5 保持待验收", async () => {
    const f = await fixture(), checkpoint = point();
    expect(verifyMarketingPortraitResume(checkpoint, f.archive, f.project)).toEqual(f.proof.projectBinding);
    expect(checkpoint).toEqual(point());
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });

  it("服务启动先校验项目与签收，缺失时不创建模型或补写绑定", { timeout: 30_000 }, async () => {
    const f = await fixture(), checkpoint = point();
    const scope = { tenantId: f.project.tenantId, workspaceId: f.project.workspaceId };
    const input = { projectId: f.project.projectId, expectedRunId: "R", expectedAttempt: 1, operatorId: "owner",
      expectedOutputSha256: checkpoint.failure.outputSha256 };
    for (const key of ["WORKLOOM_G3_EVIDENCE_MANIFEST", "WORKLOOM_G3_EVIDENCE_SHA256", "HR_SCENE_ARCHIVE_MANIFEST",
      "HR_SCENE_ARCHIVE_SHA256", "HR_SCENE_ARCHIVE_INBOX"]) vi.stubEnv(key, undefined);
    vi.stubEnv("HR_WORK_DIR", path.dirname(path.dirname(f.project.workDir)));
    vi.stubEnv("HR_PORTRAIT_ENABLED", "1");
    vi.stubEnv("HR_PRODUCER", "review");
    vi.stubEnv("HR_DEFER_RENDER", "1");
    vi.stubEnv("PROMPT_CONTRACT_V2", "enforce");
    vi.stubEnv("PIPELINE_SYSTEM_AUTO_APPROVAL", "enforce");
    const makeModel = vi.spyOn(WorkloomLLMEngine, "fromEnv").mockReturnValue(null);
    const { continuePromptCheckpoint } = await import("./studio-worker.js");
    const release = vi.fn().mockResolvedValue(undefined);
    const saved = { ...checkpoint, kind: "marketing-g3", runId: input.expectedRunId, attempt: 1,
      lease: { projectId: input.projectId, release }, previousOutput: { ...checkpoint.previousOutput, failureMessage: "融合未完成" },
      request: { intent: f.rawIntent, rawIntent: f.rawIntent, isMarketing: true, metadata: { brief: f.brief } } };
    boundary.readProject.mockResolvedValue({ kind: "marketing" });
    boundary.prepare.mockResolvedValue(saved);
    // The good branch reaches the offline model factory. Do not launch a job.
    await expect(continuePromptCheckpoint(scope, input)).rejects.toMatchObject({ code: "LLM_MISSING" });
    expect(makeModel).toHaveBeenCalledTimes(1);
    boundary.prepare.mockResolvedValueOnce({ ...saved, resumeGate: "G7_FINAL" });
    await expect(continuePromptCheckpoint(scope, input)).rejects.toThrow("G3_RESUME_PORTRAIT_UNVERIFIED");
    rmSync(f.proof.projectBinding!.path);
    await expect(continuePromptCheckpoint(scope, input)).rejects.toThrow(/ENOENT/);
    expect(makeModel).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(3);
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });

  it("签收、镜头状态或资金回执不匹配均不进入实名续办", async () => {
    const f = await fixture();
    const base = point();
    const old = base.previousOutput;
    const reject = (update: Partial<Point>) => {
      expect(() => verifyMarketingPortraitResume({ ...base, ...update }, f.archive, f.project))
        .toThrow("G3_RESUME_PORTRAIT_UNVERIFIED");
    };
    for (const resumeGate of ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G7_FINAL"] as const) reject({ resumeGate });
    for (const gate of ["G5_PORTRAIT", "G6_PROMPT"]) {
      const gates = [...base.gates, { gate, approved: true, status: "passed", via: "archive-reuse-acceptance" }];
      reject({ gates, passedGates: gates });
    }
    reject({ projectId: "P2" });
    reject({ passedGates: base.gates.slice(0, 3) });
    reject({ failure: { ...base.failure, errorClass: "RECEIPT_UNVERIFIED" } });
    const swapped = [...base.gates].reverse();
    reject({ gates: swapped, passedGates: swapped });
    const dispatched = old.marketingDispatches as Record<string, unknown>;
    for (const change of [{ success: true }, { degraded: true }, { g4ApprovalSha256: null },
      { receiptUnverified: true }, { modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }] },
      { insightInterruption: { gate: "G6_PROMPT", dispatchOutcome: "unverified" } },
      { marketingDispatches: { ...dispatched, pending: 1 } }, { marketingDispatches: { ...dispatched, unverified: 1 } },
      { marketingDispatches: { ...dispatched, receiptsSha256: "" } }]) reject({ previousOutput: { ...old, ...change } });
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });

  it("不能重建缺失的原项目绑定或接受换任务", async () => {
    const f = await fixture();
    const assertCurrent = () => verifyMarketingPortraitResume(point(), f.archive, f.project);
    vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "other-test-task");
    expect(assertCurrent).toThrow();
    f.seal();
    expect(assertCurrent()).toEqual(f.proof.projectBinding);
    writeFileSync(f.proof.projectBinding!.path, "{}");
    expect(assertCurrent).toThrow();
    rmSync(f.proof.projectBinding!.path);
    expect(assertCurrent).toThrow();
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });
});
