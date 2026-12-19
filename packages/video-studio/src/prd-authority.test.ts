import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { bindRequirementContract, requirementCast, requirementRecord, validateRequirementSchema, type RequirementContract, type RequirementRecord } from "./requirement-contract.js";
import {
  authoritativeDelivery, authoritativeProduct, bindPrdProvenance, effectivePrdDeliverySchema, effectivePrdModelSchema, normalizeExplicitBriefDuration, normalizePrdProductionProfile,
  preparePrdAuthority, PrdAuthorityError, prdAuthorityPrompt, validatePrdDelivery, validatePrdModelPayload, validatePrdProduction
} from "./prd-authority.js";
import { digest, PRDGenerator, PRDSchema, prdFixture } from "./prd-authority.test-support.js";
import { installPrdAuthorityBridge, withPrdAuthorityScope } from "./prd-authority-bridge.js";

const fixtures: ReturnType<typeof prdFixture>[] = [];
function fixture(...args: Parameters<typeof prdFixture>) { const value = prdFixture(...args); fixtures.push(value); return value; }
afterEach(() => { for (const value of fixtures.splice(0)) value.cleanup(); });

describe("shared explicit Brief duration", () => {
  it("leaves omission without a customer-authoritative default", () => {
    expect(normalizeExplicitBriefDuration(undefined)).toBeUndefined();
    expect(normalizePrdProductionProfile({ brief: {} })).toEqual({});
  });
  it.each([5, "5", 35, "35", "035", 30.5, "30.5", 180, "180.0"])("preserves the existing accepted value %j without rounding", value => {
    expect(normalizeExplicitBriefDuration(value)).toBe(Number(value));
    expect(normalizePrdProductionProfile({ brief: { duration: value } })).toEqual({ targetDuration: Number(value) });
  });
  it.each([null, false, true, [], {}, 0, -1, 4.999, 180.001, NaN, Infinity, -Infinity,
    "", " 35", "35 ", "35s", "3.5e1", "0x23", "35."].map(value => [value]))("rejects the same malformed explicit value %j", value => {
    expect(() => normalizeExplicitBriefDuration(value)).toThrow(PrdAuthorityError);
    expect(() => normalizeExplicitBriefDuration(value)).toThrow("PRD_PROFILE_INVALID: Brief 明确时长非法");
    expect(() => normalizePrdProductionProfile({ brief: { duration: value } })).toThrow("PRD_PROFILE_INVALID");
  });
  it("rejects objects without invoking a caller-controlled numeric conversion", () => {
    let converted = false;
    const value = { valueOf() { converted = true; throw new Error("must not run"); } };
    expect(() => normalizeExplicitBriefDuration(value)).toThrow(PrdAuthorityError);
    expect(converted).toBe(false);
  });
});

describe("production intent continuity", () => {
  it("carries frozen speed, identity, product and sound intent into the PRD authority prompt", () => {
    const value = fixture();
    value.authority.metadata.customerOriginalIntent =
      "制作30秒高燃摩托车赛道片。李英子穿同一套哑光赛车服；商品为820RR-RC赛道版；保留原生引擎声；速度必须明显提升。";
    const brief = requirementRecord(value.authority.metadata.brief, "brief");
    brief.tone = "冷酷精密、全程高燃、极速竞技";
    brief.style = { pacing: "低机位追车、弯道并排、外线连续超越" };
    brief.product = "820RR-RC赛道版";
    brief.wardrobe = "w01 哑光黑色全覆护具赛车服";
    const prompt = prdAuthorityPrompt(value.authority, value.contract);
    expect(prompt).toContain("需求意图延续合同");
    expect(prompt).toContain("high-energy-action");
    expect(prompt).toContain("PI-MOTION-");
    expect(prompt).toContain("PI-IDENTITY-");
    expect(prompt).toContain("PI-PRODUCT-");
    expect(prompt).toContain("PI-AUDIO-");
    expect(prompt).toContain("后续创意核心、视觉规格、逐镜字段和后期策略都不得以通用模板或默认值覆盖它");
  });
});

describe("PRD explicit production requirements", () => {
  it("normalizes the explicit platform without replacing the full client brief", () => {
    const value = fixture(), before = structuredClone(value.metadata);
    expect(normalizePrdProductionProfile(value.metadata)).toEqual({ targetDuration: 30, aspectRatio: "9:16", targetPlatform: "抖音",
      resolution: "1080p", frameRate: 30, subtitleMode: "both", nativeAudio: true, openWithCover: false, titleCard: false, durationToleranceFrames: 1 });
    expect(value.metadata).toEqual(before);
  });
  it("legacy briefs without the new object enforce only fields the client actually provided", () => {
    expect(normalizePrdProductionProfile({ brief: { product: "legacy product" } })).toEqual({});
    expect(normalizePrdProductionProfile({ brief: { duration: "30", aspectRatio: "9:16", platform: "douyin" } }))
      .toEqual({ targetDuration: 30, aspectRatio: "9:16", targetPlatform: "抖音" });
    const old = { productPositioning: { targetDuration: 52, aspectRatio: "16:9", targetPlatform: "通用", resolution: "4K", frameRate: 24 } };
    expect(authoritativeProduct(old, {})).toEqual(old);
    expect(authoritativeProduct(old, { aspectRatio: "9:16" })).toEqual({ productPositioning: { ...old.productPositioning, aspectRatio: "9:16" } });
  });
  it.each([
    { resolution: "8K" }, { resolution: "2K" }, { resolution: "720p" }, { frameRate: 29.97 }, { nativeAudio: "true" },
    { subtitleMode: "optional" }, { durationToleranceFrames: 2 }, { durationToleranceFrames: -1 }, { openWithCover: null }, { extra: true }
  ])("rejects malformed present requirements %j", patch => {
    const value = fixture(), brief = requirementRecord(value.metadata.brief, "brief");
    brief.productionRequirements = { ...requirementRecord(brief.productionRequirements, "requirements"), ...patch };
    expect(() => normalizePrdProductionProfile(value.metadata)).toThrow();
  });
  it.each([undefined, null, {}, { resolution: "1080p" }])("rejects a present incomplete object %j", productionRequirements => {
    expect(() => normalizePrdProductionProfile({ brief: { productionRequirements } })).toThrow();
  });
  it.each([{ duration: 0 }, { duration: 181 }, { duration: "30sec" }, { aspectRatio: "4:5" }, { platform: "constructor" }])("rejects incompatible explicit brief values %j", patch => {
    const value = fixture(); Object.assign(requirementRecord(value.metadata.brief, "brief"), patch);
    expect(() => normalizePrdProductionProfile(value.metadata)).toThrow();
  });
  it("does not promote the old PRD 4:3 declaration into a new formal CLI capability", () => {
    expect(normalizePrdProductionProfile({ brief: { aspectRatio: "4:3" } })).toEqual({ aspectRatio: "4:3" });
    const value = fixture(); requirementRecord(value.metadata.brief, "brief").aspectRatio = "4:3";
    expect(() => normalizePrdProductionProfile(value.metadata)).toThrow("PRD_PROFILE_INVALID");
  });
});

describe("PRD explicit separate cover and subtitle composition declarations", () => {
  const required = ["resolution", "frameRate", "subtitleMode", "nativeAudio", "openWithCover", "titleCard", "durationToleranceFrames"];
  function metadata(patch: RequirementRecord = {}) {
    const value = fixture(), brief = requirementRecord(value.metadata.brief, "brief");
    Object.assign(requirementRecord(brief.productionRequirements, "production requirements"), patch);
    return value.metadata;
  }
  it.each([
    { coverDelivery: "standalone" }, { coverDelivery: "none" },
    { sidecarPolicy: "dialogue-only" }, { sidecarPolicy: "dialogue-and-composite-ass" },
    { subtitleMode: "burned", persistentSubtitleText: "完整持续警示🙂" },
    { coverDelivery: "standalone", sidecarPolicy: "dialogue-and-composite-ass", persistentSubtitleText: "完整持续警示🙂" },
  ])("accepts each atomic declaration without inventing omitted declarations %j", patch => {
    const input = metadata(patch), before = structuredClone(input), profile = normalizePrdProductionProfile(input);
    expect(profile).toMatchObject(patch);
    for (const key of ["coverDelivery", "sidecarPolicy", "persistentSubtitleText"]) {
      if (!Object.hasOwn(patch, key)) expect(profile).not.toHaveProperty(key);
    }
    expect(input).toEqual(before);
  });
  it.each(required)("still requires the original %s when optional atoms are present", key => {
    const input = metadata({ coverDelivery: "none" });
    delete requirementRecord(requirementRecord(input.brief, "brief").productionRequirements, "production requirements")[key];
    expect(() => normalizePrdProductionProfile(input)).toThrow("PRD_PROFILE_INVALID");
  });
  it.each([
    { coverDelivery: undefined }, { coverDelivery: null }, { coverDelivery: true }, { coverDelivery: [] },
    { coverDelivery: "" }, { coverDelivery: "standalone " }, { coverDelivery: "cover" },
    { sidecarPolicy: undefined }, { sidecarPolicy: null }, { sidecarPolicy: false }, { sidecarPolicy: {} },
    { sidecarPolicy: "" }, { sidecarPolicy: "dialogue-only " }, { sidecarPolicy: "all" },
    { persistentSubtitleText: undefined }, { persistentSubtitleText: null }, { persistentSubtitleText: 1 },
    { persistentSubtitleText: [] }, { persistentSubtitleText: {} }, { persistentSubtitleText: "" }, { persistentSubtitleText: "   " },
    { unrelatedDeliveryField: true },
  ])("rejects a malformed present atom or unknown key %j", patch => {
    const input = metadata(patch), before = structuredClone(input);
    expect(() => normalizePrdProductionProfile(input)).toThrow(); expect(input).toEqual(before);
  });
  it("trims only the edges and counts Unicode code points without shortening the actual message", () => {
    const text = "警".repeat(119) + "🙂", input = metadata({ subtitleMode: "burned", persistentSubtitleText: `  ${text}  ` });
    const before = structuredClone(input), profile = normalizePrdProductionProfile(input);
    expect(profile.persistentSubtitleText).toBe(text); expect(Array.from(profile.persistentSubtitleText!)).toHaveLength(120);
    expect(normalizePrdProductionProfile(metadata({ subtitleMode: "burned", persistentSubtitleText: "甲  乙🙂" })).persistentSubtitleText).toBe("甲  乙🙂");
    expect(input).toEqual(before);
  });
  it.each([
    "警".repeat(120) + "🙂", "正文\n第二行", "正文\r", "正文\t", "正文\u0000", "正文\u007f", "正文\u0085", "正文\u2028", "正文\u2029",
    "\ud800", "\udc00", "正文\ud800结尾",
  ])("rejects overlong, multiline, control or invalid Unicode text %j before any media work", persistentSubtitleText => {
    expect(() => normalizePrdProductionProfile(metadata({ subtitleMode: "burned", persistentSubtitleText }))).toThrow("PRD_PROFILE_INVALID");
  });
  it("does not invoke a caller-controlled text conversion", () => {
    let converted = false;
    const persistentSubtitleText = { toString() { converted = true; throw new Error("must not convert"); } };
    expect(() => normalizePrdProductionProfile(metadata({ subtitleMode: "burned", persistentSubtitleText }))).toThrow();
    expect(converted).toBe(false);
  });
  it.each([
    { subtitleMode: "burned", sidecarPolicy: "dialogue-only" }, { subtitleMode: "none", sidecarPolicy: "dialogue-and-composite-ass" },
    { subtitleMode: "none", persistentSubtitleText: "完整持续警示" },
    { subtitleMode: "burned", persistentSubtitleText: "完整持续警示", titleCard: true },
    { subtitleMode: "both", persistentSubtitleText: "完整持续警示" },
    { subtitleMode: "sidecar", persistentSubtitleText: "完整持续警示" },
    { subtitleMode: "both", persistentSubtitleText: "完整持续警示", sidecarPolicy: "dialogue-only" },
    { subtitleMode: "sidecar", persistentSubtitleText: "完整持续警示", sidecarPolicy: "dialogue-only" },
  ])("fails closed on an explicitly contradictory combination %j", patch => {
    expect(() => normalizePrdProductionProfile(metadata(patch))).toThrow("PRD_PROFILE_INVALID");
  });
  it("allows persistent content text with a separate silent cover intro and records its duration", () => {
    const profile = normalizePrdProductionProfile(metadata({
      subtitleMode: "burned", persistentSubtitleText: "完整持续警示", openWithCover: true, coverIntroSeconds: 0.6,
    }));
    expect(profile).toMatchObject({ persistentSubtitleText: "完整持续警示", openWithCover: true, coverIntroSeconds: 0.6 });
  });
  const layered = { speechPolicy: "none", sidecarPolicy: "dialogue-and-composite-ass", persistentSubtitleText: "全片标识" };
  it("binds the exact owner-declared tail text and duration independently of the persistent line", () => {
    const explicit = { ...layered, postTailOverlayText: "车型 820RR-RC", postTailOverlaySeconds: 2 };
    const input = metadata(explicit), before = structuredClone(input);
    expect(normalizePrdProductionProfile(input)).toMatchObject(explicit);
    expect(input).toEqual(before);
  });
  it.each([
    { postTailOverlayText: "车型" }, { postTailOverlaySeconds: 2 },
    { postTailOverlayText: " 车型", postTailOverlaySeconds: 2 },
    { postTailOverlayText: "车型\n样式", postTailOverlaySeconds: 2 },
    { postTailOverlayText: "全片标识", postTailOverlaySeconds: 2 },
    { postTailOverlayText: "车型", postTailOverlaySeconds: "2" },
    { postTailOverlayText: "车型", postTailOverlaySeconds: 1.49 },
    { postTailOverlayText: "车型", postTailOverlaySeconds: 3.01 },
    { postTailOverlayText: "车型", postTailOverlaySeconds: 2, subtitleMode: "sidecar" },
    { postTailOverlayText: "车型", postTailOverlaySeconds: 2, openWithCover: true },
    { postTailOverlayText: "车型", postTailOverlaySeconds: 2, speechPolicy: undefined },
  ])("rejects an incomplete or non-executable tail overlay %j", patch => {
    expect(() => normalizePrdProductionProfile(metadata({ ...layered, ...patch }))).toThrow("PRD_PROFILE_INVALID");
  });
  it.each([-0.1, 5.1, "0.6", null, Number.NaN])("rejects invalid cover intro duration %j", coverIntroSeconds => {
    expect(() => normalizePrdProductionProfile(metadata({ coverIntroSeconds }))).toThrow("PRD_PROFILE_INVALID");
  });
  it.each(["standalone", "none"])("keeps %s separate-cover delivery independent from embedding in the opening", coverDelivery => {
    expect(normalizePrdProductionProfile(metadata({ coverDelivery, openWithCover: true, titleCard: true })))
      .toMatchObject({ coverDelivery, openWithCover: true, titleCard: true });
  });
});

describe("PRD rule-owned delivery projection and legacy byte compatibility", () => {
  function standard() {
    return { deliveryStandard: {
      deliverables: [{ item: "video_master", spec: "MP4/H.265, 4K", priority: "required" }, { item: "audio_stems", spec: "原始可选分轨", priority: "optional" }],
      outputFormat: { container: "MP4", videoCodec: "H.265", audioCodec: "AAC" },
      acceptanceCriteria: { visual: 0.85, audio: 0.80, narrative: 0.90, consistency: 0.80 },
      revisionPolicy: { maxRevisions: 1, revisionScope: ["visual", "audio", "narrative"] },
      fallbackPlan: { trigger: "原始触发不改", action: "原始动作不改", expectedOutput: "原始预期不改" }, continuityCheckpoints: []
    } };
  }
  function declared(patch: RequirementRecord) {
    const value = fixture(); Object.assign(requirementRecord(requirementRecord(value.metadata.brief, "brief").productionRequirements, "requirements"), patch);
    return normalizePrdProductionProfile(value.metadata);
  }
  function researchAuthority() {
    const { authority } = fixture();
    requirementRecord(authority.metadata.brief, "brief").productId = "茶具-01";
    authority.marketingResearchProfiles = [
      { id: "茶具-01", photos: 12, angles: 5, scenes: 6, status: "sufficient", profileSha256: "a".repeat(64) },
      { id: "tea-service", photos: 4, angles: 2, scenes: 2, status: "documented-shortfall", profileSha256: "b".repeat(64) },
    ];
    return authority;
  }
  it("binds each verified local archive separately even without a cover declaration", () => {
    const authority = researchAuthority(), original = standard(), before = structuredClone(original);
    const result = authoritativeDelivery(original, authority.profile, authority);
    const delivery = requirementRecord(result.deliveryStandard, "delivery");
    const items = (delivery.deliverables as RequirementRecord[]).filter(row => row.item === "product_research_archive");
    expect(items).toHaveLength(2);
    for (const [i, item] of items.entries()) {
      const profile = authority.marketingResearchProfiles![i]!;
      expect(item.priority).toBe("required");
      for (const part of [profile.id + "/profile.json", profile.profileSha256, profile.photos + " 张实图",
        "每张图均仅限本地研究", "禁止商用、传播、入镜、复刻或提交生成", i ? "已登记缺口" : "研究覆盖达标"]) {
        expect(item.spec).toContain(part);
      }
    }
    expect(original).toEqual(before);
    expect(() => validatePrdDelivery(result, authority.profile, PRDSchema, authority)).not.toThrow();
    items[0]!.spec = "已授权";
    expect(() => validatePrdDelivery(result, authority.profile, PRDSchema, authority)).toThrow("PRD_DELIVERY_INVALID");
  });
  it.each(["foreign", "path", "overcount", "status", "hash", "duplicate", "rights", "missing", "extra"])(
    "refuses an invalid research source or altered item (%s)", mode => {
      const authority = researchAuthority(), profiles = authority.marketingResearchProfiles!, original = standard();
      if (mode === "foreign") profiles.reverse();
      if (mode === "path") profiles[1]!.id = "../source";
      if (mode === "overcount") profiles[0]!.angles = 10;
      if (mode === "status") profiles[1]!.status = "sufficient";
      if (mode === "hash") profiles[0]!.profileSha256 = "invalid";
      if (mode === "duplicate") profiles.push({ ...profiles[1]! });
      if (mode === "rights") Object.assign(profiles[1]!, { licensed: true });
      expect(() => {
        const result = authoritativeDelivery(original, authority.profile, authority);
        const items = requirementRecord(result.deliveryStandard, "delivery").deliverables as RequirementRecord[];
        if (mode === "missing") items.pop();
        if (mode === "extra") items.push(structuredClone(items.at(-1)!));
        validatePrdDelivery(result, authority.profile, PRDSchema, authority);
      }).toThrow();
    });
  it("never treats customer metadata, notes or a native template as a verified archive", () => {
    const authority = researchAuthority(), original = standard();
    authority.marketingReviewSupplement = JSON.stringify(authority.marketingResearchProfiles);
    authority.metadata.marketingResearchProfiles = authority.marketingResearchProfiles;
    delete authority.marketingResearchProfiles;
    expect(JSON.stringify(authoritativeDelivery(original, authority.profile, authority))).not.toContain("product_research_archive");
    original.deliveryStandard.deliverables.push({ item: "product_research_archive", spec: "未经核验", priority: "required" });
    expect(() => authoritativeDelivery(original, authority.profile, authority)).toThrow("PRD_DELIVERY_INVALID");
  });
  it.each([false, true])("projects the real Agent4 and Agent5 fields without editing approved discovery (tamper=%s)", async tamper => {
    const value = fixture("RESEARCH", [6, 12, 12], 0), authority = researchAuthority();
    value.authority.metadata.customerOriginalIntent = "制作茶具宣传片与配图档案";
    Object.assign(requirementRecord(value.authority.metadata.brief, "brief"),
      { productId: "茶具-01", requirements: ["禁止把装饰图用于生成", "禁止使用漂浮镜头"] });
    value.authority.marketingResearchProfiles = authority.marketingResearchProfiles;
    requirementRecord(value.discovery.upstreamFields, "upstream").special_notes = "早期建议仅画平面轮廓";
    value.discovery.referenceCases = { styleReferences: ["原方案每句停顿九秒"] };
    const before = structuredClone(value.discovery);
    class System {
      prdGenerator = new PRDGenerator();
      async _confirmRequirementList(_text: string, requirementList: unknown) { return { approved: true, requirementList }; }
      _generateMinimalPRD() { throw new Error("unexpected fallback"); }
      async _confirmPRD(_text: string, prd: unknown) { return { approved: false, prd }; }
    }
    const dispose = installPrdAuthorityBridge(System.prototype as unknown as RequirementRecord, PRDGenerator.prototype, PRDSchema);
    try {
      const system = new System(), generator = system.prdGenerator;
      for (const [key, data] of [["agent2", value.creative], ["agent3", value.production]] as const) {
        const agent = requirementRecord(generator[key], key);
        agent._llmEngineLoaded = true;
        agent._llmEngine = { async reasonStructured() { return { success: true, data: structuredClone(data) }; } };
      }
      const run = withPrdAuthorityScope(value.authority, async () => {
        await system._confirmRequirementList("G3", value.list);
        const prd = await Reflect.apply(generator.generate as (value: unknown) => Promise<RequirementRecord>, generator, [value.discovery]);
        const report = Reflect.apply(generator.generateMarkdown as (value: unknown) => string, generator, [prd]);
        expect(report).not.toMatch(/早期建议仅画平面轮廓|原方案每句停顿九秒/);
        for (const item of ["禁止使用漂浮镜头", "禁止把装饰图用于生成", "可辨主体", "须独立审核", "茶具-01/profile.json", "tea-service/profile.json"]) {
          expect(report).toContain(item);
        }
        expect(prd._workloomRequirementContract).toEqual(value.contract);
        expect(value.discovery).toEqual(before);
        return system._confirmPRD(tamper ? report.replace("茶具-01/profile.json", "other") : report, prd);
      });
      if (tamper) await expect(run).rejects.toThrow("PRD_REVIEW_CHANGED");
      else await expect(run).resolves.toMatchObject({ approved: false });
    } finally { dispose(); }
  });
  it.each(["spoken", "customer", "silent", "initial", "wrong scope", "tampered", "rejected", "changed"])(
    "distinguishes the approved cut from the early G2 proposal in the actual G4 model inputs (%s)", async mode => {
      const value = fixture("CUT", [6, 12, 12]);
      const intent = "制作合成产品广告。保留原生声音，不得使用未经授权的实拍图。";
      const old = "旧案快速推镜后朗读“从前的版本。”";
      const current = "场内 0.5–3.5 秒，合成人物画内说“看我这一步。”。近景固定机位。";
      const source = mode === "customer" ? intent + old : intent;
      value.authority.metadata.customerOriginalIntent = source;
      const upstream = requirementRecord(value.discovery.upstreamFields, "upstream");
      Object.assign(upstream, { description: old, visual_style: old, dialogue_requirement: old, special_notes: old, tone: "沉静" });
      const structure = requirementRecord(value.discovery.sceneStructure, "structure");
      requirementRecord(structure.opening, "opening").purpose = current;
      value.list = bindRequirementContract({ keyPoints: [] }, value.discovery, upstream, structuredClone(value.metadata),
        requirementCast(value.metadata).hash, "原始年轻消费者");
      Object.assign(value.production.scenePlan.scenes[0]!, { purpose: current,
        dialogue: "看我这一步。", audioRequirements: ["场内 0.5–3.5 秒，合成人物画内说话。"] });
      const contentMd = "G2 特殊限制：禁止冒称实拍。" + old;
      const theme = { scope: { ...value.scope }, contentMd, contentSha256: digest(contentMd),
        verdict: { approved: true, reason: "按冻结授权使用" } };
      if (mode === "wrong scope") theme.scope.attempt++;
      if (mode === "tampered") theme.contentMd += "变化";
      if (mode === "rejected") theme.verdict.approved = false;
      if (mode === "silent") value.authority.profile.speechPolicy = "none";
      if (mode !== "initial") value.authority.marketingReviewSupplement = "原始退修的诊断，仅用于追溯。\n";
      const before = structuredClone(value.discovery);
      const calls: string[] = [];
      class System {
        prdGenerator = new PRDGenerator();
        async _confirmRequirementList(_text: string, requirementList: unknown) { return { approved: true, requirementList }; }
        _generateMinimalPRD() { throw new Error("unexpected fallback"); }
        async _confirmPRD(_text: string, prd: unknown) { return { approved: false, prd }; }
      }
      const dispose = installPrdAuthorityBridge(System.prototype as unknown as RequirementRecord, PRDGenerator.prototype, PRDSchema);
      try {
        const system = new System(), generator = system.prdGenerator;
        for (const [key, data] of [["agent2", value.creative], ["agent3", value.production]] as const) {
          const agent = requirementRecord(generator[key], key);
          agent._llmEngineLoaded = true;
          agent._llmEngine = { async reasonStructured(prompt: string) {
            calls.push(prompt);
            if (mode === "changed") theme.verdict.reason += "改写";
            return { success: true, data: structuredClone(data) };
          } };
        }
        const run = withPrdAuthorityScope(value.authority, async () => {
          await system._confirmRequirementList("G3", value.list);
          const prd = await Reflect.apply(generator.generate as (value: unknown) => Promise<RequirementRecord>, generator, [value.discovery]);
          const report = Reflect.apply(generator.generateMarkdown as (value: unknown) => string, generator, [prd]);
          expect(prd._workloomRequirementContract).toEqual(value.list._workloomRequirementContract);
          expect(report).toContain(current);
          expect(requirementRecord(prd.scenePlan, "scenes").scenes).toEqual(value.production.scenePlan.scenes.map((scene, index) =>
            expect.objectContaining({ ...scene, _workloomRequirementScene: (value.list._workloomRequirementContract as RequirementContract).scenes[index] })));
          return system._confirmPRD(report, prd);
        }, undefined, () => structuredClone(theme));
        if (["wrong scope", "tampered", "rejected", "changed"].includes(mode)) {
          await expect(run).rejects.toThrow(/PRD_G3_/);
          expect(calls).toHaveLength(mode === "changed" ? 1 : 0);
          return;
        }
        await expect(run).resolves.toMatchObject({ approved: false });
        expect(calls).toHaveLength(2);
        for (const prompt of calls) {
          expect(prompt).toContain(current);
          if (mode === "initial" || mode === "silent") {
            expect(prompt).toContain("视觉风格: " + old);
            expect(prompt).not.toContain("本次已审 G3 分场执行顺序");
            continue;
          }
          for (const fact of [value.content, source, JSON.stringify(theme), "发声起止与停顿", "逐字保留已审台词",
            JSON.stringify(value.authority.metadata.brief), JSON.stringify(value.list._workloomRequirementContract)]) expect(prompt).toContain(fact);
          expect(prompt).not.toContain("视觉风格: " + old);
          expect(prompt).not.toContain("主题描述: " + old);
          expect(prompt).not.toContain("P0 必须能用一句钉子台词");
        }
      } finally { dispose(); expect(value.discovery).toEqual(before); }
    });


  function deliveryParts(schema: RequirementRecord) {
    const properties = requirementRecord(schema.properties, "projection properties"), deliverables = requirementRecord(properties.deliverables, "deliverables schema");
    const item = requirementRecord(requirementRecord(requirementRecord(deliverables.items, "deliverable item").properties, "item fields").item, "item enum");
    return { properties, deliverables, item, output: requirementRecord(properties.outputFormat, "output schema") };
  }
  it("keeps the exact former normalized profile and delivery bytes when the three new keys are omitted", () => {
    const value = fixture(), profile = normalizePrdProductionProfile(value.metadata), original = standard(), before = structuredClone(original);
    const expectedProfile = { targetDuration: 30, aspectRatio: "9:16", targetPlatform: "抖音", resolution: "1080p", frameRate: 30,
      subtitleMode: "both", nativeAudio: true, openWithCover: false, titleCard: false, durationToleranceFrames: 1 };
    const expected = standard();
    expected.deliveryStandard.deliverables[0]!.spec = "MP4/H.265, 1080p; targetDuration=30; aspectRatio=9:16; targetPlatform=抖音; resolution=1080p; frameRate=30; subtitleMode=both; nativeAudio=true; openWithCover=false; titleCard=false; durationToleranceFrames=1; delivery declaration, native capability verified separately";
    expected.deliveryStandard.deliverables.push({ item: "subtitle_burned", spec: "字幕烧录进本次视频母版", priority: "required" },
      { item: "subtitle_sidecar", spec: "交付与视频时间线一致的独立字幕文件", priority: "required" });
    Object.assign(expected.deliveryStandard.outputFormat, expectedProfile);
    expect(JSON.stringify(profile)).toBe(JSON.stringify(expectedProfile));
    expect(JSON.stringify(authoritativeDelivery(original, profile))).toBe(JSON.stringify(expected)); expect(original).toEqual(before);
    expect(() => validatePrdDelivery({ legacy: "not a new projection" }, profile, PRDSchema)).not.toThrow();
  });
  it("enumerates a required independent cover and distinguishes dialogue sidecars from the full persistent ASS composition", () => {
    const text = "仅限封闭场地展示🙂", profile = declared({ coverDelivery: "standalone", sidecarPolicy: "dialogue-and-composite-ass", persistentSubtitleText: text });
    const original = standard(), before = structuredClone(original), final = authoritativeDelivery(original, profile), delivery = requirementRecord(final.deliveryStandard, "delivery");
    const items = delivery.deliverables as RequirementRecord[];
    expect(items.filter(item => item.item === "cover")).toEqual([expect.objectContaining({ priority: "required", spec: expect.stringMatching(/PNG(?:或|\/)JPEG/) })]);
    expect(items.filter(item => item.item === "subtitle_burned")).toHaveLength(1); expect(items.filter(item => item.item === "subtitle_sidecar")).toHaveLength(1);
    const burned = String(items.find(item => item.item === "subtitle_burned")!.spec), sidecar = String(items.find(item => item.item === "subtitle_sidecar")!.spec);
    expect(burned).toContain(text); expect(sidecar).toContain(text);
    for (const token of ["SRT", "VTT", "ASS"]) expect(sidecar).toContain(token);
    expect(sidecar).toContain("complete-composition"); expect(delivery.outputFormat).toMatchObject(profile);
    for (const key of ["acceptanceCriteria", "revisionPolicy", "fallbackPlan", "continuityCheckpoints"]) expect(delivery[key]).toEqual(before.deliveryStandard[key as keyof typeof before.deliveryStandard]);
    expect(original).toEqual(before); expect(() => validatePrdDelivery(final, profile, PRDSchema)).not.toThrow();
  });
  it("requires both layers in the exact planned derived deliverables while preserving the native disclosure master", () => {
    const profile = declared({ speechPolicy: "none", sidecarPolicy: "dialogue-and-composite-ass",
      persistentSubtitleText: "全片标识", postTailOverlayText: "车型 820RR-RC", postTailOverlaySeconds: 2 });
    const original = standard(), before = structuredClone(original);
    const final = authoritativeDelivery(original, profile), delivery = requirementRecord(final.deliveryStandard, "delivery");
    const items = delivery.deliverables as RequirementRecord[];
    for (const key of ["subtitle_burned", "subtitle_sidecar", "post_tail_overlay"]) {
      const item = items.find(row => row.item === key);
      expect(item).toMatchObject({ priority: "required", spec: expect.stringContaining("车型 820RR-RC") });
      for (const token of ["28–30秒", "全片标识", "compositionSha256"]) expect(String(item!.spec)).toContain(token);
    }
    expect(original).toEqual(before);
    expect(() => validatePrdDelivery(final, profile, PRDSchema)).not.toThrow();
    items.find(item => item.item === "post_tail_overlay")!.spec = "过时文字";
    expect(() => validatePrdDelivery(final, profile, PRDSchema)).toThrow("PRD_DELIVERY_INVALID");
  });
  it.each(["native-film", "alternate-native-film", "no-authority", "no-frozen-segments", "no-tail",
    "explicit-owner-codec", "explicit-codec-field", "custom-master-format"])(
    "aligns the Agent5 codec default with the frozen Film handoff (%s)", mode => {
      const alternate = mode === "alternate-native-film", durations = alternate ? [12, 12] : [10, 10, 10];
      const value = fixture(`POST-CODEC-${mode}`, durations);
      const brief = requirementRecord(value.metadata.brief, "brief");
      const count = durations.length, secondsPerSegment = durations[0]!;
      if (mode !== "no-frozen-segments") brief.segmentContract = {
        count, totalSeconds: count * secondsPerSegment, secondsPerSegment, hardCuts: true,
        intervals: Array.from({ length: count }, (_, i) => ({
          startSec: i * secondsPerSegment, endSec: (i + 1) * secondsPerSegment, brief: `冻结段 ${i + 1}`,
        })),
      };
      const production = requirementRecord(brief.productionRequirements, "requirements");
      Object.assign(production, { speechPolicy: "none", coverDelivery: "standalone", coverIntroSeconds: 0,
        sidecarPolicy: "dialogue-and-composite-ass", persistentSubtitleText: "AI剧情演绎｜封闭赛道" });
      if (mode !== "no-tail") Object.assign(production, {
        postTailOverlayText: "车型 820RR-RC", postTailOverlaySeconds: alternate ? 2.5 : 2,
      });
      if (alternate) {
        Object.assign(brief, { platform: "bilibili", aspectRatio: "16:9" });
        Object.assign(production, { resolution: "4K", frameRate: 25, nativeAudio: false, coverDelivery: "none" });
      }
      if (mode === "explicit-owner-codec") brief.requirements = "交付成片必须使用 HEVC 编码。";
      if (mode === "explicit-codec-field") brief.video_codec = "HEVC";
      const authority = preparePrdAuthority({ metadata: value.metadata, marketing: value.marketing,
        projectId: value.scope.projectId, workDir: value.workDir });
      const original = standard();
      if (mode === "custom-master-format") original.deliveryStandard.deliverables[0]!.spec = "MP4/H.265, 1080p";
      const before = structuredClone(original);
      const result = authoritativeDelivery(original, authority.profile, mode === "no-authority" ? undefined : authority);
      const delivery = requirementRecord(result.deliveryStandard, "delivery");
      const output = requirementRecord(delivery.outputFormat, "format");
      const master = (delivery.deliverables as RequirementRecord[]).find(item => item.item === "video_master");
      const expectedCodec = mode === "native-film" || alternate ? "H.264" : "H.265";
      expect(output).toMatchObject({ ...authority.profile, container: "MP4", audioCodec: "AAC", videoCodec: expectedCodec });
      expect(String(master?.spec)).toMatch(new RegExp(`^MP4/${expectedCodec}, ${authority.profile.resolution}; `));
      expect(original).toEqual(before);
      expect(authority.profile).not.toHaveProperty("videoCodec");
      expect(() => validatePrdDelivery(result, authority.profile, PRDSchema)).not.toThrow();
    },
  );
  it.each(["standalone", "none"])("a cover-only %s declaration preserves the exact former subtitle specs without inventing a sidecar or persistent policy", coverDelivery => {
    const profile = declared({ coverDelivery }), result = authoritativeDelivery(standard(), profile), delivery = requirementRecord(result.deliveryStandard, "delivery");
    const items = delivery.deliverables as RequirementRecord[];
    expect(items.filter(item => item.item === "subtitle_burned" || item.item === "subtitle_sidecar")).toEqual([
      { item: "subtitle_burned", spec: "字幕烧录进本次视频母版", priority: "required" },
      { item: "subtitle_sidecar", spec: "交付与视频时间线一致的独立字幕文件", priority: "required" },
    ]);
    for (const key of ["sidecarPolicy", "persistentSubtitleText"]) {
      expect(profile).not.toHaveProperty(key); expect(delivery.outputFormat).not.toHaveProperty(key);
    }
    expect(items.filter(item => item.item === "cover")).toHaveLength(coverDelivery === "standalone" ? 1 : 0);
    expect(() => validatePrdDelivery(result, profile, PRDSchema)).not.toThrow();
  });
  it.each([
    { patch: { coverDelivery: "none" }, added: 2, admitted: ["subtitle_burned", "subtitle_sidecar"], excluded: ["cover"] },
    { patch: { coverDelivery: "standalone", subtitleMode: "none" }, added: 1, admitted: ["cover"], excluded: ["subtitle_burned", "subtitle_sidecar"] },
    { patch: { coverDelivery: "standalone", sidecarPolicy: "dialogue-only" }, added: 3, admitted: ["cover", "subtitle_burned", "subtitle_sidecar"], excluded: [] },
  ])("extends only the current declaration's narrow item/output schema $patch", ({ patch, added, admitted, excluded }) => {
    const profile = declared(patch), nativeBefore = structuredClone(PRDSchema), nativeHash = JSON.stringify(PRDSchema);
    const nativeDelivery = requirementRecord(requirementRecord(PRDSchema.properties, "native properties").deliveryStandard, "native delivery");
    const nativeParts = deliveryParts(nativeDelivery), schema = effectivePrdDeliverySchema(PRDSchema, profile), parts = deliveryParts(schema);
    expect(schema).toMatchObject({ type: "object", required: ["deliverables", "outputFormat"], additionalProperties: false });
    expect(Object.keys(parts.properties).sort()).toEqual(["deliverables", "outputFormat"]);
    expect(nativeParts.item.enum).toEqual(["video_master", "character_portraits", "script_document", "shot_list", "audio_stems", "prompt_log"]);
    expect(parts.deliverables.maxItems).toBe(Number(nativeParts.deliverables.maxItems) + added);
    for (const item of admitted) expect(parts.item.enum).toContain(item);
    for (const item of excluded) expect(parts.item.enum).not.toContain(item);
    expect(parts.output).toMatchObject({ additionalProperties: false });
    const result = authoritativeDelivery(standard(), profile), delivery = requirementRecord(result.deliveryStandard, "delivery");
    expect(() => validateRequirementSchema({ deliverables: delivery.deliverables, outputFormat: delivery.outputFormat }, schema, "delivery projection")).not.toThrow();
    expect(PRDSchema).toEqual(nativeBefore); expect(JSON.stringify(PRDSchema)).toBe(nativeHash);
    requirementRecord(parts.properties.outputFormat, "cloned output").unrelated = true;
    expect(PRDSchema).toEqual(nativeBefore);
  });
  it.each(["missing-cover", "duplicate-cover", "changed-cover-spec", "missing-burned", "changed-sidecar-spec", "unknown-item", "item-extra", "output-extra", "output-value"])("rejects a changed %s projection instead of repairing it", mode => {
    const profile = declared({ coverDelivery: "standalone", sidecarPolicy: "dialogue-and-composite-ass", persistentSubtitleText: "完整持续警示" });
    const result = authoritativeDelivery(standard(), profile), delivery = requirementRecord(result.deliveryStandard, "delivery"), items = delivery.deliverables as RequirementRecord[];
    if (mode === "missing-cover") delivery.deliverables = items.filter(item => item.item !== "cover");
    if (mode === "duplicate-cover") items.push(structuredClone(items.find(item => item.item === "cover")!));
    if (mode === "changed-cover-spec") items.find(item => item.item === "cover")!.spec = "只有视频，没有独立封面";
    if (mode === "missing-burned") delivery.deliverables = items.filter(item => item.item !== "subtitle_burned");
    if (mode === "changed-sidecar-spec") items.find(item => item.item === "subtitle_sidecar")!.spec = "只有台词SRT，不含持续全文";
    if (mode === "unknown-item") items.push({ item: "invented_media", spec: "不能发明", priority: "required" });
    if (mode === "item-extra") items[0]!.alreadyRendered = true;
    if (mode === "output-extra") requirementRecord(delivery.outputFormat, "output").alreadyVerified = true;
    if (mode === "output-value") requirementRecord(delivery.outputFormat, "output").persistentSubtitleText = "被替换的警示";
    const before = structuredClone(result);
    expect(() => validatePrdDelivery(result, profile, PRDSchema)).toThrow(); expect(result).toEqual(before);
  });
  it("rejects an independent cover that was explicitly disabled", () => {
    const profile = declared({ coverDelivery: "none" }), result = authoritativeDelivery(standard(), profile), delivery = requirementRecord(result.deliveryStandard, "delivery");
    expect((delivery.deliverables as RequirementRecord[]).some(item => item.item === "cover")).toBe(false);
    (delivery.deliverables as RequirementRecord[]).push({ item: "cover", spec: "PNG/JPEG", priority: "required" });
    expect(() => validatePrdDelivery(result, profile, PRDSchema)).toThrow();
  });
});

describe("PRD private accepted current G1", () => {
  it("preserves every original nested review, issue, suggestion and complete byte identity", () => {
    const value = fixture();
    expect(value.authority.marketing.g1Artifact.content).toBe(value.content);
    expect(value.authority.marketing.g1Proof.suggestions).toEqual(["限定媒体归因"]);
    const prompt = prdAuthorityPrompt(value.authority, value.contract);
    for (const text of [value.content, JSON.stringify(value.metadata.brief), "仅支持媒体报道归因", "原始年轻消费者", "非阻断的创意建议仍为建议", "完整原始意见"]) expect(prompt).toContain(text);
    value.marketing.g1Proof.model = "caller-mutated";
    expect(value.authority.marketing.g1Proof.model).toBe("synthetic-reviewed-model");
  });
  it.each(["wrong-project", "old-attempt", "old-run", "degraded", "missing-evidence", "partial-evidence", "wrong-hash", "wrong-file", "file-changed"])("rejects %s", kind => {
    const value = fixture(), proof = structuredClone(value.marketing);
    if (kind === "wrong-project") proof.scope.projectId = "other";
    if (kind === "old-attempt") proof.scope.attempt++;
    if (kind === "old-run") proof.scope.runId = "RUN-other";
    if (kind === "degraded") (proof.g1Proof as Record<string, unknown>).degraded = true;
    if (kind === "missing-evidence") proof.g1Proof.evidence = [];
    if (kind === "partial-evidence") proof.g1Proof.evidence = [{ ...proof.g1Proof.evidence[0]!, scope: "partial" as "complete-text" }];
    if (kind === "wrong-hash") proof.g1Artifact.sha256 = "0".repeat(64);
    if (kind === "wrong-file") proof.g1Artifact.path += ".other";
    if (kind === "file-changed") writeFileSync(value.file, value.content + " ");
    expect(() => preparePrdAuthority({ metadata: value.metadata, marketing: proof, workDir: value.workDir, projectId: "P1" })).toThrow();
  });
  it("rejects a G1 symlink even when its target has the expected bytes", () => {
    const value = fixture(), target = value.file + ".actual";
    writeFileSync(target, value.content); unlinkSync(value.file); symlinkSync(target, value.file);
    expect(() => preparePrdAuthority({ metadata: value.metadata, marketing: value.marketing, workDir: value.workDir, projectId: "P1" })).toThrow("PRD_G1_CHANGED");
  });
});

describe("PRD real model response and provenance", () => {
  it("derives the bare creative shape and exact four production modules without mutating native constraints", () => {
    const value = fixture(), before = structuredClone(PRDSchema), contractBefore = structuredClone(value.contract);
    const creative = effectivePrdModelSchema("creative", PRDSchema, value.contract);
    expect(creative).toEqual(requirementRecord(PRDSchema.properties, "native properties").creativeCore);
    expect(creative).not.toHaveProperty("properties.creativeCore");
    const modules = ["visualSpecification", "audioSpecification", "characterSystem", "scenePlan"];
    const properties = requirementRecord(PRDSchema.properties, "native properties");
    const expected: RequirementRecord = { type: "object", required: modules,
      properties: Object.fromEntries(modules.map(key => [key, structuredClone(properties[key])])), additionalProperties: false };
    const expectedProperties = requirementRecord(expected.properties, "expected properties");
    const scenes = requirementRecord(requirementRecord(expectedProperties.scenePlan, "scene schema").properties, "scene properties").scenes as RequirementRecord;
    scenes.minItems = value.contract.scenes.length; scenes.maxItems = value.contract.scenes.length;
    delete (requirementRecord(requirementRecord(scenes.items, "scene item").properties, "scene fields").purpose as RequirementRecord).maxLength;
    const characters = requirementRecord(requirementRecord(expectedProperties.characterSystem, "cast schema").properties, "cast properties").characters as RequirementRecord;
    characters.minItems = value.contract.cast.characters.length; characters.maxItems = value.contract.cast.characters.length;
    const production = effectivePrdModelSchema("production", PRDSchema, value.contract);
    expect(production).toEqual(expected);
    expect(PRDSchema).toEqual(before); expect(value.contract).toEqual(contractBefore);
    requirementRecord(creative.properties, "creative properties").coreTheme = {};
    requirementRecord(production.properties, "production properties").visualSpecification = {};
    expect(PRDSchema).toEqual(before);
  });
  it.each([0, 6, 10])("exposes exactly the current %s selected people and ten scenes to the model schema", count => {
    const value = fixture(`SCHEMA-${count}`, [3, ...Array(8).fill(5), 3], count);
    const properties = requirementRecord(effectivePrdModelSchema("production", PRDSchema, value.contract).properties, "properties");
    const characters = requirementRecord(requirementRecord(properties.characterSystem, "cast").properties, "cast properties").characters;
    const scenes = requirementRecord(requirementRecord(properties.scenePlan, "plan").properties, "plan properties").scenes as RequirementRecord;
    expect(characters).toMatchObject({ minItems: count, maxItems: count });
    expect(scenes).toMatchObject({ minItems: 10, maxItems: 10 });
    expect(requirementRecord(requirementRecord(scenes.items, "item").properties, "fields").purpose).toEqual({ type: "string", minLength: 10 });
  });
  it.each([1, 5])("accepts the original visual reference boundary of %s items", count => {
    const value = fixture(); value.production.visualSpecification.visualReferences = Array(count).fill("合成构图参考");
    expect(() => validatePrdModelPayload(value.production, "production", PRDSchema, value.contract, value.authority.profile)).not.toThrow();
  });
  it.each([
    { label: "empty", references: [] }, { label: "six", references: Array(6).fill("合成构图参考") },
    { label: "missing", references: undefined }, { label: "not-array", references: "合成构图参考" }, { label: "wrong-item-type", references: [42] }
  ])("rejects illegal visualReferences $label without filling a reference", ({ references }) => {
    const value = fixture(), visual = value.production.visualSpecification as unknown as RequirementRecord;
    if (references === undefined) delete visual.visualReferences; else visual.visualReferences = references;
    const before = structuredClone(value.production);
    expect(() => validatePrdModelPayload(value.production, "production", PRDSchema, value.contract, value.authority.profile))
      .toThrow(references === undefined ? "visualSpecification 缺少必需字段" : "visualReferences");
    expect(value.production).toEqual(before);
  });
  it("accepts genuine payload structure and keeps full model creative sentences untouched", () => {
    const value = fixture();
    expect(validatePrdModelPayload(JSON.stringify(value.creative), "creative", PRDSchema, value.contract, value.authority.profile)).toEqual(value.creative);
    expect(validatePrdModelPayload(value.production, "production", PRDSchema, value.contract, value.authority.profile)).toEqual(value.production);
    const before = structuredClone(value.production), bound = bindPrdProvenance({ ...value.production, audienceProfile: { primaryAudience: { ageRange: "25-30", gender: "male" } } }, value.authority, value.contract);
    expect(value.production).toEqual(before);
    expect(requirementRecord(bound.characterSystem, "characters").characters).toEqual([expect.objectContaining({
      ...value.production.characterSystem.characters[0], _workloomCharacterSource: expect.objectContaining({ portraitVersion: 2 })
    })]);
    expect(requirementRecord(bound.scenePlan, "scenes").scenes).toEqual(value.production.scenePlan.scenes.map((scene, index) => ({ ...scene, _workloomRequirementScene: value.contract.scenes[index] })));
  });
  it("compacts only over-budget creative key messages without mutating the provider payload", () => {
    const value = fixture(), creative = structuredClone(value.creative), schema = effectivePrdModelSchema("creative", PRDSchema, value.contract);
    const properties = requirementRecord(schema.properties, "creative properties");
    const maxLength = Number(requirementRecord(requirementRecord(properties.keyMessages, "keyMessages").items, "key message").maxLength);
    expect(maxLength).toBeGreaterThan(0);
    creative.keyMessages = [`${"可核实原文边界。".repeat(Math.ceil(maxLength / 5))}尾巴`];
    const before = structuredClone(creative);
    const validated = validatePrdModelPayload(creative, "creative", PRDSchema, value.contract, value.authority.profile);
    const keyMessages = validated.keyMessages as unknown[];
    expect(Array.from(String(keyMessages[0])).length).toBeLessThanOrEqual(maxLength);
    expect(String(keyMessages[0])).toMatch(/…$/);
    expect(creative).toEqual(before);
  });
  it("compacts over-budget production scene requirements without dropping their text", () => {
    const value = fixture(), production = structuredClone(value.production) as any;
    const visual = production.scenePlan.scenes[0].visualRequirements as string[];
    production.scenePlan.scenes[0].visualRequirements = [
      ...visual,
      "补充约束一：只使用抽象画布",
      "补充约束二：不出现人物",
      "补充约束三：不出现实体硬件",
    ];
    const before = structuredClone(production);
    const validated = validatePrdModelPayload(production, "production", PRDSchema, value.contract, value.authority.profile) as any;
    const compacted = validated.scenePlan.scenes[0].visualRequirements as string[];
    expect(compacted.length).toBeLessThanOrEqual(5);
    expect(compacted.join(" ")).toContain("补充约束一");
    expect(compacted.join(" ")).toContain("补充约束三");
    expect(production).toEqual(before);
  });
  it.each(["missing-scene", "wrong-id", "wrong-order", "over-duration", "wrong-character", "invented-character", "wrong-mapping", "missing-module", "bad-enum"])("rejects %s without writing a repaired creative result", kind => {
    const value = fixture(), model = structuredClone(value.production);
    if (kind === "missing-scene") model.scenePlan.scenes.pop();
    if (kind === "wrong-id") model.scenePlan.scenes[0]!.sceneId = "unbound";
    if (kind === "wrong-order") model.scenePlan.scenes.reverse();
    if (kind === "over-duration") model.scenePlan.scenes[0]!.duration += 8;
    if (kind === "wrong-character") model.characterSystem.characters[0]!.characterId = "not-selected";
    if (kind === "invented-character") model.characterSystem.characters.push({ ...model.characterSystem.characters[0]! });
    if (kind === "wrong-mapping") model.scenePlan.shotMapping[0]!.sceneId = "other";
    if (kind === "missing-module") delete (model as Record<string, unknown>).audioSpecification;
    if (kind === "bad-enum") model.visualSpecification.primaryStyle = "unknown";
    const before = structuredClone(model);
    expect(() => validatePrdModelPayload(model, "production", PRDSchema, value.contract, value.authority.profile)).toThrow();
    expect(model).toEqual(before);
  });
  it("allows exactly one explicitly requested frame of deviation and rejects two", () => {
    const value = fixture(), model = structuredClone(value.production);
    model.scenePlan.scenes[0]!.duration += 1 / 30;
    expect(() => validatePrdProduction(model, value.contract, value.authority.profile)).not.toThrow();
    model.scenePlan.scenes[0]!.duration += 1 / 30;
    expect(() => validatePrdProduction(model, value.contract, value.authority.profile)).toThrow("PRD_SCENE_DURATION_CONFLICT");
  });
  it("accepts a 34-second scene total for a 30-second target while preserving each approved node", () => {
    const value = fixture(), model = structuredClone(value.production);
    value.contract.scenes[0]!.duration += 4;
    model.scenePlan.scenes[0]!.duration += 4;
    expect(() => validatePrdProduction(model, value.contract, value.authority.profile)).not.toThrow();
    model.scenePlan.scenes[0]!.duration += 1.1;
    value.contract.scenes[0]!.duration += 1.1;
    expect(() => validatePrdProduction(model, value.contract, value.authority.profile)).toThrow("PRD_SCENE_DURATION_CONFLICT");
  });
  it("preserves ten approved nodes and a long purpose without the obsolete PRD 8-node/200-character ceilings", () => {
    const value = fixture("P10", [3, ...Array(8).fill(5), 3]);
    value.production.scenePlan.scenes[0]!.purpose = "完整目的和动作不截断".repeat(60);
    expect(() => validatePrdModelPayload(value.production, "production", PRDSchema, value.contract, value.authority.profile)).not.toThrow();
  });
  it.each([0, 6, 10])("accepts exactly the actual host selection of %s people, without the old five-person cap", count => {
    const value = fixture("CAST", [8, 14, 8], count);
    expect(value.production.characterSystem.characters).toHaveLength(count);
    expect(() => validatePrdModelPayload(value.production, "production", PRDSchema, value.contract, value.authority.profile)).not.toThrow();
  });
  it("overrides only declared rule fields and delivers both subtitle forms", () => {
    const value = fixture(), original = { deliveryStandard: { deliverables: [{ item: "video_master", spec: "MP4/H.265, 4K", priority: "required" }],
      outputFormat: { container: "MP4", videoCodec: "H.265", audioCodec: "AAC" }, acceptanceCriteria: { visual: 0.75 } } };
    const final = authoritativeDelivery(original, value.authority.profile), standard = requirementRecord(final.deliveryStandard, "standard");
    expect(requirementRecord(standard.outputFormat, "output")).toMatchObject({ ...value.authority.profile, videoCodec: "H.265", audioCodec: "AAC" });
    expect(standard.acceptanceCriteria).toEqual({ visual: 0.75 });
    expect(standard.deliverables).toEqual([expect.objectContaining({ item: "video_master", spec: expect.stringContaining("1080p") }),
      expect.objectContaining({ item: "subtitle_burned", priority: "required" }), expect.objectContaining({ item: "subtitle_sidecar", priority: "required" })]);
    expect(original.deliveryStandard.deliverables[0]!.spec).toContain("4K");
  });
});
