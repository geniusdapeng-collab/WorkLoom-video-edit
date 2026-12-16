import { readFileSync } from "node:fs";
import { happyWanReferences, verifyHappyWanMedia } from "./happywan-reference.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { promptFieldPolicy, SHOT_FIELD_SCHEMA_V2 } from "@hyperreality/video-studio";
import { buildVideoGenPool, compiledEndpointOfProvider, submitHappyWanReference, videoGenPool } from "./providers.js";
import { getModel, providerConfigured, findFallbackModels } from "./catalog.js";
import { compileProviderRequest, compileRenderRequest, renderSha256, supportsCompiledRequest } from "./compiled-request.js";
import { estimateCost } from "./cost.js";

const env = { DASHSCOPE_API_KEY: "offline-fixture-only", HAPPYWAN_WORKSPACE_ID: "ws-test" };
const provider = () => buildVideoGenPool({ env }).get("happywan")!;
const endpoint = "https://ws-test.cn-beijing.maas.aliyuncs.com/api/v1";
const req = { prompt: "海上浮标的三盏灯从左至右依次熄灭，最后一盏重新点亮。", estimatedUnits: 30,
  params: { providerModel: "happywan", durationSec: 30, resolution: "480p", generateAudio: true, aspectRatio: "16:9" } };
const options = { workspaceId: env.HAPPYWAN_WORKSPACE_ID };
const wire = (prompt: string) => (compileProviderRequest("happywan", { ...req, prompt }, options).body.input as { prompt: string }).prompt;
afterEach(() => vi.unstubAllGlobals());
describe("HappyWan explicit text generation", () => {
  it("requires a valid, scoped setup and no automatic provider substitution", () => {
    expect(supportsCompiledRequest("happywan")).toBe(true);
    for (const bad of [{}, { ...env, HAPPYWAN_WORKSPACE_ID: "bad.invalid/" }, { ...env, DASHSCOPE_API_KEY: "sk-sp-fixture" }]) {
      expect(providerConfigured("happywan", bad)).toBe(false);
      expect(buildVideoGenPool({ env: bad }).has("happywan")).toBe(false);
    }
    expect(providerConfigured("happywan", env)).toBe(true);
    expect(videoGenPool(env)).not.toBe(videoGenPool({ ...env, HAPPYWAN_WORKSPACE_ID: "other" }));
    expect(findFallbackModels(getModel("doubao-seedance-2-5")!, 10, env)).toEqual([]);
    expect(findFallbackModels(getModel("happywan")!, 10, { VOLCENGINE_ARK_API_KEY: "fake" })).toEqual([]);
  });
  it("quotes CNY without exchange rate drift, signs the same endpoint and bytes it dispatches", async () => {
    const model = getModel("happywan")!;
    expect(estimateCost(model, { seconds: 30 }).cny).toBe(9);
    const compiled = compileRenderRequest({ script: { id: "s", project_id: "p", shot_id: "a", script_key: "k", version: 1, status: "draft", md: req.prompt },
      model, params: req.params, scope: { tenantId: "t", workspaceId: "w" }, mode: "auto", env }).compiled;
    const fetcher = vi.fn(async () => Response.json({ output: { task_id: "issued-1", task_status: "PENDING" } }));
    vi.stubGlobal("fetch", fetcher);
    expect(compiled.endpoint).toBe(endpoint + "/services/aigc/video-generation/video-synthesis");
    expect(compiledEndpointOfProvider(provider(), "happywan")).toBe(compiled.endpoint);
    expect(compiled.body).toEqual({ model: "happywan", input: { prompt: req.prompt },
      parameters: { reference_task_type: "auto", duration: 30, resolution: "480P", ratio: "16:9", audio: true } });
    expect(await provider().submit(req)).toEqual({ taskId: "issued-1" });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(compiled.endpoint, expect.objectContaining({ method: "POST", body: compiled.bodyJson,
      redirect: "error", headers: expect.objectContaining({ "X-DashScope-Async": "enable", authorization: "Bearer " + env.DASHSCOPE_API_KEY }) }));
  });
  it("condenses only unambiguous field cards and keeps timing, dialogue, ending and constraints intact", () => {
    const repeated = "同一座有三扇蓝色弧窗的黄铜灯塔，表盘指向午夜，雨水沿着镜面向下流。";
    const fields = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields;
    const source = fields.map(({ label, key }, i) => String(i+1).padStart(2,"0") + ".【" + label + "】"
      + (["scene","lighting","consistency"].includes(key) ? repeated : key === "timeline" ? "25–30秒：光束落在船头" : key === "portraits" ? "NONE" : key)).join("\n")
      + "\n【编译纪律】不许加入音乐。";
    const out = wire(source);
    expect(out.length).toBeLessThan(source.length);
    expect(out.split(repeated)).toHaveLength(2);
    for (const { label } of fields) expect(out).toContain("【" + label + "】");
    expect(out).toContain("25–30秒：光束落在船头");
    expect(out).toContain("不许加入音乐。");
    expect(wire(source + "\n手写尾句")).toBe(source + "\n手写尾句");
    expect(wire("重复。\n重复。")).toBe("重复。\n重复。");
    expect(wire("字".repeat(25000))).toHaveLength(25000);
    expect(() => wire("字".repeat(25001))).toThrow("PROMPT_TOO_LONG");
  });
  it.each([{ durationSec: -1 }, { durationSec: 46 }, { durationSec: 3.4 }, { resolution: "1080p" }, { cameraFixed: true },
    { referenceImageUrls: ["asset://person"] }, { firstFrameUrl: "https://fixture.invalid/a" }, { extra: { duration: 8 } },
    { aspectRatio: "auto" }, { seed: 42 }, { negativePrompt: "absent" }])("refuses unsupported or unbound input %j", patch => {
    expect(() => compileProviderRequest("happywan", { ...req, params: { ...req.params, ...patch } }, options)).toThrow("HAPPYWAN");
  });
  it("queries only the issued task and uses measured output seconds", async () => {
    const fetcher = vi.fn(async () => Response.json({ output: { task_id: "issued-1", task_status: "SUCCEEDED",
      video_url: "https://example.oss-cn-beijing.aliyuncs.com/v.mp4" }, usage: { output_video_duration: 30, SR: 480, fps: 24 } }));
    vi.stubGlobal("fetch", fetcher);
    expect(await provider().poll("issued-1")).toMatchObject({ status: "succeeded", actualUnits: 30 });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(endpoint + "/tasks/issued-1", expect.objectContaining({ method: "GET", redirect: "error" }));
    await expect(provider().poll("../invalid")).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(["CANCELED", "FAILED", "PENDING", "RUNNING", "UNKNOWN", "SUCCEEDED", "WRONG"])("distinguishes %s, missing or foreign receipts", async status => {
    vi.stubGlobal("fetch", async () => Response.json({ output: { task_id: "issued-1", task_status: status, message: env.DASHSCOPE_API_KEY } }));
    if (["UNKNOWN","SUCCEEDED","WRONG"].includes(status)) await expect(provider().poll("issued-1")).rejects.toThrow();
    else {
      const value = await provider().poll("issued-1");
      expect(value.status).toBe(status === "PENDING" ? "submitted" : status === "RUNNING" ? "running" : "failed");
      expect(JSON.stringify(value)).not.toContain(env.DASHSCOPE_API_KEY);
    }
    await expect(provider().poll("another")).rejects.toThrow();
  });
  it("does not retry a lost POST or echo provider credentials", async () => {
    const fetcher = vi.fn(async () => new Response(env.DASHSCOPE_API_KEY, { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(provider().submit(req)).rejects.toMatchObject({ acceptance: "unknown", message: expect.not.stringContaining(env.DASHSCOPE_API_KEY) });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("HappyWan G6-bound reference image transport", () => {
  const images = ["bridge", "fleet", "nebula", "squad"].map(scene =>
    readFileSync(new URL(`../../../../site/assets/scene-${scene}.jpg`, import.meta.url)));
  const urls = images.map(bytes => "data:image/jpeg;base64," + bytes.toString("base64"));
  const expected = images.map(image => ({ role: "reference_image", mediaType: "image/jpeg",
    bytes: image.length, sha256: renderSha256(image) }));
  const input = (values: string[]) => ({ ...req, params: { ...req.params, referenceImageUrls: values } });

  it("retains all original bytes, role and order at fetch and uses the image-only quote", async () => {
    const model = getModel("happywan")!;
    expect(model.modes).toEqual(["t2v", "r2v"]);
    expect(model.limits?.maxReferenceImages).toBe(4);
    const original = compileProviderRequest("happywan", input(urls), options);
    const sent = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ output: { task_id: "test-photos" } }));
    vi.stubGlobal("fetch", sent);
    await expect(submitHappyWanReference(provider(), input(urls), original)).resolves.toEqual({ taskId: "test-photos" });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0]).toBe(original.endpoint);
    const body = String(sent.mock.calls[0]![1].body);
    expect(renderSha256(body)).toBe(renderSha256(original.bodyJson));
    const parsed = JSON.parse(body);
    expect(parsed.parameters).toMatchObject({ reference_task_type: "reference", resolution: "480P", duration: 30 });
    expect(parsed.input.media.map(({ type, url }: { type: string; url: string }) => {
      const image = Buffer.from(url.split(",")[1]!, "base64");
      return { role: type, mediaType: url.slice(5, url.indexOf(";")), bytes: image.length, sha256: renderSha256(image) };
    })).toEqual(expected);
    expect(estimateCost(model, { seconds: 30 }).cny).toBe(9);
  });

  it("refuses stale approval, reordered, missing or swapped JPEGs before fetch", async () => {
    const approved = compileProviderRequest("happywan", input(urls), options);
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    await expect(provider().submit(input(urls))).rejects.toThrow("HappyWan");
    for (const values of [urls.slice(0, 3), [...urls].reverse(), [], [urls[0]!, urls[2]!, urls[1]!, urls[3]!]]) {
      const moved = compileProviderRequest("happywan", input(values), options);
      expect(moved.payloadHash).not.toBe(approved.payloadHash);
      expect(() => verifyHappyWanMedia(moved.body, happyWanReferences(urls))).toThrow("HAPPYWAN_REFERENCE_INVALID");
      await expect(submitHappyWanReference(provider(), input(values), approved)).rejects.toThrow("HappyWan");
    }
    await expect(submitHappyWanReference(provider(), input(urls), { ...approved, endpoint: "https://wrong.invalid" })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects malformed or repeated inputs and media without a matching declaration", () => {
    for (const values of [[urls[0]!, urls[0]!], [...urls, urls[0]!], ["https://invalid.test/a.jpg"],
      ["data:image/png;base64,AAAA"], ["data:image/jpeg;base64,AAAA"], [urls[0]! + "\n"], [""], Array<string>(1)]) {
      expect(() => compileProviderRequest("happywan", input(values), options)).toThrow("HAPPYWAN");
    }
    for (const extra of [{ referenceVideoUrls: ["https://invalid.test/v"] }, { referenceAudioUrls: ["a"] }]) {
      expect(() => compileProviderRequest("happywan", { ...req, params: { ...input(urls).params, ...extra } }, options)).toThrow("HAPPYWAN");
    }
    expect(() => wire("09.【定妆照】portrait-set://person/v1/front")).toThrow("HAPPYWAN");
    expect(() => compileProviderRequest("happywan", { ...input(urls), prompt: "09.【定妆照】NONE" }, options)).toThrow("HAPPYWAN");
  });
  it("checks measured image-only usage and rejects incompatible billing evidence", async () => {
    const usage = { input_video_duration: 0, output_video_duration: 30, duration: 30, video_count: 1, fps: 24, SR: 480, model: "happywan" };
    const send = vi.fn(async () => Response.json({ output: { task_id: "test-photos", task_status: "SUCCEEDED",
      video_url: "https://example.oss-cn-beijing.aliyuncs.com/v.mp4" }, usage }));
    vi.stubGlobal("fetch", send);
    await expect(provider().poll("test-photos")).resolves.toMatchObject({ status: "succeeded", actualUnits: 30 });
    for (const patch of [{ input_video_duration: 1 }, { duration: 31 }, { model: "happywan-prime" }, { video_count: 2 }, { SR: 720 }, { fps: 30 }]) {
      send.mockResolvedValueOnce(Response.json({ output: { task_id: "test-photos", task_status: "SUCCEEDED",
        video_url: "https://example.oss-cn-beijing.aliyuncs.com/v.mp4" }, usage: { ...usage, ...patch } }));
      await expect(provider().poll("test-photos")).rejects.toThrow("待对账");
    }
  });
});
