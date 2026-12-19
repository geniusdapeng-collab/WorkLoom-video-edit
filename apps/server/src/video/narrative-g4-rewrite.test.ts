import { afterEach, describe, expect, it, vi } from "vitest";
import { compilePromptShot, promptFieldPolicy, SHOT_FIELD_SCHEMA_V2 } from "@hyperreality/video-studio";
import { reviewCuts, readG4Rewrite } from "./narrative-g4-rewrite.js";
import { selectNarrativeDraft } from "./narrative-revision-selection.js";
import type { AppPool } from "./gen/db.js";

const schema = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields;
const fields: Record<string,string> = { ...Object.fromEntries(schema.map(f => [f.key, "青色风车转动"])),
  character: "无人物出场，只有一架风车", portraits: "无角色出场，不适用", dialogue: "无台词。",
  constraint: "16:9画幅，480p分辨率，24fps，MP4格式", costume: "无角色出场，本字段不适用", makeup: "无角色出场，不适用" };
const source = "# 提示词审核报告\n\n本次不制作片头卡。保留开场动作及每镜 20 个内容字段，以下是逐镜提示词原文。"
  + "\n\n### S1（opening，4 秒）\n\n~~~text\n\n"
  + schema.map(({key,label},i) => String(i+1).padStart(2,"0") + ".【" + label + "】" + fields[key]).join("\n") + "\n\n~~~";
const { contract } = compilePromptShot({ shotId: "S1", duration: 4, sceneType: "opening", fields: { ...fields, portraits: "NONE" } }, {
  titleCard: false, createdAt: "2026-01-02T00:00:00.000Z", delivery: {
    aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true,
  },
  model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", cameraFixedSupported: false,
    version: "test", modes: ["t2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"],
    resolutions: ["480p"], maxReferenceImages: 0, maxPromptChars: 25000 },
});
const brief = { duration: 4, aspectRatio: "16:9" };
const scenes = [{ sequence: 1, duration: 4, dialogue: "" }];
const sha = "a".repeat(64);
const opts = { app: {} as AppPool, scope: { tenantId: "T", workspaceId: "W" }, projectId: "V",
  currentAttempt: 4, projectCreatedAt: "2026-01-02T00:00:00.000Z", resumeRequest: {}, resolvedMetadata: {},
  workDir: "/unused", sourceAttempt: 3, sourceOutputSha256: sha };

afterEach(() => vi.unstubAllEnvs());
describe("explicit recovery of unapproved cuts after G4", () => {
  it("reads only the cut, draft and fields without returning a render request", () => {
    const [cut] = reviewCuts(source, scenes, [contract], brief);
    expect(Object.keys(cut!).sort()).toEqual(["duration","fields","prompt","sceneType","shotId"]);
    expect(cut).toMatchObject({ shotId: "S1", sceneType: "opening", duration: 4, fields });
  });
  it.each([["S1","S2"], ["4 秒","5 秒"], ["无台词。","有台词。"], ["无人物出场，","演员，"],
    ["~~~text","text"], ["【基础】","【导演指令】"], ["青色风车转动","image://local"],
    ["【负面约束】青色风车转动","【负面约束】被替换"], ["480p","1080p"], ["~~~text","~~~text\n"]])(
    "refuses drift of %s", (from, to) => expect(() => reviewCuts(source.replace(from,to), scenes, [contract], brief)).toThrow("NARRATIVE_PLAN_"));
  it("rejects mismatch of source, contract, plan or total", () => {
    expect(() => reviewCuts(source, scenes, [], brief)).toThrow("REPORT");
    expect(() => reviewCuts(source, scenes, [{ ...contract, promptSha256: sha }], brief)).toThrow("LOCK");
    expect(() => reviewCuts(source, [{ ...scenes[0], dialogue:"台词" }], [contract], brief)).toThrow("EDIT");
    expect(() => reviewCuts(source, scenes, [contract], { ...brief, duration:5 })).toThrow("DURATION");
  });
  it("does not downgrade a missing pin or missing cut notes to a new production", async () => {
    vi.stubEnv("WORKLOOM_HAPPYWAN_G4_REWRITE", sha);
    vi.stubEnv("WORKLOOM_HAPPYWAN_REVISION", undefined);
    await expect(selectNarrativeDraft(opts, true)).rejects.toThrow("PIN_REQUIRED");
    vi.stubEnv("WORKLOOM_HAPPYWAN_REVISION", "T/W/V/3/" + sha + "/4");
    vi.stubEnv("WORKLOOM_HAPPYWAN_CUT_NOTES", "");
    await expect(selectNarrativeDraft(opts, true)).rejects.toThrow("PIN_REQUIRED");
  });
  it("rejects an invalid source before any query", async () => {
    await expect(readG4Rewrite(opts, "")).rejects.toThrow("SCOPE");
    await expect(readG4Rewrite({ ...opts, projectId:"../V" }, sha)).rejects.toThrow("SCOPE");
    await expect(readG4Rewrite({ ...opts, currentAttempt:3 }, sha)).rejects.toThrow("SCOPE");
  });
  it("does not proceed without exactly one scoped rejected row under lease", async () => {
    const query = vi.fn(async (_sql:string, _args?:unknown[]) => ({ rows:[] }));
    const app = { connect: async () => ({ query, release: vi.fn() }) } as unknown as AppPool;
    await expect(readG4Rewrite({ ...opts, app }, sha)).rejects.toThrow("LEDGER");
    const call = query.mock.calls.find(([sql]) => sql.includes("production_stage_runs"));
    expect(call?.[1]).toEqual(["T","W","V",3,4,sha]);
    for (const check of ["r.status='failed'", "c.status='running'", "render_jobs", "production_qualifications", "RECEIPT_UNVERIFIED"]) {
      expect(call?.[0]).toContain(check);
    }
  });
});
