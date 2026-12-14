import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import type { PromptCompileOptions } from "@hyperreality/video-studio";
import { applyCinematicFusion, planCinematicSkills, readCinematicDirectives } from "@hyperreality/video-studio";
import { evaluatePromptPackage, SEMANTIC_QUALITY_CHECK_IDS, type SemanticQualityReviewer } from "./prompt-quality-gate.js";
import { compileProviderRequest, verifiedProviderPrompt } from "./gen/compiled-request.js";
import { cinematicDelivery } from "./gen/cinematography-evidence.js";

// Use complete, compiler-valid prompts. A deliberately permissive reviewer
// isolates the host checks even when a model approves a repeated hallucination.
const fields: Record<string, unknown> = {
  director_instruction: "写实纪录片方向，讲清人物与水面的关系。",
  constraint: "9:16画幅，1080x1920，30fps，MP4格式。",
  baseline: "电影级写实质感。",
  scene: "清晨临水回廊，薄雾贴着水面。",
  lighting: "侧后方晨光与水面反射补光。",
  camera_movement: "固定机位，轻微呼吸感。",
  character: "林夏穿着浅色亚麻衬衫。",
  action: "林夏停在栏杆旁触摸木纹。",
  portraits: "NONE",
  dialogue: "无台词；只保留水声与鸟鸣。",
  negative: "no text, no watermark, no duplicate person",
  consistency: "保持林夏和回廊空间一致。",
  composition: "竖版三分构图，人物位于右侧。",
  color_palette: "冷灰水面与浅木色回廊。",
  depth_of_field: "中景清晰，近处栏杆轻微虚化。",
  timeline: "T00:00至T00:05，T00:04停稳。",
  mood: "安静、克制。",
  bright_constraint: "面部与水面反光清晰。",
  character_constraint: "只出现林夏一个主体。",
  costume: "浅色亚麻衬衫与深色长裤。",
  props: "木质栏杆、薄雾、水面落叶。",
  pacing: "前段慢，后段停稳。",
  audio: "水声、鸟鸣、脚步声。",
  makeup: "自然裸妆。",
  transition: "硬切入镜。",
};

const model: PromptCompileOptions["model"] = {
  modelId: "doubao-seedance-2-5",
  provider: "seedance",
  providerModel: "doubao-seedance-2-5-260628",
  version: "test",
  modes: ["t2v"],
  durationSec: { min: 4, max: 30 },
  aspectRatios: ["9:16"],
  resolutions: ["1080p"],
  maxReferenceImages: 30,
  maxPromptChars: 4000,
};

const compile: PromptCompileOptions = {
  delivery: { aspectRatio: "9:16", resolution: "1080p", fps: 30, format: "mp4", generateAudio: true },
  model,
  assets: [],
};

const source = {
  shotId: "S01",
  sceneType: "content",
  duration: 5,
  fields,
  portraits: fields.portraits,
};

const router = createRequire(import.meta.url)("../../../../vendor/supermickey/hyperreality-system/skills/hollywood-cinematography/cinematography-skill-router.js");
type Row = Record<string, unknown>;
const pass: SemanticQualityReviewer["review"] = async ({ shot }) => ({
  shotId: shot.shotId,
  commonSense: [{field:"scene", evidence:String((shot.fields as Row).scene).slice(0,30), expectation:"现场地面与周围环境处于同一重力场，物体保持支撑。", verdict:"plausible"}],
  checks: SEMANTIC_QUALITY_CHECK_IDS.map((id, i) => {
    const field = ["scene", "props", "camera_movement", "lighting", "action"][i]!;
    return { id, pass: true, field, evidence: (shot.fields as Row)[field] };
  }),
});
const shot = (patch: Row, shotId = "S01") => ({ ...source, shotId, fields: { ...fields, ...patch } });
const evaluate = (shots: Row[], brief = {}, repair?: SemanticQualityReviewer["repair"]) =>
  evaluatePromptPackage({ mode: "enforce", projectId: "local", runId: "fixture", stageRunId: "fixture", revision: 1,
    shots: shots.map(source => ({ source, compile })), reviewer: { review: pass, repair },
    upstreamContext: { brief, pipelineKind: "narrative" } });

describe("G6 实物、连戏与摄影动作独立复核", () => {
  it.each(["花瓶带有绒毛", "木梁覆盖鳞片", "金属板的分子结构清晰可见", "台灯额外长出一套齿轮"])(
    "模型全票通过也不能把多个字段的重复当作事实 %s", async text => {
      const result = await evaluate([shot({ props: text, consistency: text })]);
      expect(result.g6Eligible).toBe(false);
      expect(result.findings.filter(x => x.code === "PHYSICAL_TRAIT_UNGROUNDED").map(x => x.field).sort())
        .toEqual(["consistency", "props"]);
    });
  it("客户明确要求的幻想特征只在同一个承载物上生效", async () => {
    const request = { description: "幻想世界的花瓶带有绒毛。" };
    expect((await evaluate([shot({ props: "花瓶带有绒毛" })], request)).g6Eligible).toBe(true);
    expect((await evaluate([shot({ props: "杯子带有绒毛" })], request)).g6Eligible).toBe(false);
  });
  it("只改诊断字段，只重试一次，重新引入其他风险仍封锁", async () => {
    const dirty = shot({ props: "栏杆覆盖鳞片" });
    for (const [value, expected] of [["木质栏杆表面有微弱反光", true], ["栏杆长出一排齿轮", false]] as const) {
      const repair = vi.fn<NonNullable<SemanticQualityReviewer["repair"]>>(async () =>
        ({ changes: [{ field: "props", value, reason: "更正道具物性" }] }));
      const result = await evaluate([dirty], {}, repair);
      expect(repair).toHaveBeenCalledOnce();
      expect(repair.mock.calls[0]![0].allowedFields).toEqual(["props"]);
      expect(result.g6Eligible).toBe(expected);
      expect(dirty.fields.props).toBe("栏杆覆盖鳞片");
    }
  });
  it("同一主体跨镜材质改变仅阻断冲突镜", async () => {
    const res = await evaluate([shot({consistency:"同一盏台灯材质为黄铜"}), shot({consistency:"台灯材质为玻璃"}, "S02")]);
    expect(res.shotOutcomes.map(o => o.status)).toEqual(["accepted", "quarantined"]);
    expect(res.findings).toContainEqual(expect.objectContaining({shotId:"S02",code:"PHYSICAL_ANCHOR_DRIFT"}));
  });
  it("真实导演卡入选后，改写丢指令或把风改成无风都不能通过", async () => {
    const raw = { ...shot({ action: "阵风从左向右掠过，树叶翻起露出叶背，再顺着风向落回原处。",
      camera_movement: "固定低机位，焦点锁定近处。", scene: "无人山谷的清晨空镜。", character: "无人出场，树叶在前景。",
      mood: "静谧" }), genre: "documentary" };
    const [plan] = (await planCinematicSkills([raw], {}, router, { noCast: true, llmCaller: async prompt => {
      const cards: { operation: string; file: string }[] = JSON.parse(prompt.split("候选：").at(-1)!.split("\n")[0]!);
      return { picks: [{file:cards.find(c => c.operation === "wind")!.file, reason:"以风作前后景衔接。"}] };
    }})).values();
    const bound = applyCinematicFusion(raw, plan!);
    expect(readCinematicDirectives(bound)[0]?.kind).toBe("wind");
    const run = (patch: Row) => evaluate([{ ...bound, fields: { ...bound.fields as Row, ...patch } }]);
    expect((await run({})).g6Eligible).toBe(true);
    expect((await run({ director_instruction:"只写风景" })).findings)
      .toContainEqual(expect.objectContaining({ code:"HARD_CINEMATIC_DIRECTIVE_LOST" }));
    expect((await run({ action:"四周无风，前后景树叶完全静止。" })).findings)
      .toContainEqual(expect.objectContaining({ code:"PHYSICAL_CINEMATIC_CONFLICT", field:"action" }));
  });
});


describe("最终正文与摄影动作回读", () => {
  it("对照五条编译路径，不能用原脚本、负面词或额外参数证明动作送达", async () => {
    const original = { ...shot({ scene:"无人山谷的清晨空镜。", character:"无人，树木。", mood:"静谧",
      camera_movement:"固定机位，焦点锁定近处。", action:"阵风吹动叶背，树梢依次起伏。" }), genre:"documentary" };
    const [plan] = (await planCinematicSkills([original], {}, router, { noCast:true })).values();
    const bound = applyCinematicFusion(original, plan!);
    const result = await evaluate([bound]);
    expect(result.g6Eligible).toBe(true);
    const {contract, source:approved} = result.shotContracts[0]!;
    const prompt = contract.prompt;
    const native = { ...approved, prompt };
    const report = router.inspectSkillEvidence(native);
    expect(report.status).toBe("passed");
    const stages = { directorSkills:{ details:[report] }, productionEngine:{ prompts:[native] } };
    for (const provider of ["happywan", "seedance", "seedream", "higgsfield", "muapi"]) {
      const compiled = compileProviderRequest(provider,{prompt,estimatedUnits:5,params:{
        providerModel: provider, durationSec:5, resolution:"480p", aspectRatio:"16:9",
      }},{workspaceId:"offline"});
      const read = (data = stages) => cinematicDelivery(data, original.shotId, prompt, compiled, compiled.payloadHash);
      const observed = read();
      expect(observed.status).toBe("retained");
      expect(observed.skills.length).toBeGreaterThan(0);
      expect(observed.visualReview).toBe("unverified");
      expect(JSON.stringify(observed)).not.toContain("无人山谷");
      const forged = structuredClone(stages);
      forged.directorSkills.details[0].skills[0].instructionHash = "f".repeat(64);
      expect(read(forged).status).toBe("unverified");
      const mismatch = { ...compiled, bodyJson:JSON.stringify({negative_prompt:prompt}) };
      expect(()=>verifiedProviderPrompt(mismatch, compiled.payloadHash, prompt)).toThrow("PROVIDER_TEXT_MISMATCH");
      expect(cinematicDelivery(stages, original.shotId, prompt, mismatch, compiled.payloadHash).status).toBe("unverified");
      expect(cinematicDelivery(stages, original.shotId, prompt, compiled, "0".repeat(64)).status).toBe("unverified");
      expect(cinematicDelivery({}, original.shotId, prompt, compiled, compiled.payloadHash).status).toBe("unverified");
    }
  });
});
