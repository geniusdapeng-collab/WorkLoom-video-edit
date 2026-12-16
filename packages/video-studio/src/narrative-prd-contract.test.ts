import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { narrativeProductionView, normalizeNarrativePrdContract } from "./narrative-prd-contract.js";

const metadata = {
  pipelineRoute: { kind: "narrative" },
  customerOriginalIntent: "拍一条 20 秒的苏州平江路城市人文短片，9:16，抖音",
  brief: { duration: 20, aspectRatio: "9:16", platform: "抖音" },
  builtinCharacterSelection: {
    schemaVersion: "workloom.video-character-selection/v1",
    mode: "builtin",
    characters: [{ id: "young-rider-01", name: "李英子" }],
  },
  characters: [{
    id: "young-rider-01",
    character_id: "young-rider-01",
    name: "李英子",
    role: "protagonist",
    identity: { age: "20岁成年女性（虚构设定）", occupation: "大学在读学生（虚构）" },
    appearance: { face: "自然鹅蛋脸", hair: "黑色高马尾" },
    persona: { archetype: "好奇的大学生", tone: "明快自然" },
    wardrobe: [{ id: "w1", detail: "无标识哑光黑色轻便机车夹克、白色圆领T恤与深炭灰长裤" }],
    activeWardrobeId: "w1",
    continuityRules: ["年龄、脸型、发型与服装版本保持一致"],
  }],
  _workloomRequirementContract: {
    scenes: [
      {
        id: "opening",
        source: "/sceneStructure/opening",
        duration: 3,
        purpose: "湿青石阶与水面反光建立清晨悬念",
        keyElements: ["湿青石阶", "水面反光"],
        props: [{ name: "青石阶", description: "潮湿石阶的可见纹理", source: "/opening/props/0" }],
        actions: [{ actorId: "$scene", description: "水面反光随晨风缓慢晃动", source: "/opening/actions/0" }],
        noPropsReason: null,
      },
      {
        id: "scene-1",
        source: "/sceneStructure/scenes/0",
        duration: 6,
        purpose: "英子出现并观察第一班船",
        keyElements: ["英子", "乌篷船"],
        props: [{ name: "乌篷船", description: "缓慢穿过桥洞的旧木船", source: "/scene-1/props/0" }],
        actions: [{ actorId: "young-rider-01", description: "英子抬眼望向桥洞并保持蹲姿", source: "/scene-1/actions/0" }],
        noPropsReason: null,
      },
      {
        id: "scene-2",
        source: "/sceneStructure/scenes/1",
        duration: 6,
        purpose: "船穿过桥洞形成节奏高点",
        keyElements: ["船橹", "桥洞倒影"],
        props: [{ name: "船橹", description: "入水摇动的旧木橹", source: "/scene-2/props/0" }],
        actions: [{ actorId: "$scene", description: "船橹拨开水面形成连续波纹", source: "/scene-2/actions/0" }],
        noPropsReason: null,
      },
      {
        id: "ending",
        source: "/sceneStructure/ending",
        duration: 5,
        purpose: "英子目送船离开，情绪落地",
        keyElements: ["英子", "远去的船"],
        props: [{ name: "石栏", description: "英子倚靠的旧石栏", source: "/ending/props/0" }],
        actions: [{ actorId: "young-rider-01", description: "英子倚着石栏目送船尾离开桥洞", source: "/ending/actions/0" }],
        noPropsReason: null,
      },
    ],
  },
};

function prd() {
  return {
    productPositioning: { targetDuration: 20, aspectRatio: "9:16", targetPlatform: "抖音" },
    creativeCore: {
      keyMessages: ["P0：字幕单行不超过14字，字高占画面宽度4%", "P1：声音先于画面到场"],
    },
    visualSpecification: {
      cameraLanguage: "固定长镜为主，横移单方向；20秒内不超过4镜，不推拉",
    },
    characterSystem: {
      characters: [
        { characterId: "young-rider-01", name: "英子", role: "主角", ageRange: "青少年", appearance: "十七八岁", costume: "浅色连帽衫" },
        { characterId: "boatman", name: "船工", role: "配角", ageRange: "中年", appearance: "四五十岁", costume: "靛蓝旧布衫" },
      ],
    },
    scenePlan: {
      scenes: [
        { sceneId: "SC01", duration: 3, purpose: "开场", setting: "桥洞", visualRequirements: ["船工背影"], keyProps: ["字幕板"] },
        { sceneId: "SC02", duration: 5.5, purpose: "人物", setting: "石阶", visualRequirements: ["字幕≤10字"], keyProps: ["手机"] },
        { sceneId: "SC03", duration: 7.5, purpose: "过船", setting: "桥洞", visualRequirements: ["船工仅手部出镜"], keyProps: ["乌篷船"] },
        { sceneId: "SC04", duration: 4, purpose: "结尾", setting: "石阶", visualRequirements: ["字幕板"], keyProps: ["石阶"] },
        { sceneId: "SC05", duration: 2, purpose: "模型擅自新增场景", setting: "不存在", visualRequirements: [], keyProps: [] },
      ],
      shotMapping: Array.from({ length: 5 }, (_, index) => ({ sceneId: `SC0${index + 1}`, estimatedShots: 2 })),
    },
    productionConstraints: {
      technicalConstraints: ["字幕持续显示"],
      businessConstraints: ["图内不出现竞品"],
      forbiddenElements: ["低质量"],
      qualityThresholds: { visual: 0.8, audio: 0.75, narrative: 0.85, consistency: 0.75 },
    },
    deliveryStandard: {
      acceptanceCriteria: { visual: 0.75, audio: 0.7, narrative: 0.75, consistency: 0.7 },
      outputFormat: { videoCodec: "H.264", audioCodec: "AAC", container: "MP4" },
      fallbackPlan: { trigger: "质量低于阈值", action: "降低复杂度", expectedOutput: "保证叙事完整" },
    },
  };
}

describe("G4 HappyWan real-person scene contract", () => {
  const native = createRequire(import.meta.url);
  const root = "../../../vendor/supermickey/hyperreality-system/engines/prd-generator/";
  const { PRDGenerator } = native(root + "prd-generator.js");
  const context = () => {
    const person = { ...metadata.characters[0]!, kind: "authorized-real", id: "fixture", character_id: "fixture", name: "示例甲",
      authorization: { status: "real-authorized" }, builtinCharacterSource: { profileSha256: "1".repeat(64) } };
    const scenes = structuredClone(metadata._workloomRequirementContract.scenes);
    for (const scene of scenes) for (const action of scene.actions) {
      if (action.actorId === "young-rider-01") action.actorId = person.id;
    }
    return { ...metadata, characters: [person], customerOriginalIntent: "示例甲",
      brief: { ...metadata.brief, videoModelId: "happywan", constraints: { portraitReuseSha256: "a".repeat(64) },
        productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "burned", nativeAudio: true,
          openWithCover: false, titleCard: false, durationToleranceFrames: 1 } },
      _workloomRequirementContract: { scenes, cast: { mode: "builtin", characters: [structuredClone(person)] } } };
  };
  const source = () => {
    const value = prd();
    return { ...value, productionConstraints: { ...value.productionConstraints, modelCapabilityBounds: { consistencyStrategy: "textual-description" } },
      deliveryStandard: { ...value.deliveryStandard, deliverables: [{ item: "video_master", spec: "MP4/H.264, 1080p", priority: "required" }] },
      scenePlan: { scenes: value.scenePlan.scenes.slice(0, 4), shotMapping: value.scenePlan.shotMapping.slice(0, 4) } };
  };
  it("keeps the actual director and production prompts on the same approved cast and sound policy", () => {
    const generator = new PRDGenerator();
    const data = context(), before = structuredClone(data);
    const upstream = { upstreamFields: { duration_sec: 20 }, _originalStoryText: "原话中的8K与台词" };
    const view = narrativeProductionView(generator, data) as typeof generator;
    for (const prompt of [view.agent2._buildPrompt(upstream), view.agent3._buildPrompt(upstream, {})]) {
      expect(prompt).toContain("原话中的8K与台词");
      expect(prompt).toContain("示例甲");
      expect(prompt).toContain('"sceneId":"SC01","visible":false');
      expect(prompt).toContain('"sceneId":"SC04","visible":true');
      expect(prompt).toContain("说话人");
      expect(prompt).not.toMatch(/P0 必须能用一句钉子台词|角色数量根据场景推断|超写实8K|无可辨识人声/u);
      expect(prompt).not.toContain("a".repeat(64));
    }
    expect(generator.agent2._buildPrompt(upstream)).toContain("P0 必须能用一句钉子台词");
    expect(generator.agent3._buildPrompt(upstream, {})).toContain("角色数量根据场景推断");
    expect(data).toEqual(before);
  });
  it.each([false, true])("binds the same single-person sound policy in both G4 prompts (explicit silence %s)", silent => {
    const data = context();
    data.customerOriginalIntent = "  原始输入\n第二行  ";
    if (silent) Object.assign(data.brief.productionRequirements, { speechPolicy: "none" });
    const generator = new PRDGenerator();
    const before = structuredClone(data);
    const view = narrativeProductionView(generator, data) as typeof generator;
    const upstream = { upstreamFields: { duration_sec: 20 } };
    for (const prompt of [view.agent2._buildPrompt(upstream), view.agent3._buildPrompt(upstream, {})]) {
      expect(prompt).toContain(JSON.stringify(data.customerOriginalIntent));
      expect(prompt).toContain("画内外均不得增加其他人物");
      expect(prompt).toContain("不得把人声归入环境声");
      expect(prompt).toContain("保留原生环境声和同步动作声");
      expect(prompt).toContain("不得虚构台词");
      expect(prompt).toContain("audioRequirements");
      expect(prompt).toContain(silent ? "全片禁止人声" : "说话人必须是本次唯一角色");
      expect(prompt).not.toContain(silent ? "说话人必须是本次唯一角色" : "全片禁止人声");
    }
    expect(data).toEqual(before);
  });
  it("requires the ordered selection and empty shots at G4 without fabricating G5 receipts", () => {
    const data = context(), input = source();
    const result = normalizeNarrativePrdContract(input, data);
    const report = new PRDGenerator().generateMarkdown(result.prd);
    expect(report).toContain("策略 hybrid");
    expect(report).toContain("按本次授权清单顺序选定的整组 JPEG reference_image");
    expect(report).not.toMatch(/四张 reference_image|四角度复用回执/u);
    expect(report).toContain("scene-1、ending");
    expect(report).toContain("opening、scene-2");
    expect(report).toContain("G5");
    expect(normalizeNarrativePrdContract(result.prd, data).prd.productionConstraints).toEqual(result.prd.productionConstraints);
    expect(input.productionConstraints.modelCapabilityBounds.consistencyStrategy).toBe("textual-description");
    expect(result.prd.audioSpecification).not.toHaveProperty("voicePolicy");
    const plain = { ...metadata, brief: { ...data.brief, constraints: {} } };
    expect(normalizeNarrativePrdContract(input, plain).prd.productionConstraints).toEqual(input.productionConstraints);
  });
  it("rejects a changed cast or an unauthorized participant before any generation", () => {
    const data = context();
    data._workloomRequirementContract.cast.characters[0]!.id = "other";
    expect(() => narrativeProductionView(new PRDGenerator(), data)).toThrow("NARRATIVE_PORTRAIT_UNVERIFIED");
    const wrong = context();
    wrong._workloomRequirementContract.scenes[1]!.actions[0]!.actorId = "unselected";
    expect(() => normalizeNarrativePrdContract(source(), wrong)).toThrow("NARRATIVE_PORTRAIT_UNVERIFIED");
  });
});

describe("narrative PRD contract", () => {
  it("uses the approved cast and scene contract as the only production authority", () => {
    const result = normalizeNarrativePrdContract(prd(), metadata);
    const value = result.prd as any;
    expect(result.applied).toBe(true);
    expect(value.characterSystem.characters).toHaveLength(1);
    expect(value.characterSystem.characters[0]).toMatchObject({
      characterId: "young-rider-01",
      name: "李英子",
      ageRange: "20岁成年女性（虚构设定）",
    });
    expect(value.characterSystem.characters[0].costume).toContain("黑色轻便机车夹克");
    expect(JSON.stringify(value.characterSystem)).not.toContain("船工");

    expect(value.scenePlan.scenes.map((scene: { sceneId: string }) => scene.sceneId))
      .toEqual(["opening", "scene-1", "scene-2", "ending"]);
    expect(value.scenePlan.scenes.map((scene: { duration: number }) => scene.duration))
      .toEqual([3, 6, 6, 5]);
    expect(value.scenePlan.shotMapping).toHaveLength(4);
    expect(JSON.stringify(value.scenePlan)).not.toContain("船工");

    expect(value.visualSpecification.cameraLanguage).not.toMatch(/不超过\s*4\s*镜/);
    expect(value.creativeCore.keyMessages.join(" ")).not.toContain("字幕");
    expect(value.productionConstraints.technicalConstraints.join(" ")).not.toContain("字幕");
    expect(value.productionConstraints.qualityThresholds).toEqual({
      visual: 0.8, audio: 0.75, narrative: 0.85, consistency: 0.75,
    });
    expect(value.deliveryStandard.acceptanceCriteria).toEqual(
      value.productionConstraints.qualityThresholds,
    );
    expect(value.deliveryStandard.fallbackPlan.trigger).toContain("视觉 0.8");
    expect(value.deliveryStandard.deliverables).toEqual(expect.arrayContaining([
      expect.objectContaining({ item: "subtitle_policy", priority: "required" }),
    ]));
    expect(value._workloomNarrativeContractNormalization.applied).toBe(true);
  });

  it("is a no-op outside the narrative route", () => {
    const input = prd();
    const result = normalizeNarrativePrdContract(input, { ...metadata, pipelineRoute: { kind: "marketing" } });
    expect(result.applied).toBe(false);
    expect(result.prd).toEqual(input);
  });
});

describe("explicit HappyWan narrative brief before G4", () => {
  const requirements = { resolution: "480p", frameRate: 24, speechPolicy: "none", subtitleMode: "none",
    nativeAudio: true, openWithCover: false, titleCard: false, durationToleranceFrames: 1 };
  const brief = { duration: 30, aspectRatio: "16:9", platform: "通用", videoModelId: "happywan",
    productionRequirements: requirements, requirements: "保持雨声，无配乐。" };
  const context = { pipelineRoute: { kind: "narrative" }, customerOriginalIntent: "参考《自有片》", brief };
  const source = {
    productPositioning: { resolution: "1080p", frameRate: 30 },
    visualSpecification: { visualReferences: ["《自有片》", "额外导演"] },
    referenceCases: { filmReferences: ["编造影片"], adReferences: ["样本广告"], styleReferences: ["雨夜"] },
    audioSpecification: { musicStyle: "低频垫底", voicePolicy: "解说", soundDesign: "雨打船舷" },
    deliveryStandard: { deliverables: [{ item: "video_master", spec: "MP4/H.264, 1080p", priority: "required" }] },
  };
  it("aligns both output promises before review, preserves original sound and specified references", () => {
    const result = normalizeNarrativePrdContract(source, context);
    expect(result.prd).toMatchObject({
      productPositioning: { resolution: "480p", frameRate: 24 },
      visualSpecification: { visualReferences: ["《自有片》"] },
      referenceCases: { filmReferences: [], adReferences: [], styleReferences: ["雨夜"] },
      audioSpecification: { musicStyle: "无配乐", voicePolicy: "无对白、无旁白、无可辨识人声", soundDesign: "雨打船舷" },
      deliveryStandard: { deliverables: expect.arrayContaining([
        expect.objectContaining({ item: "video_master", spec: "MP4/H.264, 480p, 24fps" }),
        expect.objectContaining({ item: "subtitle_policy", spec: "无字幕，不烧录、不旁挂" }),
      ]) },
    });
    expect(source.productPositioning.resolution).toBe("1080p");
    expect(result.changes).toContain("happywan-production-profile-bound");
    expect(normalizeNarrativePrdContract(result.prd, context).prd.deliveryStandard).toEqual(result.prd.deliveryStandard);
  });
  it("exposes the post brief in the reviewed delivery items exactly once and rejects conflicting copies", () => {
    const post = ["后期叠加诗句", "混音双声道 48kHz"];
    const meta = { ...context, brief: { ...brief, requirements: post.join("。") + "。实景不出现文字。",
      productionRequirements: { ...requirements, subtitleMode: "burned" } } };
    const first = normalizeNarrativePrdContract(source, meta).prd;
    const second = normalizeNarrativePrdContract(first, meta).prd;
    const items = (second.deliveryStandard as typeof source.deliveryStandard).deliverables.filter(row => row.item === "brief_post_production");
    expect(items).toEqual([{ item: "brief_post_production", priority: "required", spec: JSON.stringify(post) }]);
    expect(source.deliveryStandard.deliverables).toHaveLength(1);
    expect(second.deliveryStandard).toEqual(first.deliveryStandard);
    items[0]!.spec = "other";
    expect(() => normalizeNarrativePrdContract(second, meta)).toThrow("NARRATIVE_DELIVERY_CONFLICT");
  });
  it("keeps the music choice independent from a ban on speech", () => {
    const result = normalizeNarrativePrdContract(source, { ...context, brief: { ...brief, requirements: "无配乐限制，保留原配乐" } });
    expect(result.prd.audioSpecification).toMatchObject({ musicStyle: "低频垫底" });
  });
  it("does not invent a missing master, hide an alternate format or accept an invalid profile", () => {
    const run = (deliverables: unknown[]) => normalizeNarrativePrdContract({ ...source, deliveryStandard: { deliverables } }, context);
    for (const items of [[], [{item:"video_master",spec:"ProRes 4K"}], [...source.deliveryStandard.deliverables, ...source.deliveryStandard.deliverables]]) {
      expect(() => run(items)).toThrow("NARRATIVE_DELIVERY_CONFLICT");
    }
    expect(() => normalizeNarrativePrdContract(source, { ...context, brief: { ...brief,
      productionRequirements: { ...requirements, frameRate: 30 } } })).toThrow("PRD_PROFILE_INVALID");
  });
});

describe("HappyWan scenes and synchronous sound", () => {
  const brief = { videoModelId: "happywan", aspectRatio: "16:9", duration: 20,
    productionRequirements: { resolution: "480p", frameRate: 24, speechPolicy: "none", subtitleMode: "none",
      nativeAudio: true, openWithCover: false, titleCard: false, durationToleranceFrames: 1 },
    requirements: "不出现人物、台词、旁白、音乐、字幕、标题卡或可读文字。" };
  const ctx = { ...metadata, brief, characters: [], builtinCharacterSelection: { mode: "none" } };
  const source = () => {
    const ids = ["SC01","SC02","SC03","SC04"];
    return { audioSpecification: { musicStyle: "弦乐" }, productPositioning: {},
      deliveryStandard: { deliverables: [{ item: "video_master", spec: "MP4/H.264, 1080p" }] },
      scenePlan: { scenes: ids.map((sceneId,i)=>({sceneId, sequence: i+1, audioRequirements: ["音"+i]})).reverse(),
        shotMapping: ids.map((sceneId,i)=>({sceneId,estimatedShots:i+1})).reverse() } };
  };
  it.each(["全片无人物、无对白、无旁白、无配乐、无字幕、无可读文字。",
    "全程无音乐、无对白。", "无人物、无背景音乐、无字卡", "无旁白、 不加配乐 、无字卡",
    "全片不添加对白、旁白或背景音乐", "全片无配乐"])("applies a global ban in both the request and the G4 report (%s)", requirements => {
    const meta = { ...ctx, brief: { ...brief, requirements } };
    const base = { agent3: { _buildPrompt: (row: any) => JSON.stringify(row.sceneStructure) } };
    const view = narrativeProductionView(base, meta) as typeof base;
    expect(view.agent3._buildPrompt({})).toContain("musicStyle 也写无配乐");
    const input = source();
    expect(normalizeNarrativePrdContract(input, meta).prd.audioSpecification).toMatchObject({ musicStyle: "无配乐" });
    expect(input.audioSpecification.musicStyle).toBe("弦乐");
  });
  it.each(["只在片头无旁白、无配乐，片尾保留弦乐", "开场无旁白、无配乐", "全片无人物、无配乐限制",
    "全片无旁白、无音乐符号", "无配乐、无对白两种版本都需制作", "可选无配乐、无字幕"])(
    "does not turn a local, optional or qualified list into a global music ban (%s)", requirements => {
      const result = normalizeNarrativePrdContract(source(), { ...ctx, brief: { ...brief, requirements } });
      expect(result.prd.audioSpecification).toMatchObject({ musicStyle: "弦乐" });
    },
  );
  it("projects both bookends into the native production prompt without changing the actual G3 data or generator", () => {
    const data = { upstreamFields: {}, sceneStructure: { sceneCount: 4, scenes: metadata._workloomRequirementContract.scenes.slice(1,3) } };
    const initial = structuredClone(data);
    const generator = {agent3:{_buildPrompt: (row: any) => JSON.stringify(row.sceneStructure)}};
    const view = narrativeProductionView(generator,ctx) as typeof generator;
    const prompt = view.agent3._buildPrompt(data);
    expect(prompt).toContain("无配乐");
    expect(prompt).toContain("无对白");
    expect(prompt).toContain("SC01");
    expect(prompt).toContain("SC04");
    expect(prompt).toContain(JSON.stringify(["SC01", "SC02", "SC03", "SC04"].map(sceneId => ({ sceneId }))));
    for (const scene of metadata._workloomRequirementContract.scenes) expect(prompt).toContain(scene.purpose);
    expect(data).toEqual(initial);
    expect(generator.agent3._buildPrompt(data)).toEqual(JSON.stringify(initial.sceneStructure));
    expect(narrativeProductionView(generator,metadata)).toBe(generator);
  });
  it("uses the active model limits in PRD estimates before asking the writer to cut", () => {
    const data = { sceneStructure: {} };
    const base = { agent3: { _buildPrompt: (row: any) => JSON.stringify(row.sceneStructure) } };
    const show = (seconds: number[], minShotSeconds: number, maxShotSeconds: number) => {
      const scenes = seconds.map((duration, i) => ({ ...metadata._workloomRequirementContract.scenes[i % 4], duration }));
      const current = { ...ctx, brief: { ...brief, duration: seconds.reduce((a,b) => a+b,0) }, _workloomRequirementContract: { scenes } };
      const view = narrativeProductionView(base, current, { minShotSeconds, maxShotSeconds }) as typeof base;
      return view.agent3._buildPrompt(data);
    };
    const original = [3,5,5,8,5,4];
    const active = show(original, 2, 45);
    expect(active).toContain("全片独立镜头可行范围 1–15");
    expect(active).toContain("[SC01] 独立拆镜容量 1–1");
    expect(active).toContain("[SC04] 独立拆镜容量 1–4");
    const narrower = show(original, 3, 6);
    expect(narrower).toContain("全片独立镜头可行范围 5–10");
    expect(narrower).toContain("[SC04] 独立拆镜容量 2–2");
    expect(show([1, 4, 5.5, 4.5], 2, 4)).toContain("[SC01] 不足独立拆镜");
    expect(show([1, 4, 5.5, 4.5], 2, 4)).toContain("[SC03] 独立拆镜容量 2–2");
    expect(show(original, 2, 45)).toEqual(active);
    expect(() => show(original, 4, 2)).toThrow("DURATION_POLICY_INVALID");
    expect(() => show([3], 2, 2)).toThrow("PRD_PROFILE_INVALID");
    expect(() => show([5], 2, 2)).toThrow("DURATION_TARGET_UNREACHABLE");
    expect(show([5.5], 2, 2)).toContain("全片独立镜头可行范围 3–3");
    expect(base.agent3._buildPrompt(data)).toEqual("{}");
  });
  it("keeps real beat names in the model input and blocks native generic fallbacks", () => {
    const base = {agent3:{_buildPrompt: (row: any) => JSON.stringify(row.sceneStructure),
      fallback: () => ({ audioSpecification: {musicStyle:"氛围音乐"} })}};
    const scoped = narrativeProductionView(base,ctx) as typeof base;
    const [opening, rising, climax, ending] = metadata._workloomRequirementContract.scenes;
    const prompt = scoped.agent3._buildPrompt({ sceneStructure:{ opening,ending,
      scenes:[{ ...rising,emotionalBeat:"rising" },{ ...climax,emotionalBeat:"climax" }] } });
    expect(prompt).toContain("climax");
    expect(prompt).toContain("入水摇动的旧木橹");
    expect(() => scoped.agent3.fallback()).toThrow("NARRATIVE_PRODUCTION_FALLBACK");
    expect(base.agent3.fallback().audioSpecification.musicStyle).toBe("氛围音乐");
  });
  it("keeps scene sound, ordered actions and shot hints attached to the same approved scene", () => {
    const result = normalizeNarrativePrdContract(source(),ctx);
    const plan = result.prd.scenePlan as ReturnType<typeof source>["scenePlan"];
    expect(plan.scenes.map(s=>s.audioRequirements[0])).toEqual(["音0","音1","音2","音3"]);
    expect(plan.shotMapping.map(s=>s.estimatedShots)).toEqual([1,2,3,4]);
    expect(result.prd.audioSpecification).toMatchObject({musicStyle:"无配乐"});
    expect(normalizeNarrativePrdContract(result.prd,ctx).prd.scenePlan).toEqual(plan);
  });
  it.each(["badCount","duplicate","sequence","alias","mapping","unknown"])("does not transfer sound from a different scene (%s)",kind=>{
    const row=source();
    if(kind==="badCount") row.scenePlan.scenes.pop();
    if(kind==="duplicate") row.scenePlan.scenes[2]!.sceneId="SC01";
    if(kind==="sequence") row.scenePlan.scenes[0]!.sequence=2;
    if(kind==="alias") row.scenePlan.scenes[2]!.sceneId="opening";
    if(kind==="mapping") row.scenePlan.shotMapping[0]!.sceneId="SC02";
    if(kind==="unknown") row.scenePlan.scenes[0]!.sceneId="SC07";
    expect(()=>normalizeNarrativePrdContract(row,ctx)).toThrow("NARRATIVE_SCENE_BINDING_INVALID");
  });
  it.each(["无配乐限制","不要字幕，保留音乐","不出现人物、台词、旁白，音乐保留","不出现音乐符号","只有无音乐的部分需要字幕"])("leaves other music instructions intact (%s)",requirements=>{
    const result=normalizeNarrativePrdContract(source(),{...ctx,brief:{...brief,requirements}});
    expect(result.prd.audioSpecification).toMatchObject({musicStyle:"弦乐"});
  });
});
