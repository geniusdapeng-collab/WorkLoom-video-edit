import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "tsx/cjs/api";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAiCompatibleProvider, resetCircuit, type EventSink } from "@workloom/base/model-router";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { promptFieldPolicy, SHOT_FIELD_SCHEMA_V2, type PromptModelCapabilities } from "./prompt-contract.js";
import { compilePromptShot } from "./prompt-compiler.js";
import { bindCinematicPlan, planCinematicSkills, readCinematicDirectives } from "./cinematic-skill-policy.js";
import { verifiedCinematicRegistry } from "./vendor-compat.js";
import { writeTimedPrompts } from "./happywan-timed-writing.js";
import { VideoStudio, type StudioConfig } from "./studio.js";

type Row = Record<string, unknown>;
const scene = "video.preproduction.plan";
let root: string;
const id = "TEST-1";
const definitions = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields;

function draft(shotId = "开场-a", duration = 4) {
  const fields: Row = Object.fromEntries(definitions.map(d => [d.key, d.label + "原文"]));
  Object.assign(fields, { constraint: "16:9画幅，480p分辨率，24fps，MP4格式", portraits: "无角色出场，不适用",
    character: "无人物出场，灯罩为黄铜。", costume: "无角色出场，不适用", makeup: "无角色出场，不适用",
    dialogue: "无台词", negative: "no people, no text, no music" });
  return { shotId, duration, sceneType: "opening", fields, prompt: "镜头初稿", action: "初稿", characterRef: "灯罩: PENDING_GENERATION" };
}
function answer(shotId = "开场-a", duration = 4) {
  const direct = definitions.filter(d => !["constraint", "portraits", "costume", "makeup", "dialogue", "negative",
    "action", "camera_movement", "timeline"].includes(d.key));
  return { shotId, ...Object.fromEntries(direct.map(d => [d.key, d.label + "内容"])), character: "无人物出场，灯罩为黄铜。",
    beats: [{ endSec: 1.5, action: "铜罩抬起", camera: "低位缓推" }, { endSec: duration, action: "暖光照亮石壁", camera: "减速落幅" }] };
}
function engineFor(...answers: unknown[]) {
  const fetchImpl = vi.fn<typeof fetch>();
  for (const [i, data] of answers.entries()) fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({
    id: "test-" + i, object: "chat.completion", model: "deepseek-flash",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant",
      content: typeof data === "string" ? data : JSON.stringify(data) } }],
    usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90, completion_tokens_details: { reasoning_tokens: 20 } },
  })));
  const transport = { baseUrl: "https://provider.invalid", apiKey: "offline", fetchImpl };
  const provider = new OpenAiCompatibleProvider("deepseek-flash", transport);
  const sink: EventSink = { recordModelTrace: async () => undefined, recordDegradation: async () => undefined,
    recordCircuitBreak: async () => undefined };
  const router = { providers: new Map([[provider.modelId, provider]]), sink, scene, forceModel: "deepseek-flash" };
  return { engine: new WorkloomLLMEngine({ ...transport, model: "deepseek-flash", router }), fetchImpl };
}
function metadata(duration = 4) {
  return { pipelineRoute: { kind: "narrative" }, builtinCharacterSelection: { mode: "none" }, characters: [],
    brief: { videoModelId: "happywan", duration, character: "none", aspectRatio: "16:9", description: "灯光亮起", requirements: "无配乐",
      productionRequirements: { speechPolicy: "none", titleCard: false, nativeAudio: true, resolution: "480p", frameRate: 24 } } };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "timed-test-"));
  vi.stubEnv("WORKLOOM_HAPPYWAN_TIMED_PROJECT", id);
  vi.stubEnv("PROMPT_CONTRACT_V2", "enforce");
});
afterEach(() => {
  resetCircuit(scene);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("HappyWan timed pre-G6 writing", () => {
  it.each([[6, "六秒三段递进，先松后紧。"], [6, "6秒3段递进"], [10, "十秒三段舒展"], [25, "二十五秒三段舒展"],
    [45, "四十五秒三段递进"]] as const)("retains a matching %s second pacing summary %s", async (seconds, pacing) => {
    const source = [draft("A", seconds)], a = answer("A", seconds);
    a.beats.splice(1, 0, { endSec: 3, action: "浪花翻起", camera: "平视" });
    const { engine } = engineFor({ ...a, pacing });
    await writeTimedPrompts(source, metadata(seconds), id, root, engine);
    expect(source[0]!.fields.pacing).toEqual(pacing);
    expect(source[0]!.duration).toBe(seconds);
    expect(source[0]!.fields.timeline).toContain("T00:03-00:" + String(seconds).padStart(2, "0"));
  });
  it.each(["六秒三段递进", "四秒一段略快", "四秒二段再等三秒", "前四秒二段舒展", "04秒两段平静",
    "四秒两段", "四秒两段【紧迫】", "四秒两段转到00:04", "四秒二段" + "紧".repeat(260)])(
    "rejects conflicting or ambiguous pacing summaries %s", async pacing => {
      const { engine } = engineFor({ ...answer(), pacing });
      await expect(writeTimedPrompts([draft()], metadata(), id, root, engine)).rejects.toThrow("TEXT_pacing");
    });
  it("a matching verbal total never excuses a conflicting beat boundary", async () => {
    const { engine } = engineFor({ ...answer("开场-a", 3), pacing: "四秒两段紧迫" });
    await expect(writeTimedPrompts([draft()], metadata(), id, root, engine)).rejects.toThrow("DURATION");
  });
  it.each(["无人物面部入画", "面部无阴影明亮清晰", "人脸带有高光"])(
    "separates old exposure and competing camera notes from new directions %s", async legacy => {
      const s = draft();
      Object.assign(s.fields, { bright_constraint: legacy, camera_movement: "T00:10-00:14 后拉",
        timeline: "T00:00-00:05 推近", consistency: "物件不得转动", action: "灯罩转动一周" });
      const original = structuredClone(s);
      const { engine } = engineFor({ ...answer(), bright_constraint: "黄铜轮廓明亮，暗部层次清晰可见" });
      await writeTimedPrompts([s], metadata(), id, root, engine);
      const dir = join(root, "timed-writing");
      const files = join(dir, readdirSync(dir)[0]!);
      const { request } = JSON.parse(readFileSync(join(files, "0.json"), "utf8"));
      expect(request).not.toContain(legacy);
      expect(request).not.toMatch(/T00:|物件不得转动/u);
      expect(request).toContain("灯罩转动一周");
      expect(request).toContain("no people, no text, no music");
      expect(JSON.parse(readFileSync(join(files, "source.json"), "utf8")).prompts[0]).toEqual(original);
      expect(s).toEqual(original);
    });
  it.each(["无人物面部入画", "面部无阴影明亮清晰", "人脸带有高光"])(
    "never edits a new exposure field to pass enforcement %s", async bright_constraint => {
      const prompts = [draft()], old = structuredClone(prompts);
      const { engine } = engineFor({ ...answer(), bright_constraint });
      await expect(writeTimedPrompts(prompts, metadata(), id, root, engine)).rejects.toThrow("TEXT_bright_constraint");
      expect(prompts).toEqual(old);
    });
  it("keeps the draft, all six locked fields and each cut, including non-ASCII IDs and a pending object", async () => {
    const prompts = [draft(), draft("第二镜", 6)], before = structuredClone(prompts);
    const { engine, fetchImpl } = engineFor(answer(), answer("第二镜", 6));
    await writeTimedPrompts(prompts, metadata(10), id, root, engine);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const dir = join(root, "timed-writing");
    const files = join(dir, readdirSync(dir)[0]!);
    expect(JSON.parse(readFileSync(join(files, "source.json"), "utf8")).prompts).toEqual(before);
    expect(JSON.parse(readFileSync(join(files, "candidate.json"), "utf8"))).toEqual(prompts);
    expect(JSON.parse(readFileSync(join(files, "1.json"), "utf8")).usage).toEqual({ promptTokens: 50, completionTokens: 40 });
    const model: PromptModelCapabilities = { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "test",
      modes: ["t2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"], resolutions: ["480p"], cameraFixedSupported: false,
      maxReferenceImages: 0, maxPromptChars: 25000 };
    for (const [i, shot] of prompts.entries()) {
      expect(shot.shotId).toBe(before[i]!.shotId);
      expect(shot.duration).toBe(before[i]!.duration);
      expect(shot.action).toEqual(shot.fields.action);
      expect(shot.fields.camera_movement).toBe("T00:00-00:01.5 低位缓推；T00:01.5-00:0" + shot.duration + " 减速落幅");
      expect(shot.fields.timeline).toBe("T00:00-00:01.5 铜罩抬起；T00:01.5-00:0" + shot.duration + " 暖光照亮石壁");
      expect(shot.prompt.split("\n")).toHaveLength(25);
      for (const key of ["constraint", "portraits", "costume", "makeup", "dialogue", "negative"]) {
        expect(shot.fields[key]).toBe(before[i]!.fields[key]);
      }
      expect(compilePromptShot(shot, { model, titleCard: false, assets: [],
        delivery: { aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true } }).hardErrors).toEqual([]);
    }
  });
  it.each(["project", "shadow", "marketing", "cast", "audio", "title", "fps", "speech"])("no calls outside approved scope %s", async mode => {
    const m = metadata(), req = m.brief.productionRequirements;
    if (mode === "project") vi.stubEnv("WORKLOOM_HAPPYWAN_TIMED_PROJECT", "other");
    if (mode === "shadow") vi.stubEnv("PROMPT_CONTRACT_V2", "shadow");
    if (mode === "marketing") m.pipelineRoute.kind = mode;
    if (mode === "cast") m.builtinCharacterSelection.mode = "manual";
    if (mode === "audio") req.nativeAudio = false;
    if (mode === "title") req.titleCard = true;
    if (mode === "fps") req.frameRate = 30;
    if (mode === "speech") req.speechPolicy = "required";
    const { engine, fetchImpl } = engineFor();
    await writeTimedPrompts([draft()], m, id, root, engine);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });
  it.each([{ portraitBindings: [{ mode: "studio" }] }, { referenceImageUrls: ["asset"] }, { characterRef: "image://x" },
    { duration: 1 }, { duration: 46 }, { duration: 2.5 }, { degraded: true }, { dialogueText: "喂" }, { title_content: "片名" },
    { fields: { portraits: "image://img.jpg" } }, { duration: 5 }])("validates all inputs before spend %o", async patch => {
    const { engine, fetchImpl } = engineFor();
    await expect(writeTimedPrompts([draft(), { ...draft("B"), ...patch }], metadata(8), id, root, engine)).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([0, 1.25, -1, 4, 4.5, 9, "1", null])("rejects non-monotone or imprecise boundaries %s", async endSec => {
    const a = answer();
    Object.assign(a.beats[0]!, { endSec });
    await expect(writeTimedPrompts([draft()], metadata(), id, root, engineFor(a).engine)).rejects.toThrow("SPAN");
  });
  it.each(["前十秒", "2s", "00:03", "20 秒", "面部明亮", "【时间轴】", "2fps", "   ", "人脸", "眼神", "x".repeat(261)])(
    "rejects independent timing or actor instructions %s", async text => {
      const a = answer();
      a.beats[1]!.camera = text;
      await expect(writeTimedPrompts([draft()], metadata(), id, root, engineFor(a).engine)).rejects.toThrow("BEAT");
    });
  it.each(["wrong-id", "duration", "empty", "six", "extra", "missing", "duplicate", "raw", "actor"])(
    "aborts without installing a partial result or dispatching another call %s", async variant => {
      const prompts = [draft(), draft("B"), draft("C")], copy = structuredClone(prompts);
      const b: Row = answer("B");
      if (variant === "duration") Object.assign(b, answer("B", 3));
      if (variant === "empty") b.beats = [];
      if (variant === "six") b.beats = Array(6).fill(answer().beats[0]);
      if (variant === "extra") b.dialogue = "偷换";
      if (variant === "missing") delete b.scene;
      if (variant === "wrong-id") b.shotId = "A";
      if (variant === "actor") b.character = "演员出场";
      const json = JSON.stringify(b);
      const { engine, fetchImpl } = engineFor(answer(), variant === "duplicate" ? '{"shotId":"A",' + json.slice(1) : variant === "raw" ? "{}..." : b);
      await expect(writeTimedPrompts(prompts, metadata(12), id, root, engine)).rejects.toThrow("HAPPYWAN_TIMED_");
      expect(prompts).toEqual(copy);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
  it.each(["reference_image_urls", "referenceImages", "portrait_bindings", "portrait_path", "portraitPaths",
    "_workloomBoundCharacters", "first_frame_url", "character_ref", "lastFrameUrl", "image_url"])(
    "rejects top-level and nested reference aliases before using the model %s", async key => {
      const { engine, fetchImpl } = engineFor();
      for (const location of ["shot", "fields", "brief"]) {
        const s = draft(), m = metadata();
        Object.assign(location === "shot" ? s : location === "brief" ? m.brief : s.fields, { [key]: ["private.png"] });
        await expect(writeTimedPrompts([s], m, id, root, engine)).rejects.toThrow("HAPPYWAN_TIMED_");
      }
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  it.each(["hasPerson", "noCharacters", "selection", "nested", "flat", "asset", "undeclared", "reference", "brief", "bound"])(
    "detects conflicting metadata or draft %s before sending data", async conflict => {
      const { engine, fetchImpl } = engineFor();
      const s = draft(), m = metadata();
      if (conflict === "hasPerson") Object.assign(m, { hasPerson: true });
      if (conflict === "noCharacters") Object.assign(m, { noCharacters: false });
      if (conflict === "selection") Object.assign(m.builtinCharacterSelection, { characters: [{}] });
      if (conflict === "flat") Object.assign(s, { character: "演员" });
      if (conflict === "nested") s.fields.character = "无人物出场，演员推门";
      if (conflict === "asset") Object.assign(s, { portraitBindings: [{ mode: "text", source: "文字定妆：画面", file: "img.png" }] });
      if (conflict === "bound") Object.assign(s, { portraitBindings: [{ mode: "text", source: "文字定妆：黄铜",
        description: { reference_images: ["private.png"] } }] });
      if (conflict === "undeclared") s.fields.hidden = "extra";
      if (conflict === "reference") s.fields.scene = "构图参照 image://x";
      if (conflict === "brief") m.brief.description = "参照 https://example.invalid/asset";
      await expect(writeTimedPrompts([s], m, id, root, engine)).rejects.toThrow("HAPPYWAN_TIMED_");
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(readdirSync(root)).toEqual([]);
    });
  it("accepts a text-only native prop with a matching negative cast declaration", async () => {
    const { engine, fetchImpl } = engineFor(answer());
    const s = Object.assign(draft(), { character: "无人物出场，灯罩为黄铜。", portraitBindings: [
      { character: "灯罩", mode: "text", source: "文字定妆：黄铜", description: { reference_images: [] } }] });
    await writeTimedPrompts([s], metadata(), id, root, engine);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("keeps native sentence punctuation in the source while requiring a fresh timed subject", async () => {
    const character = "无人物出场。画面主体是一朵红荷。";
    const s = Object.assign(draft(), { character });
    s.fields.character = character;
    const before = structuredClone(s);
    const { engine, fetchImpl } = engineFor(answer());
    await writeTimedPrompts([s], metadata(), id, root, engine);
    const dir = join(root, "timed-writing");
    const source = join(dir, readdirSync(dir)[0]!, "source.json");
    expect(JSON.parse(readFileSync(source, "utf8")).prompts[0]).toEqual(before);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(s).toEqual(before);
    await expect(writeTimedPrompts([s], metadata(), id, root, engineFor({ ...answer(), character }).engine))
      .rejects.toThrow("HAPPYWAN_TIMED_SUBJECT");
  });
  it.each(["无人物出场。演员走近", "无人物出场。image://a", "无人物出场。", "无人物出场。人物入镜", "灯罩为黄铜"])(
    "keeps conflicting or undeclared aliases out of the draft %s", async character => {
      const { engine, fetchImpl } = engineFor();
      const s = Object.assign(draft(), { character });
      await expect(writeTimedPrompts([s], metadata(), id, root, engine)).rejects.toThrow("HAPPYWAN_TIMED_ASSET");
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  it.each([["缓慢前推", "push"], ["沿轴线拉远", "pull"], ["固定机位", "static"]])(
    "hands the selected %s operation to the timed writer", async (camera_movement, expected) => {
      const s = draft();
      const fields = { action: "微风掠过，光线透过玻璃，水面倒影被涟漪推开，波纹逐层向外扩散。", camera_movement };
      const { router } = verifiedCinematicRegistry();
      const plan = (await planCinematicSkills([{ shotId: s.shotId, fields, mood: "静谧" }],
        { genre: "documentary" }, router, { noCast: true })).get(s.shotId)!;
      expect(plan.directives.some(d => d.kind === "camera" || d.kind === "geometry")).toBe(true);
      const shot = bindCinematicPlan(s, plan);
      const a = answer();
      a.beats.forEach(b => { b.camera = camera_movement; });
      const { engine } = engineFor(a);
      await writeTimedPrompts([shot], metadata(), id, root, engine);
      const dir = join(root, "timed-writing");
      const input = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!, "0.json"), "utf8"));
      const request = JSON.parse(input.request.split("\n").at(-1));
      expect(request.cameraMode).toBe(expected);
      expect(request.cinematography).toEqual(plan.directives.map(d => d.instruction));
    });
  it("rejects a fake success envelope", async () => {
    const engine = { reasonStructured: async () => ({ data: answer(), success: true, content: JSON.stringify(answer()) }) };
    await expect(writeTimedPrompts([draft()], metadata(), id, root, engine as unknown as WorkloomLLMEngine)).rejects.toThrow("SOURCE_OR_ROUTE");
  });
  it("detects concurrent draft replacement without overwriting the new data", async () => {
    const prompts = [draft()], { engine } = engineFor(answer());
    const pending = writeTimedPrompts(prompts, metadata(), id, root, engine);
    prompts[0]!.action = "changed";
    await expect(pending).rejects.toThrow("SOURCE_OR_ROUTE");
    expect(prompts[0]!.action).toBe("changed");
  });
});

describe("historical draft inside the native Studio gate loop", () => {
  // Match the service's tsx loader for the vendor's legacy CommonJS entry.
  beforeAll(() => register());
  function revision() {
    const m = metadata(10);
    Object.assign(m.brief, { audio: true, platform: "通用" });
    Object.assign(m.brief.productionRequirements, { subtitleMode: "none", openWithCover: false, durationToleranceFrames: 1, coverIntroSeconds: 0 });
    const a = answer("S1"), b = answer("S2", 6);
    const { engine, fetchImpl } = engineFor(a, b);
    const log: string[] = [];
    const source = { shots: [draft("S1"), draft("S2", 6)], stages: {}, projectId: id, sourceAttempt: 2,
      runId: "RUN-1", sourceStageRunId: "SR-1", sourceOutputSha256: "a".repeat(64),
      reports: { G2_THEME: "原主题", G3_INSIGHT: "原需求", G4_PRD: "原策划" },
      assertCurrent: vi.fn(async () => undefined) };
    const cfg: StudioConfig = { llm: engine, narrativeDraft: source, workDir: root, deferRender: true,
      portraits: { enabled: false }, onApproval: async req => {
        log.push(req.gate);
        return { approved: true };
      } };
    const run = () => new VideoStudio(cfg).runPreproduction({ projectId: id, metadata: m, intent: "灯光亮起" });
    return { run, source, fetchImpl, log, cfg, m };
  }
  it("authors new text, retains cuts and submits the current original reports to all live callbacks", async () => {
    const { run, source, fetchImpl, cfg } = revision();
    const old = structuredClone(source.shots);
    const content: Record<string, string> = {};
    cfg.onApproval = async req => {
      content[req.gate] = req.contentMd;
      return { approved: true };
    };
    const result = await run();
    expect(result.success).toBe(true);
    expect(Object.keys(content)).toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]);
    for (const [key, body] of Object.entries(source.reports)) expect(content[key]).toContain(body);
    expect(content.G6_PROMPT).toContain("暖光照亮石壁");
    expect(content.G7_FINAL).toContain("10 秒");
    expect(result.stages?.pipelineGuard).toMatchObject({ pass: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(fetchImpl.mock.calls[1]?.[1]?.body)).toContain("previousRevisedShot");
    expect(source.shots).toEqual(old);
  });
  const usage = () => JSON.parse(readFileSync(join(root, "logs", "skill-usage", "skill-usage.jsonl"), "utf8"));
  it("reselects unbound historical shots once before rewriting and logs the actual G6 array under this run", async () => {
    const { run, source, cfg, fetchImpl } = revision();
    for (const shot of source.shots) {
      Object.assign(shot, { _workloomSkillPlan: { shotId: shot.shotId, status:"not_applicable", matched:[] },
        _workloomFusion: { schemaVersion: "workloom.phase3-fusion/v1" } });
      Object.assign(shot.fields, { action:"铜罩抬起，暖光向外透出并扫亮石壁。", mood:"温暖", camera_movement:"旧镜头高空航拍" });
    }
    const original = structuredClone(source.shots);
    cfg.skillUsageRunId = "current-attempt";
    const result = await run();
    expect(result.success).toBe(true);
    const receipt = usage();
    expect(receipt).toMatchObject({ schema:"camera-usage/v2", run_id:"current-attempt", promptApproved:true });
    expect(receipt.shots).toHaveLength(2);
    expect(result.stages?.directorSkills).toMatchObject({ status:"passed", details:receipt.shots, telemetry:"written" });
    expect(result.stages?.revisionPhotography).toMatchObject({origin:"legacy-reselection"});
    expect(result.stages?.phase3Fusion).toBeUndefined();
    expect(result.shots).toHaveLength(2);
    for (const [i, shot] of (result.shots as Row[]).entries()) {
      const body = String(fetchImpl.mock.calls[i]?.[1]?.body);
      expect(body).not.toContain("旧镜头高空航拍");
      const directives = readCinematicDirectives(shot);
      expect(directives.length).toBeGreaterThan(0);
      const entry = directives.find(d => d.kind === "camera" || d.kind === "geometry");
      const writerDir = join(root, "timed-writing");
      const request = JSON.parse(readFileSync(join(writerDir, readdirSync(writerDir)[0]!, i + ".json"), "utf8")).request;
      const context = JSON.parse(request.split("\n").at(-1));
      expect(context.cameraMode).toBe(entry?.cameraMode === "any" ? undefined : entry?.cameraMode);
      expect(receipt.shots[i]).toMatchObject({router:"host-deterministic",selectorCalled:false,visualReview:"unverified"});
      for (const item of directives) {
        expect(body).toContain(item.instruction);
        expect(shot.prompt).toContain(item.instruction);
        expect(receipt.shots[i].skills).toContainEqual(expect.objectContaining({techniqueHash:item.techniqueHash,retained:true}));
      }
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(source.shots).toEqual(original);
  });
  it.each(["preserve", "mixed", "tamper", "loss"])("never silently re-routes a current plan or loses it at G6 %s", async mode => {
    const { run, source, cfg, fetchImpl } = revision();
    const {router} = verifiedCinematicRegistry();
    for (const s of source.shots) Object.assign(s.fields, { action:"铜罩抬起，暖光透过玻璃。" });
    const plan = await planCinematicSkills(source.shots, {}, router, { noCast:true, llmCaller: async () => ({picks:[]}) });
    for (const s of source.shots) {
      if (mode === "mixed" && s.shotId === "S2") continue;
      Object.assign(s, bindCinematicPlan(s, plan.get(s.shotId)!));
    }
    if (mode === "tamper") Object.assign(source.shots[0]!, { _cinematicDirectives: [{ instruction:"篡改" }] });
    if (mode === "loss") cfg.onApproval = async req => {
      if (req.gate === "G6_PROMPT") delete (req.structuredArtifact as Row[])[0]!._cinematicDirectives;
      return { approved:true };
    };
    if (mode === "preserve") {
      const result = await run();
      expect(result.stages?.revisionPhotography).toMatchObject({ origin:"preserved" });
      expect(result.stages?.directorSkills).toMatchObject({ status:"not_applicable", enhancedShots:0 });
      expect(usage().shots[0]).toMatchObject({selectorCalled:true,skills:[]});
    } else {
      await expect(run()).rejects.toThrow(mode === "mixed" ? "PARTIAL_SKILL_PLAN"
        : mode === "tamper" ? "SKILL_DIRECTIVE_INVALID" : "DIRECTOR_HANDOFF_INVALID");
      if (mode === "loss") expect(usage().promptApproved).toBe(false);
      else expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
  it.each(["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"])("stops at an actual rejection from %s", async gate => {
    const { run, cfg, fetchImpl, log } = revision();
    cfg.onApproval = async req => {
      log.push(req.gate);
      return { approved: req.gate !== gate, reason: "rejected" };
    };
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.shots).toBeUndefined();
    expect(log.at(-1)).toBe(gate);
    if (gate === "G6_PROMPT" || gate === "G7_FINAL") expect(usage().promptApproved).toBe(gate === "G7_FINAL");
    expect(fetchImpl).toHaveBeenCalledTimes(["G6_PROMPT", "G7_FINAL"].includes(gate) ? 2 : 0);
  });
  it.each(["project", "reports", "duplicate", "duration", "authorization", "changed", "title", "role", "scope"])(
    "stops before creative calls on %s", async issue => {
      const { run, cfg, source, fetchImpl, m } = revision();
      if (issue === "project") source.projectId = "elsewhere";
      if (issue === "reports") source.reports.G4_PRD = " ";
      if (issue === "duplicate") source.shots[0]!.shotId = "S2";
      if (issue === "duration") source.shots[0]!.duration = 3;
      if (issue === "authorization") cfg.deferRender = false;
      if (issue === "changed") source.assertCurrent.mockRejectedValueOnce(new Error("source mismatch"));
      if (issue === "title") Object.assign(source.shots[0]!, { title: "title" });
      if (issue === "role") m.builtinCharacterSelection.mode = "manual";
      if (issue === "scope") vi.stubEnv("WORKLOOM_HAPPYWAN_TIMED_PROJECT", "other");
      await expect(run()).rejects.toThrow();
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  it("stops on loss of authority between two shots", async () => {
    const { run, source, fetchImpl } = revision();
    source.assertCurrent.mockImplementation(async () => {
      if (fetchImpl.mock.calls.length) throw new Error("source mismatch");
      return undefined;
    });
    await expect(run()).rejects.toThrow("source mismatch");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  function withDirection() {
    const ctx = revision();
    const pin = "T/W/" + id + "/2/" + ctx.source.sourceOutputSha256 + "/4";
    const notes = { pin, continuity: "唯一一只方形青铜灯罩，保持棱角。", cuts: [
      { shotId: "S1", note: "链条抬起灯罩，升到一半，停在齿轮声中。" },
      { shotId: "S2", note: "从半开处继续，暖光落在左侧石壁。" },
    ] };
    ctx.source.shots[1]!.fields.character = "无人物出场，旧稿三角形红色灯罩";
    ctx.source.shots[0]!.fields.props = "三角形红色灯罩";
    vi.stubEnv("WORKLOOM_HAPPYWAN_REVISION", pin);
    vi.stubEnv("WORKLOOM_HAPPYWAN_CUT_NOTES", JSON.stringify(notes));
    return { ...ctx, notes };
  }
  it("submits the exact cut notes for review and keeps discarded designs out of both model contexts", async () => {
    const { run, source, notes, cfg, fetchImpl } = withDirection();
    const original = structuredClone(source.shots), reviews: string[] = [];
    cfg.onApproval = async req => {
      if (["G2_THEME", "G3_INSIGHT", "G4_PRD"].includes(req.gate)) reviews.push(req.contentMd);
      return { approved: true };
    };
    const result = await run();
    expect(result.success).toBe(true);
    expect(reviews).toHaveLength(3);
    for (const report of reviews) for (const item of notes.cuts) expect(report).toContain(item.note);
    expect(result.stages?.narrativeRevision).toMatchObject({ direction: notes });
    expect(source.shots).toEqual(original);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const bodies = fetchImpl.mock.calls.map(c => String(c[1]!.body));
    for (const [i, body] of bodies.entries()) {
      expect(body).toContain(notes.continuity);
      expect(body).toContain(notes.cuts[i]!.note);
      expect(body).not.toContain("三角形红色灯罩");
      expect(body).not.toContain(notes.pin);
    }
    expect(bodies[1]).toContain("establishedSubjects");
  });
  it.each(["pin", "extra", "missing", "order", "duplicate", "empty", "asset", "time", "long", "syntax", "duplicate-key", "changed",
    "line-separator", "paragraph-separator"])(
    "requires a stable, source-bound, reviewed list before authoring %s", async mode => {
      const { run, cfg, notes, fetchImpl } = withDirection();
      if (mode === "pin") notes.pin += "0";
      if (mode === "extra") Object.assign(notes.cuts[0]!, { duration: 12 });
      if (mode === "missing") notes.cuts.pop();
      if (mode === "order") notes.cuts.reverse();
      if (mode === "duplicate") notes.cuts[1]!.shotId = "S1";
      if (mode === "empty") notes.continuity = " ";
      if (mode === "line-separator") notes.continuity = "单行\u2028注释";
      if (mode === "paragraph-separator") notes.cuts[0]!.note = "首段\u2029末段";
      if (mode === "asset") notes.cuts[1]!.note = "image://override";
      if (mode === "time") notes.cuts[0]!.note = "改为20秒";
      if (mode === "long") notes.continuity = "甲".repeat(601);
      const json = JSON.stringify(notes);
      vi.stubEnv("WORKLOOM_HAPPYWAN_CUT_NOTES", mode === "duplicate-key" ? '{"pin":"fake",' + json.slice(1)
        : mode === "syntax" ? json.slice(1) : json);
      if (mode === "changed") cfg.onApproval = async () => {
        vi.stubEnv("WORKLOOM_HAPPYWAN_CUT_NOTES", undefined);
        return { approved: true };
      };
      await expect(run()).rejects.toThrow("NARRATIVE_REVISION_");
      expect(fetchImpl).not.toHaveBeenCalled();
    });

  function staleAudience() {
    const ctx = withDirection();
    const trigger = "水滴锁住前50秒的注意力", expectation = "第2-9秒水面泛光";
    const profile = { emotionTriggers: [trigger, "前3秒有悬念"], contentExpectations: [expectation] };
    const sceneStructure = { opening: { duration: 4 }, scenes: [], ending: { duration: 6 }, totalDuration: 10 };
    const prd = structuredClone(profile);
    ctx.source.stages = { requirementDiscovery: { data: { sceneStructure, audienceProfile: profile } },
      prdGeneration: { data: { audienceProfile: prd } } };
    ctx.source.reports.G3_INSIGHT = "客户原话：提前50秒到达\n**情绪触发点**\n1. " + trigger
      + "\n2. 前3秒有悬念\n\n**内容期望**\n1. " + expectation + "\n原场景：第2-9秒";
    ctx.source.reports.G4_PRD = "客户原话：提前50秒到达\n- **情绪触发**：" + trigger
      + ", 前3秒有悬念\n- **内容期望**：" + expectation + "\n原场景：第2-9秒";
    return { ...ctx, prd };
  }
  it("projects only matching modeled spans into both new reports while preserving the original records", async () => {
    const { run, cfg, source } = staleAudience();
    const before = structuredClone({ stages: source.stages, reports: source.reports });
    const seen: string[] = [];
    cfg.onApproval = async req => {
      if (["G3_INSIGHT", "G4_PRD"].includes(req.gate)) seen.push(req.contentMd);
      return { approved: true };
    };
    const result = await run();
    expect(result.success).toBe(true);
    expect(seen).toHaveLength(2);
    for (const t of seen) {
      for (const phrase of ["提前50秒到达", "原场景：第2-9秒", "前3秒有悬念", "锁住已审场景节点的注意力", "已审场景节点水面泛光"]) {
        expect(t).toContain(phrase);
      }
      expect(t).not.toContain("锁住前50秒");
    }
    expect(source.stages).toEqual(before.stages);
    expect(source.reports).toEqual(before.reports);
    expect(result.stages?.narrativeRevision).toMatchObject({ audienceProjection: ["emotionTriggers", "contentExpectations"] });
  });
  it.each(["mismatch", "duplicate", "unbound", "changed", "trailing", "gapped", "extra-header", "extra-prd"])(
    "refuses ambiguous or changed historical timing %s", async issue => {
    const { run, source, cfg, prd, fetchImpl } = staleAudience();
    if (issue === "mismatch") prd.emotionTriggers[0] = "改写";
    if (issue === "duplicate") source.reports.G3_INSIGHT += "\n" + source.reports.G3_INSIGHT;
    if (issue === "unbound") source.reports.G4_PRD = "缺失";
    if (issue === "trailing") source.reports.G3_INSIGHT = source.reports.G3_INSIGHT.replace("悬念", "悬念\n3. 多余条目");
    if (issue === "gapped") source.reports.G3_INSIGHT = source.reports.G3_INSIGHT.replace("悬念", "悬念\n\n  3. 多余条目");
    if (issue === "extra-header") source.reports.G3_INSIGHT += "\n**情绪触发点**\n1. 另一份清单";
    if (issue === "extra-prd") source.reports.G4_PRD += "\n- **内容期望**：另一份清单";
    if (issue === "changed") cfg.onApproval = async () => {
      prd.emotionTriggers[0] = "改写";
      return { approved: true };
    };
    await expect(run()).rejects.toThrow("NARRATIVE_REVISION_");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
