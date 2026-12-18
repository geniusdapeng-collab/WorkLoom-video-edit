import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import {
  marketingPortraitStyleRequired, marketingPortraitStyleView, normalizeCreativeThemeContract,
} from "./creative-theme-contract.js";
import type { PrdAuthority } from "./prd-authority.js";
import { requirementThemeApprovalPayload } from "./requirement-authority.js";

type Row = Record<string, unknown>;
const { CreativeThemeGenerator } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/skills/creative-theme-generator/index.js"
) as { CreativeThemeGenerator: new () => Row & {
  generate(input: string): Promise<{ tasks: Row[] }>;
  generateConfirmationSummary(result: Row): string;
  typeResolver: { cacheEnabled: boolean };
} };
const pin = "e".repeat(64);
const request = "保留冷蓝轮廓光，参考图里支架的接口和钛纹必须拍清。";
const proposal = "低机位斜向推进，冷蓝轮廓光，背景虚化。";
const intent = "请给合成商品做一条有讲述者的展示短片，原话 null 和 ` 符号不动。";
const actor = { name: "合成人物", id: "test-person", kind: "authorized-real" };
const brief = { product: "合成商品", visualStyle: request, videoModelId: "happywan",
  duration: 30, aspectRatio: "9:16", requirements: ["前景留白，保留商品完整名称"] };
type Fixture = { pin?: unknown; product?: string; actors?: typeof actor[]; authorized?: boolean; explicit?: boolean; style?: string };

function sample(options: Fixture = {}) {
  const effectiveBrief = { ...brief, ...(options.explicit ? { products: [brief.product] } : {}) };
  const source = { characterId: actor.id, name: actor.name,
    ownerAuthorization: { basis: options.authorized === false ? "explicit-owner-authorization" : "task-bound-real-person-consent" } };
  const content = JSON.stringify({ requestedMetadata: { brief: effectiveBrief,
    _requiredProductSelection: Object.hasOwn(options, "pin") ? options.pin : pin },
    facts: { productQuery: { name: options.product ?? brief.product }, restrictions: ["研究图片不得用于生成"] } });
  // This unit models the prepared private input. The signed file path and
  // consent checks remain in Studio's original authority construction.
  const metadata = { pipelineRoute: { kind: "marketing" }, customerOriginalIntent: intent,
    builtinCharacterSelection: { mode: "builtin" }, characters: options.actors ?? [actor],
    brief: { ...effectiveBrief, visualStyle: options.style ?? request } };
  return { metadata, portraitSources: [source], marketing: { scope: { projectId: "synthetic" },
    g1Artifact: { content, sha256: pin } } } as unknown as PrdAuthority;
}

async function write(style: unknown, voice = "展示动作并保留现场环境声。") {
  const generator = new CreativeThemeGenerator();
  generator.typeResolver.cacheEnabled = false;
  const generate = vi.fn(async () => ({ success: true, content: JSON.stringify({
    type: "商业广告", description: "合成人物将物品转向窗光。", theme: "窗边展示", visual_style: style,
    dialogue_requirement: voice, special_notes: "未核实的外观要求仍有证据缺口，不得拍作既有事实。",
  }) }));
  generator.llmEngine = { generate };
  const view = marketingPortraitStyleView(generator);
  const raw = await generator.generate.call(view.receiver, intent);
  expect(generate).toHaveBeenCalledTimes(1);
  return { generator, raw, style: view.read() };
}

describe("private single-product portrait theme", () => {
  it("keeps the author's camera proposal separate from the full frozen customer brief", async () => {
    const auth = sample(), saved = structuredClone(auth);
    expect(marketingPortraitStyleRequired(auth)).toBe(true);
    const { generator, raw, style } = await write(proposal);
    const old = structuredClone(raw);
    const { result } = normalizeCreativeThemeContract(raw, auth.metadata, "已核用途限制", style);
    const task = (result.tasks as Row[])[0]!;
    expect(task.visual_style).toBe(proposal);
    expect(task.special_notes).toContain("前景留白");
    expect(task.special_notes).toContain("证据缺口");
    expect(task.special_notes).toContain("已核用途限制");
    expect(task.special_notes).toContain("硬性要求");
    expect(result._originalStoryText).toBe(intent);
    const draft = generator.generateConfirmationSummary(result);
    const joined = draft.replace(/[║\n\s]/gu, "");
    expect(joined).toContain(proposal);
    expect(joined).not.toContain("支架的接口");
    const payload = requirementThemeApprovalPayload(auth, draft);
    const frozen = JSON.parse(payload.split("```json\n")[1]!.split("\n```")[0]!);
    expect(frozen.brief).toEqual(brief);
    expect(frozen.customerOriginalIntent).toBe(intent);
    expect(auth).toEqual(saved);
    expect(raw).toEqual(old);
  });

  it.each([undefined, null, "", "   ", { visual_style: proposal }])(
    "returns missing or non-text photography to G2 without substituting a template %j", async value => {
      const { raw, style } = await write(value);
      const normalized = normalizeCreativeThemeContract(raw, sample().metadata, "", style);
      expect(normalized.result.tasks).toMatchObject([{ visual_style: "",
        special_notes: expect.stringContaining("须退修，不得用附件或模板代替") }]);
    });

  it("does not trust a template, an edited extraction, extra tasks or a degraded draft", async () => {
    const { raw, style } = await write(proposal);
    const view = marketingPortraitStyleView({ _extractFieldsWithLLM: vi.fn() });
    expect(view.read()).toEqual({ visualStyle: "" });
    const replaced = { ...raw, tasks: [{ ...raw.tasks[0], visual_style: request }] };
    expect(normalizeCreativeThemeContract(replaced, sample().metadata, "", style).result.tasks)
      .toMatchObject([{ visual_style: proposal }]);
    for (const tasks of [[], [raw.tasks[0], raw.tasks[0]],
      [{ ...raw.tasks[0], _degraded: "fallback" }]]) {
      expect(() => normalizeCreativeThemeContract({ ...raw, tasks }, sample().metadata, "", style)).toThrow("CREATIVE_THEME_UNVERIFIED");
    }
  });

  it("retains an author's unsupported assertion for actual independent review without laundering it", async () => {
    const conflict = "低角度镜头，展示未经核实的紫色部件和研究图。";
    const { raw, style } = await write(conflict);
    const normalized = normalizeCreativeThemeContract(raw, sample().metadata, "", style);
    expect(normalized.result.tasks).toMatchObject([{ visual_style: conflict }]);
  });

  it.each([{ pin: undefined }, { actors: [] }, { actors: [actor, actor] }, { authorized: false }, { explicit: true }])(
    "keeps existing behavior outside the privately bound selection %j", options => {
      const authority = sample(options);
      authority.metadata._requiredProductSelection = pin;
      expect(marketingPortraitStyleRequired(authority)).toBe(false);
      expect(normalizeCreativeThemeContract({ tasks: [{ visual_style: proposal }] }, authority.metadata).result.tasks)
        .toMatchObject([{ visual_style: request }]);
    });

  it("rejects drift in an active G1, even if customer metadata claims the selection", () => {
    for (const bad of [sample({ style: "新风格" }), sample({ pin: "malformed" }), sample({ product: "替换商品" })]) {
      expect(() => marketingPortraitStyleRequired(bad)).toThrow("CREATIVE_THEME_UNVERIFIED");
    }
    const replaced = sample();
    replaced.metadata._requiredProductSelection = "f".repeat(64);
    expect(() => marketingPortraitStyleRequired(replaced)).toThrow("CREATIVE_THEME_UNVERIFIED");
  });

  it("isolates simultaneous proposals and preserves ordinary style precedence", async () => {
    const two = "自然顶光，机位后移。";
    const calls = await Promise.all([write(proposal), write(two)]);
    for (const [i, { raw, style }] of calls.entries()) {
      const meta = sample().metadata;
      const fresh = normalizeCreativeThemeContract(raw, meta, "", style);
      expect(fresh.result.tasks).toMatchObject([{ visual_style: [proposal, two][i] }]);
      expect(normalizeCreativeThemeContract(raw, meta).result.tasks).toMatchObject([{ visual_style: request }]);
    }
  });
});
