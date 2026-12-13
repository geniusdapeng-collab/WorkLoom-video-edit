import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VideoStudio } from "./studio.js";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { computeVoiceFloor } from "./duration-projection.js";
import { listSharedBridges } from "./vendor-compat.js";

const runtime = vi.hoisted(() => ({ create: vi.fn(), requirements: vi.fn(), config: vi.fn() }));
// Only business execution is inert. Every compatibility installer and its real
// vendor prototype is the same code used by VideoStudio in production.
vi.mock("./vendor-requirement-entry.js", () => ({
  acquireVendorRequirementEntry: () => ({ exports: { HyperrealitySystem: class {
    constructor(options: unknown) { runtime.config(options); }
    requirementDiscoveryEngine = { agents: { scene: { timeoutMs: 1, maxRetries: 0 }, risk: { maxRetries: 0 } }, agentTimeoutMs: 0 };
    creativeThemeGenerator = { generate: async () => ({}) };
    prdGenerator = { generate: async () => ({}) };
    durationConstraintManager = {};
    productionEngine = {
      assemblePromptFromFields: engine.assemblePromptFromFields,
      agents: { promptFusion: new fusion.constructor({}) },
      phase1: new (require(resolve(root, vendor, "engines/production-engine/phases/phase-1-scene-design.js")).Phase1SceneDesign)({}),
      qualityGate: new (require(resolve(root, vendor, "engines/production-engine/utils/quality-gate.js")).QualityGate)(),
    };
    fieldGuard = new (require(resolve(root, vendor, "engines/field-guard.js")).FieldGuard)({ strict: true });
    _optimizeOpeningTitle = vi.fn();
    _generatePromptsReport = vi.fn();
    _shouldUseTitleCard = () => true;
    create(intent: string) { return runtime.create(intent); }
  } }, identity: { entryPath: "/fixture/vendor/index.js" }, release: () => undefined }),
}));
vi.mock("./requirement-contract-bridge.js", () => ({
  currentRequirementMetadata: () => runtime.requirements(),
  assertRequirementContractBridge: () => undefined,
  installVendorRequirementContractBridge: () => () => undefined,
  withRequirementContractScope: (_metadata: unknown, operation: () => unknown) => operation(),
}));

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const require = createRequire(resolve(root, "package.json"));
const vendor = "vendor/supermickey/hyperreality-system/";
const isolator = require(resolve(root, vendor, "utils/config-isolator.js")).ConfigIsolator;
const phase = require(resolve(root, vendor, "engines/production-engine/phases/phase-3-prompt-fusion.js")).Phase3PromptFusion.prototype;
const field = require(resolve(root, vendor, "engines/field-quality/field-quality-pipeline.js")).FieldQualityPipeline.prototype;
const micro = require(resolve(root, vendor, "engines/enhancers/micro-motion-adapter.js")).MicroMotionAdapter.prototype;
const validator = require(resolve(root, vendor, "engines/production-engine/utils/agent-contract-validator.js")).AgentContractValidator.prototype;
const fusion = require(resolve(root, vendor, "engines/production-engine/agents/prompt-fusion-agent.js")).PromptFusionAgent.prototype;
const engine = require(resolve(root, vendor, "engines/production-engine/production-engine.js")).ProductionEngine.prototype;
const snapshot = () => [isolator.isolate, phase.execute, field.run, micro._generateMicroMotion,
  validator.validate, fusion._assembleStandardPrompt, engine.produce, engine._normalizeDurations];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => { runtime.create.mockReset(); runtime.requirements.mockReset(); runtime.config.mockReset(); vi.unstubAllGlobals(); });

describe("VideoStudio real compatibility prototype lifecycle", () => {
  it("checks each package against its own model duration band while another run stays active", async () => {
    const network = vi.fn(async () => { throw new Error("Unexpected paid/network path"); });
    vi.stubGlobal("fetch", network);
    const readyA = deferred(), finishA = deferred();
    const events: Array<{ kind: string; projectId: string; payload?: Record<string, unknown> }> = [];
    runtime.create.mockImplementation(async (id: string) => {
      if (id === "A") { readyA.resolve(); await finishA.promise; return { success: true, stages: {} }; }
      return { success: true, stages: { productionEngine: { shots: [
        { shotId: "SC00", sceneType: "opening", duration: 5 }, { shotId: "B25", duration: 25 },
      ] } } };
    });
    const start = (id: string, max: number) => new VideoStudio({
      llm: new WorkloomLLMEngine({ baseUrl: "https://example.invalid", apiKey: "test-only", model: "deepseek-flash" }),
      workDir: "/unused/compat-duration-band", onApproval: async () => ({ approved: true }),
      durationPolicy: { minSingleShotSeconds: 4, maxSingleShotSeconds: max },
      log: () => undefined, onEvent: (event) => { events.push(event); },
    }).runPreproduction({ projectId: `project-${id}`, intent: id });
    const a = start("A", 10);
    try {
      await readyA.promise;
      expect((await start("B", 30)).success).toBe(true);
      expect(events.find((event) => event.projectId === "project-B" && event.kind === "pipeline.duration.package_check")?.payload)
        .toMatchObject({ pass: true, issues: [], shots: 2, totalSeconds: 30 });
      expect(network).not.toHaveBeenCalled();
    } finally { finishA.resolve(); await a; }
  });

  it("preserves duration, opening, varied-length and target-total package checks", async () => {
    const events: Array<{ kind: string; payload?: Record<string, unknown> }> = [];
    const cases = [
      { id: "long", durations: [5, 35], opening: true, expected: "越出蓝图时长带[4-30]" },
      { id: "short", durations: [2, 28], opening: true, expected: "越出蓝图时长带[4-30]" },
      { id: "opening", durations: [5, 25], opening: false, expected: "作品缺片头镜头" },
      { id: "same", durations: [10, 10, 10], opening: true, expected: "全部3个镜头时长相同" },
      { id: "total", durations: [5, 25], opening: true, expected: "与目标20s偏差超过" },
    ];
    for (const item of cases) {
      runtime.create.mockImplementation(async () => {
        if (item.id === "total") engine._normalizeDurations.call({}, [{ shotId: "X1", duration: 10 }, { shotId: "X2", duration: 10 }], 20);
        return { success: true, stages: { productionEngine: { shots: item.durations.map((duration, index) => ({
          shotId: item.opening && index === 0 ? "SC00" : `S${index + 1}`,
          sceneType: item.opening && index === 0 ? "opening" : "content", duration,
        })) } } };
      });
      events.length = 0;
      await new VideoStudio({
        llm: new WorkloomLLMEngine({ baseUrl: "https://example.invalid", apiKey: "test-only", model: "deepseek-flash" }),
        workDir: "/unused/package-invariants", onApproval: async () => ({ approved: true }),
        durationPolicy: { minSingleShotSeconds: 4, maxSingleShotSeconds: 30 }, log: () => undefined,
        onEvent: (event) => { events.push(event); },
      }).runPreproduction({ projectId: item.id, intent: item.id });
      const check = events.find((event) => event.kind === "pipeline.duration.package_check")?.payload;
      expect(check?.pass).toBe(false);
      expect((check?.issues as string[]).some((issue) => issue.includes(item.expected))).toBe(true);
    }
  });

  it.each(["A", "B"] as const)("keeps all shared patches when %s finishes first and restores originals last", async (first) => {
    const network = vi.fn(async () => { throw new Error("Unexpected paid/network path"); });
    vi.stubGlobal("fetch", network);
    const before = snapshot(), ready = { A: deferred(), B: deferred() }, finish = { A: deferred(), B: deferred() };
    runtime.create.mockImplementation(async (id: "A" | "B") => {
      ready[id].resolve(); await finish[id].promise;
      return { success: true, stages: {} };
    });
    const start = (id: "A" | "B") => new VideoStudio({
      llm: new WorkloomLLMEngine({ baseUrl: "https://example.invalid", apiKey: "test-only", model: "deepseek-flash" }),
      workDir: "/unused/compat-lifecycle", onApproval: async () => ({ approved: true }), log: () => undefined,
    }).runPreproduction({ projectId: `project-${id}`, intent: id });
    const a = start("A"), b = start("B");
    try {
      await Promise.all([ready.A.promise, ready.B.promise]);
      const during = snapshot();
      during.forEach((method, index) => expect(method).not.toBe(before[index]));
      finish[first].resolve(); await (first === "A" ? a : b);
      expect(snapshot()).toEqual(during);
      const second = first === "A" ? "B" : "A";
      finish[second].resolve(); await (second === "A" ? a : b);
      expect(snapshot()).toEqual(before);
      expect(listSharedBridges()).toEqual([]);
      expect(network).not.toHaveBeenCalled();
    } finally {
      finish.A.resolve(); finish.B.resolve();
      await Promise.allSettled([a, b]);
    }
  });
});

describe("HappyWan narrative duration in the real Studio projection scope", () => {
  const productionRequirements = { resolution: "480p", frameRate: 24, subtitleMode: "none",
    nativeAudio: true, openWithCover: false, titleCard: false, durationToleranceFrames: 1 };
  const brief = { videoModelId: "happywan", aspectRatio: "16:9", duration: 30, productionRequirements };
  const silent = { brief: { ...brief, productionRequirements: { ...productionRequirements, speechPolicy: "none" } } };
  const run = async (id: string, metadata: Record<string, unknown>, durationPolicy?: { minSingleShotSeconds?: number; maxSingleShotSeconds?: number }) => {
    const events: Array<{ kind: string; payload?: Record<string, unknown> }> = [], log: string[] = [];
    await new VideoStudio({
      llm: new WorkloomLLMEngine({ baseUrl: "https://example.invalid", apiKey: "test-only", model: "deepseek-flash" }),
      workDir: "/unused/happywan-duration", onApproval: async () => ({ approved: true }), durationPolicy,
      log: line => { log.push(line); }, onEvent: event => { events.push(event); },
    }).runPreproduction({ projectId: id, intent: id, metadata });
    return { log, projections: events.filter(e => e.kind === "pipeline.duration.projected").map(e => e.payload),
      check: events.find(e => e.kind === "pipeline.duration.package_check")?.payload };
  };

  it("isolates title-free sub-checkpoints and leaves ordinary retries unchanged", async () => {
    runtime.create.mockResolvedValue({ success: true, stages: {} });
    await Promise.all([run("same", silent), run("same", { brief }), run("same", {})]);
    const configs = runtime.config.mock.calls.map(([input]) => input.productionEngine.agentConfig);
    const base = "/unused/happywan-duration/checkpoints/same";
    expect(configs).toHaveLength(3);
    expect(configs.filter(item => item.enableResume)).toMatchObject([{ checkpointDir: base }]);
    const fresh = configs.filter(item => !item.enableResume);
    expect(new Set(fresh.map(item => item.checkpointDir)).size).toBe(2);
    for (const item of fresh) expect(dirname(item.checkpointDir)).toBe(base);
  });

  it.each(["happywan", "default"])("retains authored timing across four native stages while %s starts first", async first => {
    const ready = deferred(), finish = deferred();
    const generator = require(resolve(root, vendor, "engines/script-engine/core/script-generator.js")).ScriptGenerator.prototype;
    const managerModule = require(resolve(root, vendor, "engines/duration-constraint/duration-constraint-manager.js"));
    const plan = [2, 3, 5, 4, 8, 3, 5];
    const observed = new Map<string, number[]>();
    runtime.create.mockImplementation(async (id: string) => {
      if (id === first) { ready.resolve(); await finish.promise; }
      const scenes = plan.map((duration, index) => ({
        shotId: "SC-" + index, sceneType: index ? "content" : "opening", timing: { duration }
      }));
      generator._enforceTargetDuration.call({}, { structure: { scenes } }, 30);
      new managerModule.DurationConstraintManager().constrain(scenes, { targetDuration: 30 });
      engine._normalizeDurations.call({}, scenes, 30);
      const shots = await phase._checkDialogueTiming.call({ log: vi.fn() }, scenes, { config: { target_duration: 30 } });
      observed.set(id, shots.map((s: {duration: number}) => s.duration));
      expect(shots.at(-1).timing.end).toBe(30);
      return { success: true, stages: { productionEngine: { shots } } };
    });
    const start = (id: string) => run(id, id === "happywan" ? silent : {});
    const second = first === "happywan" ? "default" : "happywan";
    const active = start(first);
    await ready.promise;
    const other = await start(second).finally(finish.resolve);
    const prior = await active;
    const wan = first === "happywan" ? prior : other, standard = first === "default" ? prior : other;
    expect(observed.get("default")).toEqual([4, 4, 4, 4, 6, 4, 4]);
    expect(observed.get("happywan")).toEqual(plan);
    expect(wan.log.some(line => line.includes("2–45s") && line.includes("happywan"))).toBe(true);
    expect(wan.projections).toHaveLength(4);
    for (const step of wan.projections) {
      expect(step).toMatchObject({ modelId: "happywan", minShotSeconds: 2, maxShotSeconds: 45, totalSeconds: 30,
        shotDurations: plan.map((seconds, index) => ({ shotId: "SC-" + index, planSeconds: seconds, seconds, voiceFloorSeconds: 0 })) });
    }
    expect(standard.projections[0]).toMatchObject({ modelId: "doubao-seedance-2-5", minShotSeconds: 4, maxShotSeconds: 30 });
    for (const entry of [wan, standard]) expect(entry.check).toMatchObject({ pass: true, issues: [], shots: 7, totalSeconds: 30 });
    expect(listSharedBridges()).toEqual([]);
  });

  it("preserves both inclusive limits, handles changed input and honors narrower policy without a speech declaration", async () => {
    const check = async (plan: number[], min = 2, max = 45) => {
      const shots = plan.map((duration, i) => ({ shotId: "SC0" + i, duration }));
      const duration = plan.reduce((a, b) => a + b, 0);
      runtime.create.mockImplementation(async () => {
        engine._normalizeDurations.call({}, shots, duration);
        return { success: true, stages: { productionEngine: { shots } } };
      });
      const receipt = await run("wan", { brief: { ...brief, duration } },
        min === 2 && max === 45 ? undefined : { minSingleShotSeconds: min, maxSingleShotSeconds: max });
      expect(receipt.check).toMatchObject({ pass: true, totalSeconds: duration });
      return shots.map(s => s.duration);
    };
    expect(await check([2, 45])).toEqual([2, 45]);
    expect(await check([3, 7, 2, 9, 6, 3])).toEqual([3, 7, 2, 9, 6, 3]);
    expect(await check([1, 46])).toEqual([2, 45]);
    expect(await check([2, 28], 4, 26)).toEqual([4, 26]);
  });

  it("passes the verified narrative scene plan to the writer and traces split shots after native adaptation", async () => {
    const generator = require(resolve(root, vendor, "engines/script-engine/core/script-generator.js")).ScriptGenerator.prototype;
    const source = [
      { id: "opening", duration: 3, purpose: "抛出悬念", actions: [{ description: "水面浮出一枚铜环" }] },
      { id: "scene-1", duration: 20, purpose: "发现退潮", actions: [{ description: "水位缓慢降低" }, { description: "礁石在水面显露" }] },
      { id: "ending", duration: 7, purpose: "留白", actions: [{ description: "铜环滚进石缝" }] },
    ];
    runtime.requirements.mockReturnValue({ _workloomRequirementContract: { scenes: source } });
    const prompts = new Map<string, string>();
    runtime.create.mockImplementation(async (id: string) => {
      const prompt = generator._buildGenerationPrompt.call(generator,
        { metadata: { target_duration: 30 }, parsed: {}, constraints: {} }, { structure: { acts: [] } });
      prompts.set(id, prompt);
      if (id === "ordinary") return { success: true, stages: {} };
      const scenes = [3, 8, 11, undefined].map((duration, i) => ({
        scene_id: "SC" + i, source_scene_id: ["opening", "scene-1", "scene-1", "ending"][i], timing: { duration },
      }));
      generator._enforceTargetDuration.call({}, { structure: { scenes } }, 30);
      const shots = scenes.map(({ scene_id, timing }) => ({ shotId: scene_id, duration: timing.duration }));
      engine._normalizeDurations.call({}, shots, 30);
      return { success: true, stages: { productionEngine: { shots } } };
    });
    const [wan] = await Promise.all([run("wan", silent), run("ordinary", {})]);
    expect(prompts.get("wan")).toContain("source_scene_id");
    expect(prompts.get("wan")).toContain("礁石在水面显露");
    expect(prompts.get("wan")).toContain("2–45");
    expect(prompts.get("wan")).not.toContain("建议 5-7");
    expect(prompts.get("ordinary")).not.toContain("source_scene_id");
    expect(wan.projections).toHaveLength(2);
    for (const event of wan.projections) {
      expect(event?.shotDurations).toMatchObject([
        { shotId: "SC0", sourceSceneId: "opening", sourceSeconds: 3, seconds: 3 },
        { shotId: "SC1", sourceSceneId: "scene-1", sourceSeconds: 20, sourceActionCount: 2, seconds: 8 },
        { shotId: "SC2", sourceSceneId: "scene-1", sourceSeconds: 20, seconds: 12 },
        { shotId: "SC3", sourceSceneId: "ending", sourceSeconds: 7, seconds: 7 },
      ]);
      expect(JSON.stringify(event)).not.toContain("礁石");
    }
    expect((wan.projections[0]?.shotDurations as Array<Record<string, unknown>>)[3]?.planSource).toBe("source-scene");
  });

  it("keeps the speech floor active for HappyWan when speech is allowed", async () => {
    const shots = [{ shotId: "SC00", duration: 2, dialogue: "全速转向立即准备返航" }, { shotId: "SC01", duration: 28 }];
    runtime.create.mockImplementation(async () => {
      engine._normalizeDurations.call({}, shots, 30);
      return { success: true, stages: { productionEngine: { shots } } };
    });
    const result = await run("spoken", { brief });
    const floor = computeVoiceFloor(shots[0]!).seconds;
    expect(floor).toBeGreaterThan(2);
    expect(shots[0]!.duration).toBeGreaterThanOrEqual(floor);
    expect(result.projections[0]).toMatchObject({ modelId: "happywan", raised: ["SC00"] });
  });

  it("rejects a conflicting model or missing profile before the first native call", async () => {
    await expect(run("conflict", { brief, modelId: "doubao-seedance-2-5" })).rejects.toThrow("PRD_PROFILE_INVALID");
    await expect(run("missing", { brief: { videoModelId: "happywan" } })).rejects.toThrow("PRD_PROFILE_INVALID");
    expect(runtime.create).not.toHaveBeenCalled();
  });

  it.each([{ minSingleShotSeconds: 1 }, { maxSingleShotSeconds: 46 }, { minSingleShotSeconds: 3.5 },
    { minSingleShotSeconds: 5, maxSingleShotSeconds: 4 }])("rejects an invalid HappyWan override %j", async policy => {
    await expect(run("invalid", { brief }, policy)).rejects.toThrow("DURATION_POLICY_INVALID");
    expect(runtime.create).not.toHaveBeenCalled();
    expect(listSharedBridges()).toEqual([]);
  });
});

describe("explicit narrative speech policy", () => {
  const silent = { brief: { duration: 30, videoModelId: "happywan", aspectRatio: "16:9", platform: "通用",
    productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "none", speechPolicy: "none",
      nativeAudio: true, openWithCover: false, titleCard: false, durationToleranceFrames: 1, coverIntroSeconds: 0 } } };
  const start = (metadata: Record<string, unknown> = silent, id = "silent") => new VideoStudio({
    llm: new WorkloomLLMEngine({ baseUrl: "https://example.invalid", apiKey: "test-only", model: "deepseek-flash" }),
    workDir: "/unused/no-speech", onApproval: async () => ({ approved: true }), log: () => undefined,
  }).runPreproduction({ projectId: id, intent: id, metadata });
  const shots = () => [4, 4, 5, 8, 4, 5].map((duration, index) => ({
    shotId: `SC-${index + 1}`, duration,
    dialogue: ["无对白（本片无人物出场，仅原生环境音与机械拟音）", "无（本镜无人物，无对白）。"][index] ?? "无对白",
    dialogueBlocks: [], fields: { dialogue: "无对白", audio: "雨点击打金属；无配乐" },
  }));
  const timeShots = (items: unknown[]) => phase._checkDialogueTiming.call({ log: vi.fn() }, items, { config: { target_duration: 30 } });
  it("preserves all six lengths and original negative declarations without charging voice time", async () => {
    const items = shots(), before = structuredClone(items);
    runtime.create.mockImplementation(async () => {
      await timeShots(items);
      return { success: true, stages: {} };
    });
    await start();
    expect(items.map(({ duration }) => duration)).toEqual([4, 4, 5, 8, 4, 5]);
    expect(items.map(({ dialogue }) => dialogue)).toEqual(before.map(({ dialogue }) => dialogue));
  });

  it("does not impose a 32-second spoken minimum on six silent shots targeting 30 seconds", async () => {
    const items = shots();
    for (const index of [2, 3, 4]) items[index]!.dialogue = items[1]!.dialogue;
    const legacyMinimum = items.reduce((sum, item) => sum + Math.max(4, computeVoiceFloor(item).seconds), 0);
    expect(legacyMinimum).toBe(32);
    runtime.create.mockImplementation(async () => {
      await timeShots(items);
      return { success: true, stages: {} };
    });
    await start();
    expect(items.map(item => item.duration)).toEqual([4, 4, 5, 8, 4, 5]);
  });

  it("rejects an incomplete or invalid declaration before a native call", async () => {
    await expect(start({ brief: { productionRequirements: { speechPolicy: "none" } } })).rejects.toThrow("PRD_PROFILE_INVALID");
    const invalid = structuredClone(silent);
    invalid.brief.productionRequirements.speechPolicy = "mute";
    await expect(start(invalid)).rejects.toThrow("PRD_PROFILE_INVALID");
    expect(runtime.create).not.toHaveBeenCalled();
  });

  it.each([
    { dialogue: "无对白（本片无人物出场，仅原生环境音与机械拟音，旁白：返航）" },
    { dialogue: "无对白", fields: { voiceOver: "回港" } },
    { dialogue: "无对白", dialogueBlocks: [{ text: "回港" }] },
    { dialogue: "无对白", fields: { audio: "人声对话清晰可辨，雨点击打金属；无配乐" } },
  ])("stops contradictions before timing can adjust or shorten them (%j)", async (conflict) => {
    const items = shots().map((shot, i) => ({ ...shot, ...(i ? { dialogue: "无对白" } : conflict) }));
    const before = structuredClone(items);
    runtime.create.mockImplementation(async () => {
      await timeShots(items);
      return { success: true, stages: {} };
    });
    await expect(start()).rejects.toThrow("PRD_SPEECH_CONFLICT");
    expect(items).toEqual(before);
  });

  it("keeps the spoken hard floor for ordinary runs", async () => {
    runtime.create.mockImplementation(async () => {
      await timeShots(shots().map(row => ({ ...row, dialogue: "我们要在涨潮之前赶回港口。".repeat(5) })));
      return { success: true, stages: {} };
    });
    await expect(start({})).rejects.toThrow("voice-floor-exceeds-target");
  });

  it("keeps the native audio and dialogue checks active inside simultaneous silent and ordinary runs", async () => {
    const network = vi.fn(async () => { throw new Error("Unexpected paid/network path"); });
    vi.stubGlobal("fetch", network);
    const ready = deferred(), finish = deferred();
    const agent = new fusion.constructor({});
    const originalChecker = agent.consistencyChecker;
    const originalSystem = agent._getSystemPrompt;
    const audio = "雨点击打金属；无配乐；背景音乐渐强；低频引擎声";
    const receipts = new Map<string, Record<string, string>>();
    agent._callLLM = undefined;
    agent.process = async function (input: Array<Record<string, unknown>>) {
      const shot = input[0]!, id = String(shot.shotId);
      const fields = { dialogue: id === "silent" ? "无对白" : "准备返航。",
        audio: id === "silent" ? audio + "，音乐渐入，雨打舷窗；无配乐，BGM渐强" : audio };
      const system = this._getSystemPrompt();
      const batch = this._buildBatchPrompt(input, "16:9", [], {});
      const fill = this._buildFillPrompt(shot, ["dialogue", "audio"], {}, "16:9", []);
      const semantic = this._semanticPass._buildPrompt("【音频】实际雨声", shot);
      const check = this.consistencyChecker._checkDialogueAudio(fields);
      if (check.length) Object.assign(fields, check[0].fix(fields));
      const expanded = { ...fields };
      const prompt = this._assembleStandardPrompt(shot, fields, "16:9");
      receipts.set(id, { system, batch, fill, semantic, prompt, audio: fields.audio });
      return { shots: [{ ...shot, ...expanded, fields, prompt }] };
    };
    runtime.create.mockImplementation(async (id: string) => {
      if (id === "silent") { ready.resolve(); await finish.promise; }
      const output = await phase.execute.call({
        agents: { promptFusion: agent }, budgetRemaining: () => 90000, checkBudget: () => true,
        cloneShots: structuredClone, mergeShots: (_base: unknown, next: unknown) => next,
        _checkDialogueTiming: phase._checkDialogueTiming, saveCheckpoint: vi.fn(), log: vi.fn(),
      }, { result: {}, shots: [{ shotId: id, duration: 5 }], adaptedBlueprint: { targetDuration: 5 } });
      if (id === "silent") expect(output.shots[0].audio).toBe(output.shots[0].fields.audio);
      return { success: true, stages: {} };
    });
    const first = start();
    try {
      await ready.promise;
      await start({}, "spoken");
    } finally { finish.resolve(); await first; }
    const yes = receipts.get("spoken")!, no = receipts.get("silent")!;
    expect(yes.audio).toContain("人声对话清晰可辨");
    expect(yes.system).toContain("角色台词");
    for (const text of [no.system, no.batch, no.fill, no.semantic]) expect(text).toContain("禁止可辨识人声");
    expect(no.system).not.toContain("音乐风格+BPM");
    expect(no.fill).not.toContain("环境音/配乐");
    for (const text of [no.prompt, no.audio]) {
      expect(text).toContain("雨点击打金属");
      expect(text).toContain("低频引擎声");
      expect(text).toContain("无配乐");
      expect(text).toContain("雨打舷窗");
      expect(text).not.toMatch(/人声对话清晰可辨|台词人声|背景音乐渐强|音乐渐入|BGM渐强/u);
    }
    expect(no.prompt).toContain("禁止可辨识人声");
    expect(agent.consistencyChecker).toBe(originalChecker);
    expect(agent._getSystemPrompt).toBe(originalSystem);
    expect(network).not.toHaveBeenCalled();
    expect(listSharedBridges()).toEqual([]);
  });
});
