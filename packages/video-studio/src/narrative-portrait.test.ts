import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { bindSilentNarrativeFusion } from "./silent-fusion.js";
import { REQUIRED_ANGLES, type ArchivedPortraitCharacters, type PortraitIndex } from "./portrait-runtime.js";
import { installVendorDurationProjectionBridge } from "./vendor-compat.js";

type Row = Record<string, unknown>;
const vendor = createRequire(import.meta.url);
const { PortraitResolver } = vendor("../../../vendor/supermickey/hyperreality-system/engines/portrait-resolver.js");
const { ScriptGenerator } = vendor("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-generator.js");
const actorId = "owner", name = "示例甲";
const file = (path: string) => ({ path, realPath: path, sha256: "1".repeat(64), bytes: 2000 });
const profile = file("/fixture/profile.json");
const manifest = { path: "/fixture/manifest.json", sha256: "e".repeat(64) };
const files = Object.fromEntries(REQUIRED_ANGLES.map(angle => [angle, file("/fixture/" + angle + ".jpg")]));
const archive: ArchivedPortraitCharacters = {
  manifestPath: manifest.path, manifestSha256: manifest.sha256,
  realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", taskId: "offline", tenantId: "test",
    workspaceId: "test", modelId: "happywan", purpose: "video-reference-only", ownerStatement: "仅离线单元测试" },
  approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent: "单人叙事",
    selectedVersion: 2, expectedPortraits: 4, selectedAt: "2026-12-16T00:00:00Z" },
  characters: [{ id: actorId, name, version: 2, authorization: { status: "real-authorized" }, profile, files }],
};
const actor = { id: actorId, name, role: "protagonist",
  builtinCharacterSource: { profileSha256: profile.sha256, profilePath: profile.path } };
const story = () => ({
  cast: { characters: [structuredClone(actor)] },
  scenes: [
    { id: "opening", duration: 4, purpose: "环境", actions: [{ actorId: "$scene", description: "水滴从杯口滑落" }] },
    { id: "ending", duration: 8, purpose: "出镜", actions: [{ actorId, description: "示例甲拿起茶杯" }] },
  ],
});
const scenes = () => ["opening", "ending", "ending"].map((source_scene_id, i) => ({
  scene_id: "S" + i, source_scene_id, characters: i ? [actorId] : [],
  timing: { start: 4 * i, end: 4 * (i + 1), duration: 4 },
}));
const references = REQUIRED_ANGLES.map(angle => "portrait-set://owner/v2/" + angle);

function fixture() {
  const contract = story();
  const timing = new NarrativePortraitTiming(() => contract, archive);
  const script = scenes();
  timing.link(script, script.map(s => s.scene_id));
  const copied = (angle: string) => "/project/" + angle + ".jpg";
  const index: PortraitIndex = {
    schemaVersion: "workloom.portrait-index/v1", projectId: "project", generatedAt: "2026-12-16T00:00:01Z", products: {},
    characters: { owner: { kind: "character", id: actorId, name, dir: "/project", portraitVersion: 2, pinnedVersion: 2,
      files: Object.fromEntries(REQUIRED_ANGLES.map(angle => [angle, copied(angle)])),
      reuseReceipts: Object.fromEntries(REQUIRED_ANGLES.map(angle => [angle, {
        schemaVersion: "workloom.portrait-reuse/v1", projectId: "project", kind: "character", id: actorId,
        angle, archiveId: actorId, archiveName: name, version: 2, manifest, selectionReceipt: archive.approvedSelection,
        profile, source: files[angle]!, output: file(copied(angle)), copiedAt: "2026-12-16T00:00:01Z", generationCount: 0,
      } as const])),
    } },
  };
  const prompts: Row[] = script.map(({ scene_id: shotId, characters }) => {
    const character = characters.length ? name + "抬手拿杯" : "无人物出场，水滴沿杯口滑落";
    return { shotId, duration: 4, characters, character, prompt: character, fields: { character, portraits: "NONE" },
      characterRef: characters.length ? name + ": PENDING_GENERATION" : "NONE" };
  });
  const shots = structuredClone(prompts);
  const portraits = REQUIRED_ANGLES.map(angle => ({ angle, angleName: angle, status: "completed", outputFile: copied(angle) }));
  // Real native resolver sees character_id (not id) and therefore emits a name-only source URI.
  new PortraitResolver({ charactersDir: "/fixture/not-present" }).resolve(prompts, [{ character_id: actorId, name }],
    { characters: [{ characterId: actorId, characterName: name, portraits }] });
  return { contract, timing, script, prompts, shots, index };
}

describe("HappyWan narrative portrait gate", () => {
  it("restores an empty shot after the native screenplay parser assigns it the first character", () => {
    const timing = new NarrativePortraitTiming(story, archive);
    const restore = installVendorDurationProjectionBridge({ narrativeTiming: timing, minShotSeconds: 2, maxShotSeconds: 45 });
    try {
      const input = JSON.stringify({ meta: {}, structure: { scenes: scenes() } });
      const blueprint = Object.create(ScriptGenerator.prototype)._parseLLMResponse(input,
        { metadata: { target_duration: 12, characters: [actor] } });
      expect(blueprint.structure.scenes.map((s: Row) => s.characters)).toEqual([[], [actorId], [actorId]]);
      expect(timing.describe("S1", 4, 8).sourceSceneId).toBe("ending");
      expect(timing.prompt("3. 场景数量建议 5-7 个，总时长严格等于 12 秒", 2, 45)).toContain('"visible":false');
    } finally { restore(); }
  });

  it("binds all four current views to both parts of a split scene and keeps the empty shot clean", () => {
    const { timing, prompts, shots, index } = fixture();
    const placements = timing.bind(prompts, index);
    expect(placements.map(p => p.references)).toEqual([[], references, references]);
    expect(placements[1]!.marker).toEqual({ characterId: actorId, portraitVersion: 2, sceneId: "ending", visible: true,
      angles: ["front", "threeQuarter", "closeup", "side"] });
    expect(prompts[0]!._workloomNarrativePortrait).toMatchObject({ visible: false, angles: [], sceneId: "opening" });
    expect(shots[1]!.portraits).toBeUndefined();
    timing.handoff(shots, prompts);
    expect(shots).toEqual(prompts);
    expect(shots[1]!.portraits).not.toBe(prompts[1]!.portraits);
    expect(() => timing.bind(prompts, index)).toThrow("绑定轮次");
  });

  it.each(["unknown source", "omitted source", "out of order", "missing ending", "duplicate id", "other actor", "other profile"])(
    "rejects an unverified screenplay before selecting any reference: %s", reason => {
      const { timing, script, contract } = fixture();
      if (reason === "unknown source") script[0]!.source_scene_id = "missing";
      if (reason === "omitted source") Reflect.deleteProperty(script[1]!, "source_scene_id");
      if (reason === "out of order") script.reverse();
      if (reason === "missing ending") script.length = 1;
      if (reason === "duplicate id") script[2]!.scene_id = "S1";
      if (reason === "other actor") contract.scenes[1]!.actions[0]!.actorId = "another";
      if (reason === "other profile") contract.cast.characters[0]!.builtinCharacterSource.profileSha256 = "0".repeat(64);
      expect(() => timing.link(script, script.map(s => s.scene_id))).toThrow("NARRATIVE_PORTRAIT_UNVERIFIED");
    });

  it.each(["unbound", "wrong actor", "text fallback", "lost side", "wrong file", "wrong source", "wrong index",
    "reordered", "false empty", "hidden actor", "portrait on empty", "preseeded marker"])("blocks a conflicting G5 or G6: %s", reason => {
    const { timing, prompts, index } = fixture();
    const binding = (prompts[1]!.portraitBindings as Row[])[0]!;
    const views = binding.portraits as Row[];
    if (reason === "unbound") delete prompts[1]!.portraitBindings;
    if (reason === "wrong actor") binding.character = "乙";
    if (reason === "text fallback") binding.mode = "text";
    if (reason === "lost side") views.pop();
    if (reason === "wrong file") views[3]!.outputFile = views[0]!.outputFile;
    if (reason === "wrong source") index.characters.owner!.reuseReceipts!.side!.source = files.front!;
    if (reason === "wrong index") index.characters.owner!.id = "other";
    if (reason === "reordered") prompts.reverse();
    if (reason === "false empty") (prompts[1]!.fields as Row).character = "无人物出场";
    if (reason === "hidden actor") (prompts[0]!.fields as Row).character = "无人物出场，身穿外套的男子入镜";
    if (reason === "portrait on empty") prompts[0]!.portraitBindings = [binding];
    if (reason === "preseeded marker") prompts[2]!._workloomNarrativePortrait = {};
    expect(() => timing.bind(prompts, index)).toThrow("NARRATIVE_PORTRAIT_UNVERIFIED");
    expect(prompts[0]!.portraits).toBeUndefined();
  });

  it.each(["order", "nested", "file", "marker", "duration", "stale card"])("detects changes after G6: %s", reason => {
    const { timing, prompts, shots, index } = fixture();
    timing.bind(prompts, index);
    const target = prompts[1]!;
    if (reason === "order") (target.portraits as string[]).reverse();
    if (reason === "nested") (target.fields as Row).portraits = "NONE";
    if (reason === "file") delete target.portraitBindings;
    if (reason === "marker") (target._workloomNarrativePortrait as Row).visible = false;
    if (reason === "duration") target.duration = 5;
    if (reason === "stale card") shots[1]!.shotId = "S2";
    expect(() => timing.handoff(shots, prompts)).toThrow("NARRATIVE_PORTRAIT_UNVERIFIED");
  });
});

describe("HappyWan portrait fusion delivery", () => {
  const { PromptFusionAgent } = vendor("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
  const metadata = (aspectRatio: string) => ({ brief: { videoModelId: "happywan", aspectRatio,
    productionRequirements: { resolution: "480p", frameRate: 24 } } });
  it.each(["16:9", "9:16", "1:1"])("uses the actual %s 480p/24 profile without changing story or actor features", ratio => {
    const { timing } = fixture(), agent = new PromptFusionAgent();
    const view = Object.create(agent);
    if (ratio !== "1:1") bindSilentNarrativeFusion(view);
    timing.bindFusion(view, metadata(ratio));
    const constraint = ratio + "画幅，480p分辨率，24fps，MP4格式";
    expect(view._contentRefiner._normalizeConstraint("16:9画幅，8K分辨率，24fps，MP4格式")).toEqual(constraint);
    expect(agent._contentRefiner.constraintTemplate).toContain("8K");
    expect(view._semanticPass.enabled).toBe(true);
    const system = view._getSystemPrompt();
    expect(system).not.toMatch(/8K|4K|image:\/\//u);
    expect(system).toContain("角色身份/姿态/表情");
    expect(system).toContain(ratio === "1:1" ? "角色台词" : "无台词");
    const scene = "故事原话中的4K和8K字样";
    const shot = { shotId: "S1", duration: 4, scene };
    const batch = view._buildBatchPrompt([shot], ratio, [actor], {});
    expect(batch).toContain(constraint);
    expect(batch).toContain("图1、图2、图3、图4");
    expect(batch).toContain("角色服装锁定");
    expect(batch).toContain(scene);
    expect(batch.replace(scene, "")).not.toMatch(/8K|4K/u);
    const fill = view._buildFillPrompt(shot, ["constraint", "baseline", "portraits"], {}, ratio, [actor]);
    expect(fill).toContain(constraint);
    expect(fill).toContain(scene);
    expect(fill.replace(scene, "")).not.toMatch(/8K|4K|image:\/\//u);
    const empty = view._buildBatchPrompt([{ ...shot, shotId: "S0" }], ratio, [], {});
    expect(empty).toContain("无人物出场，");
    expect(empty).not.toContain("图1、图2、图3、图4");
    expect(() => view._buildBatchPrompt([{ ...shot, shotId: "X" }], ratio, [], {})).toThrow("融合镜号");
  });
  it("rejects unsupported delivery and native template drift", () => {
    const { timing } = fixture();
    const view = Object.create(new PromptFusionAgent());
    const invalid = metadata("16:9");
    invalid.brief.productionRequirements.resolution = "1080p";
    expect(() => timing.bindFusion(view, invalid)).toThrow("画幅、分辨率或帧率");
    view._getSystemPrompt = () => "【25个字段】已变化";
    timing.bindFusion(view, metadata("16:9"));
    expect(() => view._getSystemPrompt()).toThrow("字段发生变化");
  });
});

describe("marketing scene-link projection for real portraits", () => {
  it("links the one-to-one G4 scene ids without the narrative duration bridge", () => {
    const timing = new NarrativePortraitTiming(story, archive);
    const prompts: Row[] = story().scenes.map(scene => ({ shotId: scene.id, fields: {} }));
    timing.linkMarketingShots(prompts);
    expect(prompts[0]!.characters).toEqual([]);
    expect(prompts[1]!.characters).toEqual([actorId]);
    expect(timing.describe("ending", 4, 12).sourceSceneId).toBe("ending");
  });

  it("rejects missing or duplicate marketing shot ids", () => {
    for (const shots of [[{ fields: {} }], [{ shotId: "opening" }, { shotId: "opening" }]]) {
      const timing = new NarrativePortraitTiming(story, archive);
      expect(() => timing.linkMarketingShots(shots as Row[])).toThrow("营销镜头缺少唯一可绑定的镜号");
    }
  });
});
