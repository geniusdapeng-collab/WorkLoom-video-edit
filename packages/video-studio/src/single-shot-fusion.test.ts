import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { resetCircuit } from "@workloom/base/model-router";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { bindSingleShotFusion, singleShotRequest } from "./single-shot-fusion.js";
import { bindSilentNarrativeFusion } from "./silent-fusion.js";
import { bindNoCastFusion } from "./no-cast-projection.js";
import { bindNarrativeFusionCamera } from "./narrative-camera-plan.js";

const native = createRequire(import.meta.url);
const { PromptFusionAgent } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const metadata = { pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", character: "none" },
  builtinCharacterSelection: { mode: "none" }, characters: [] };
const source = '保留原句 输出严格JSON:{"shots":[{"shotId":"SC01","fields":{...}}]}';
const rows = ["SC-05", "SC-06"].map(shotId => ({ shotId, scene: source, duration: 5, action: "光带左移", sceneType: "conflict" }));

async function fixture() {
  const agent = new PromptFusionAgent();
  const view = Object.create(agent);
  bindSilentNarrativeFusion(view);
  bindNoCastFusion(view, metadata);
  bindNarrativeFusionCamera(view, rows);
  const calls: Array<{ prompt: string; schema: Record<string, unknown> }> = [];
  view._callLLM = async (prompt: string, schema: Record<string, unknown>) => {
    calls.push({ prompt: view._getSystemPrompt() + "\n\n" + prompt, schema });
    throw new Error("test captured the native schema");
  };
  await expect(view._fuseSingleShot(rows[0], "16:9", [], {})).rejects.toThrow("test captured");
  const { prompt, schema } = calls[0]!;
  const request = singleShotRequest(prompt, schema);
  const values = Object.fromEntries(Object.keys(request.schema).map(k => [k, k === "shotId" ? "SC-05" : "实物与潮水《》 " + k + " 🌊"]));
  return { prompt, schema, request, values, view };
}

describe("private serial fusion envelope", () => {
  it("aligns the sole output template with the numbered fields without rewriting customer examples or camera facts", async () => {
    const { request, prompt, schema } = await fixture();
    const declared = Array.from(prompt.matchAll(/^\d+\. ([a-z_]+): /gmu), match => match[1]);
    expect(Object.keys(request.schema)).toEqual(["shotId", ...declared]);
    for (const part of [source, "SC-06", "光带左移", "scene≥120", "lighting≥150", "timeline≥200", "共 26 个键"]) {
      expect(request.prompt).toContain(part);
    }
    expect(request.prompt).not.toMatch(/"scale":|"movement":|"description":|按标准字段输出|仅返回本镜原格式|lighting ≥ 100/u);
    for (const fragment of ["23. bright_constraint:", "24. character_constraint:", "按标准字段输出", "lighting ≥ 100"]) {
      expect(() => singleShotRequest(prompt.replace(fragment, "changed"), schema)).toThrow("FUSION_SINGLE_");
    }
  });

  it.each([
    ['{"shotId":"SC-05" "scene":"雨"}', "FUSION_SINGLE_JSON_SYNTAX"],
    ["   ", "FUSION_SINGLE_BLANK_JSON"],
    [null, "FUSION_SINGLE_UNAVAILABLE"],
    ['{"shotId":"SC-05","scale":"MS"}', "FUSION_SINGLE_EXTRA_KEY"],
    ['{"shotId":"SC-05","scene":"雨","scene":"晴"}', "FUSION_SINGLE_RAW_MISMATCH"],
  ])("stops after one native adapter request for %j, retaining only the safe failure code", async (content, expected) => {
    const { prompt, schema, request, view } = await fixture();
    const model = "deepseek-flash", scene = "video.preproduction.plan";
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      id: "offline-fusion", object: "chat.completion", model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
      usage: { prompt_tokens: 70, completion_tokens: 40, total_tokens: 110,
        completion_tokens_details: { reasoning_tokens: 30 } },
    })));
    const adapter = new WorkloomLLMEngine({ baseUrl: "https://offline.invalid", apiKey: "fixture", model, fetchImpl });
    view._getLLMEngine = () => adapter;
    view.process = async () => {
      for (let i = 0; i < 2; i++) {
        const failure = await view._getLLMEngine().reasonStructured(prompt, schema, {});
        expect(failure).toEqual({ success: false, retryable: false, error: expected + ": 单镜生成未核实，停止本批后续请求" });
      }
    };
    bindSingleShotFusion(view);
    try {
      await expect(view.process()).rejects.toThrow(expected);
      expect(fetchImpl).toHaveBeenCalledOnce();
      const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body));
      expect(body).toMatchObject({ model, response_format: { type: "json_object" } });
      const message = body.messages[1].content;
      expect(message).toContain(source);
      expect(JSON.parse(message.split("【目标JSON结构示例】\n").at(-1))).toEqual(request.schema);
    } finally { resetCircuit(scene); }
  });
  it("preserves native 25 string values and caller material without hidden control keys", async () => {
    const { request, values } = await fixture();
    expect(request.prompt).toContain(source);
    expect(request.prompt).toContain("下一镜");
    expect(request.prompt).not.toContain('\n输出:{"shots":');
    expect(Object.keys(request.schema)).toHaveLength(26);
    expect(request.schema).not.toHaveProperty("required");
    const reply = { success: true, data: values, content: JSON.stringify(values), usage: { promptTokens: 10 } };
    const original = structuredClone(reply);
    const result = request.unpack(reply);
    expect({ shotId: result.data.shots[0]!.shotId, ...result.data.shots[0]!.fields }).toEqual(values);
    expect(reply).toEqual(original);
    expect(result.content).toBe(original.content);
  });
  it("rejects wrong ID, missing, duplicate, conflicting, invalid and extra data, template drift and non-serial schema", async () => {
    const { prompt, schema, request, values } = await fixture();
    const raw = JSON.stringify(values);
    for (const answer of [{ ...values, shotId: "SC-06" }, { ...values, scene: "" }, { ...values, scene: [] },
      { ...values, unexpected: "x" }, { ...values, audio: null }, {}, { ...values, portraits: undefined }]) {
      expect(() => request.unpack({ success: true, data: answer, content: JSON.stringify(answer) })).toThrow("FUSION_SINGLE");
    }
    for (const bad of [raw + "}", raw.slice(0, -1), raw.replace("{", '{"scene":"extra",'), raw.replace("潮水","浪")]) {
      expect(() => request.unpack({ success: true, data: values, content: bad })).toThrow("FUSION_SINGLE");
    }
    expect(() => singleShotRequest(prompt, { ...schema, shots: [{}, {}] })).toThrow("FUSION_SINGLE");
    expect(() => singleShotRequest("missing", schema)).toThrow("FUSION_SINGLE_TEMPLATE");
  });
  it("does not dispatch a truncated, repeated or later request after a failed primary call", async () => {
    const { prompt, schema, view } = await fixture();
    const send = vi.fn().mockResolvedValue({ success: false, error: "invalid response" });
    view._getLLMEngine = () => ({ reasonStructured: send });
    view.process = async () => {
      for (const text of [prompt, prompt.slice(0, 1500), prompt]) {
        expect(await view._getLLMEngine().reasonStructured(text, schema, {})).toMatchObject({ success: false, retryable: false });
      }
      expect(await view._getLLMEngine().reasonStructured("fill", { fields: {} }, {})).toMatchObject({ success: false });
      return { shots: rows, degraded: false };
    };
    bindSingleShotFusion(view);
    await expect(view.process()).rejects.toThrow("FUSION_SINGLE_UNAVAILABLE");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("uses the original native serial process, preserving the practical shot ID, timing and no-cast fields", async () => {
    const agent = new PromptFusionAgent();
    const view = Object.create(agent);
    bindSilentNarrativeFusion(view);
    bindNoCastFusion(view, metadata);
    bindNarrativeFusionCamera(view, rows);
    const marker = "无角色出场，不适用";
    const send = vi.fn().mockImplementation(async (_prompt, schema) => {
      const data = Object.fromEntries(Object.keys(schema).map(k => [k, "冷雨压低潮水，光带左移，水滴沿着金属链缓慢下滑。".repeat(10)]));
      Object.assign(data, { shotId: schema.shotId, portraits: marker, costume: marker, makeup: marker,
        character: "无人物出场，潮水退去，露出一条锈蚀的铁链，铁链末端的水珠随风摇晃，落下后在水中隐去。".repeat(2),
        dialogue: "无台词", audio: "雨滴击打水面，海水退潮，机械声在远处停歇。".repeat(7) });
      return { success: true, content: JSON.stringify(data), data };
    });
    view._getLLMEngine = () => ({ reasonStructured: send });
    bindSingleShotFusion(view);
    const result = await view.process(structuredClone(rows.slice(0, 1)), {});
    expect(result.shots[0]).toMatchObject({ shotId: "SC-05", duration: 5, portraits: marker, degraded: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1]).toHaveProperty("shotId", "SC-05");
    expect(send.mock.calls[0]![1]).not.toHaveProperty("shots");
  });
  it("keeps concurrent private scopes independent, passes fill schemas through and blocks duplicates", async () => {
    const { prompt, schema, values } = await fixture();
    const send = vi.fn().mockImplementation(async (_text, shape) => shape.shotId
      ? { success: true, data: values, content: JSON.stringify(values) } : { success: true, data: { picks: [] } });
    const shared = { _getLLMEngine: () => ({ reasonStructured: send }), process: async () => ({ shots: [] }) };
    const a = Object.create(shared), b = Object.create(shared);
    bindSingleShotFusion(a);
    bindSingleShotFusion(b);
    const call = (view: typeof a) => view._getLLMEngine().reasonStructured(prompt, schema, { timeoutMs: 7000 });
    for (const result of await Promise.all([call(a), call(b)])) expect(result.data.shots[0].shotId).toBe("SC-05");
    expect(send.mock.calls[0]![2]).toEqual({ timeoutMs: 7000 });
    expect((await call(a)).success).toBe(false);
    await expect(a.process()).rejects.toThrow("FUSION_SINGLE_DUPLICATE");
    expect((await b._getLLMEngine().reasonStructured("skill", { required: ["picks"] })).data.picks).toEqual([]);
    expect(await b.process()).toEqual({ shots: [] });
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("partial single-shot completion", () => {
  it("asks only for missing text, preserves the primary bytes and leaves a separate receipt", async () => {
    const { prompt, schema, values, view } = await fixture();
    const partial = { ...values, audio: "", transition: " " };
    const prior = { success: true, content: JSON.stringify(partial), data: partial };
    const more = { shotId: "SC-05", audio: "海水退去。", transition: "延续远处船灯的光线。" };
    const send = vi.fn().mockResolvedValueOnce(prior).mockResolvedValueOnce({ success: true, content: JSON.stringify(more), data: more });
    view._getLLMEngine = () => ({ reasonStructured: send });
    view.process = async () => view._getLLMEngine().reasonStructured(prompt, schema, { timeoutMs: 9000 });
    bindSingleShotFusion(view);
    const reply = await view.process();
    expect(reply.data.shots[0].fields).toMatchObject({ audio: more.audio, transition: more.transition, scene: values.scene });
    expect(reply.content).toBe(prior.content);
    expect(reply.completion.content).toBe(JSON.stringify(more));
    expect(send).toHaveBeenCalledTimes(2);
    const [text, shape, options] = send.mock.calls[1]!;
    expect(shape).toEqual({ shotId: "SC-05", audio: "", transition: "" });
    expect(text).toContain(source);
    expect(text).toContain(values.scene);
    expect(text).toContain("只输出缺少的字段");
    expect(text).not.toContain("共 26 个键");
    expect(options).toMatchObject({ timeoutMs: 9000, maxRetries: 1 });
  });
  it("requires exact scope and strict raw JSON on a single extra response", async () => {
    const { prompt, schema, values } = await fixture();
    const partial = { ...values };
    delete partial.audio;
    const data = { shotId: "SC-05", audio: "风吹过。" };
    for (const more of [
      { ...data, shotId: "wrong" }, { ...data, lighting: "改写" }, { ...data, audio: "" },
      { ...data, audio: [] }, { ...data, audio: null }, null, "duplicate", "unknown",
    ]) {
      const fill = more === "duplicate"
        ? { success: true, data, content: '{"shotId":"SC-05","audio":"旧","audio":"风吹过。"}' }
        : more === "unknown" ? { success: false } : { success: true, data: more, content: JSON.stringify(more) };
      const send = vi.fn().mockResolvedValueOnce({ success: true, content: JSON.stringify(partial), data: partial }).mockResolvedValueOnce(fill);
      const view = { _getLLMEngine: () => ({ reasonStructured: send }), process: async () => {
        await view._getLLMEngine().reasonStructured(prompt, schema, {});
        await view._getLLMEngine().reasonStructured(prompt, schema, {});
      } };
      bindSingleShotFusion(view);
      await expect(view.process()).rejects.toThrow("FUSION_SINGLE");
      expect(send).toHaveBeenCalledTimes(2);
    }
  });
  it("never uses targeted completion on wrong shot, extra key, invalid type, duplicate, empty or four missing keys", async () => {
    const { prompt, schema, values } = await fixture();
    for (const prior of [
      { ...values, shotId: "other", action: "" }, { ...values, foo: "x", action: "" }, { ...values, action: [] },
      { ...values, action: "", scene: "", audio: "", mood: "" }, {}, "duplicate",
    ]) {
      const send = vi.fn().mockResolvedValue(prior === "duplicate"
        ? { success: true, data: values, content: JSON.stringify(values).replace("{", '{"audio":"",') }
        : { success: true, data: prior, content: JSON.stringify(prior) });
      const view = { _getLLMEngine: () => ({ reasonStructured: send }), process: async () => {
        await view._getLLMEngine().reasonStructured(prompt, schema, {});
      } };
      bindSingleShotFusion(view);
      await expect(view.process()).rejects.toThrow("FUSION_SINGLE");
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
});
