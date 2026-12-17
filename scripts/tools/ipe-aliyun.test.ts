/** Real raster decoding and request compilation, no credentials or paid requests. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aliyunCredentialsReady, aliyunQuote, aliyunSize, generateAliyun, replayAliyunResponse,
  type AliyunInput, type AliyunReservation, type AliyunResponseCapture,
} from "./lib/ipe-aliyun.mts";

const input: AliyunInput = { workspaceId: "llm-synthetic", width: 512, height: 512, prompt: "虚构的晨雾江岸，石桥在左。\n不画人。", seed: 0 };
const key = "fixture-only-no-credential";
const endpoint = "https://llm-synthetic.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/images/generations";
const headers = { "x-request-id": "synthetic-001", "content-type": "application/json; charset=UTF-8" };
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const usage = { image_count: 1, width: 512, height: 512 };
const created = 1_788_339_600;
let png: Buffer, jpeg: Buffer, other: Buffer;
function fixture(codec: "png" | "mjpeg", size: string) {
  const result = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", [
    "-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc=size=" + size + ":rate=1",
    "-threads", "1", "-frames:v", "1", "-f", "image2pipe", "-c:v", codec, "pipe:1",
  ], { env: { PATH: process.env.PATH }, timeout: 15_000, maxBuffer: 5 * 1024 ** 2 });
  if (result.status !== 0 || !result.stdout.length) throw new Error("offline image fixture unavailable");
  return result.stdout;
}
const packet = (image = png) => ({ created, usage, data: [{ b64_json: image.toString("base64") }] });
const success = () => Response.json(packet(), { headers });
function reserve(request: AliyunInput, fetch: typeof globalThis.fetch): AliyunReservation {
  const { costFen, requestSha256 } = aliyunQuote(request);
  return { apiKey: key, reservedFen: costFen, requestSha256, fetch };
}
beforeAll(() => {
  png = fixture("png", "512x512");
  jpeg = fixture("mjpeg", "512x512");
  other = fixture("png", "640x480");
});
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Network is forbidden"); }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  const network = globalThis.fetch;
  vi.unstubAllGlobals();
  expect(network).not.toHaveBeenCalled();
});

describe("Beijing Qwen Image, one billed output per reservation", () => {
  it.each([
    ["16:9", 1536, 864], ["9:16", 864, 1536], ["1:1", 1024, 1024],
    ["4:3", 1280, 960], ["3:4", 960, 1280], ["1920:1080", 1536, 864],
  ] as const)("preserves %s exactly", (ratio, width, height) => {
    expect(aliyunSize(ratio)).toEqual({ width, height });
  });
  it("expands before quotation to contain every title rectangle or stops at the pixel cap", () => {
    expect(aliyunSize("16:9", [[1500, 800, 36, 64]])).toEqual({ width: 1536, height: 864 });
    expect(aliyunSize("16:9", [[1500, 800, 100, 100], [0, 1120, 50, 32]])).toEqual({ width: 2048, height: 1152 });
    expect(aliyunSize("9:16", [[1500, 2560, 30, 160]])).toEqual({ width: 1530, height: 2720 });
    for (const rect of [[0, 0, 2721, 100], [0, 1529, 30, 2], [0, -1, 1, 1], [0, 0, 0, 1], [0, 1, 1.5, 2], [1, 2, 3]]) {
      expect(() => aliyunSize("16:9", [rect])).toThrow("IPE_ALIYUN_SAFE_RECT");
    }
  });
  it("keeps the ratio for nonstandard shapes and rejects unrepresentable scenes", () => {
    for (const ratio of ["8:1", "1:8", "21:9", "33:17", "997:991"]) {
      const [x, y] = ratio.split(":").map(Number) as [number, number];
      const { width, height } = aliyunSize(ratio);
      expect(width * y).toBe(height * x);
      expect(width * height).toBeGreaterThanOrEqual(512 ** 2);
      expect(width * height).toBeLessThanOrEqual(2048 ** 2);
    }
    for (const ratio of ["", "0:1", "9:1", "1:9", "9999:9998", "16/9", "16:9\n"]) {
      expect(() => aliyunSize(ratio)).toThrow("IPE_ALIYUN_SIZE");
    }
  });
  it("binds the exact billed body and workspace, captures privately, replays locally and redacts the receipt", async () => {
    const transport = vi.fn<typeof fetch>(async () => success());
    const auth = reserve(input, transport);
    const captures: AliyunResponseCapture[] = [];
    auth.onResponse = async value => { captures.push(value); };
    const output = await generateAliyun(input, auth);
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(endpoint);
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: {
      Authorization: "Bearer " + key, "Content-Type": "application/json",
    } });
    expect(JSON.parse(String(init?.body))).toEqual({ model: "qwen-image-2.1-turbo", prompt: input.prompt, size: "512x512",
      seed: 0, n: 1, response_format: "b64_json", watermark: false, prompt_extend: false });
    expect(output.bytes.equals(png)).toBe(true);
    expect(output.receipt).toEqual({ model: "qwen-image-2.1-turbo", costFen: 10, requestSha256: hash(endpoint + "\n" + init?.body),
      requestId: headers["x-request-id"], created, imageCount: 1, mediaType: "image/png", sha256: hash(png), bytes: png.length,
      workspaceSha256: hash(input.workspaceId), promptSha256: hash(input.prompt), referenceSha256: [], width: 512, height: 512 });
    for (const text of [input.workspaceId, key, input.prompt, "base64", "https://"]) {
      expect(JSON.stringify(output.receipt)).not.toContain(text);
    }
    expect(captures).toHaveLength(1);
    expect(captures[0]!.body.toString()).toBe(JSON.stringify(packet()));
    expect(replayAliyunResponse(input, captures[0]!).receipt).toEqual(output.receipt);
    expect(() => replayAliyunResponse({ ...input, prompt: "另一任务" }, captures[0]!)).toThrow("IPE_ALIYUN_RESERVATION");
    await expect(generateAliyun(input, auth)).rejects.toThrow("IPE_ALIYUN_DUPLICATE");
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it.each([1, 2, 10])("sends %i ordered local references under the Pro single-image quote", { timeout: 30_000 }, async n => {
    const references = Array.from({ length: n }, (_, i) => i % 2 ? png : jpeg);
    const request = { ...input, workspaceId: "ws-synthetic", model: "qwen-image-2.1-pro" as const, references, seed: 2_147_483_647 };
    const transport = vi.fn<typeof fetch>(async () => success());
    const result = await generateAliyun(request, reserve(request, transport));
    const data = references.map(b => "data:image/" + (b === jpeg ? "jpeg" : "png") + ";base64," + b.toString("base64"));
    expect(result.receipt.costFen).toBe(25);
    expect(result.receipt.referenceSha256).toEqual(references.map(hash));
    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(endpoint.replace("llm-", "ws-"));
    expect(JSON.parse(String(init?.body))).toMatchObject({ n: 1, image: n === 1 ? data[0] : data,
      size: "512x512", model: request.model, seed: request.seed });
  });
  it("accepts the maximum area with a single 2048-square output", async () => {
    const large = fixture("png", "2048x2048");
    const request = { ...input, width: 2048, height: 2048 };
    const auth = reserve(request, async () => Response.json({ ...packet(large),
      usage: { image_count: 1, width: 2048, height: 2048 } }, { headers }));
    expect((await generateAliyun(request, auth)).receipt).toMatchObject({ costFen: 10, sha256: hash(large) });
  });
  it("blocks malformed requests, foreign domains, hidden overrides and unavailable local decoders before submission", () => {
    const invalid = [
      { workspaceId: "trial" }, { workspaceId: "host.invalid" }, { workspaceId: "-host" }, { workspaceId: "ws@host" },
      { workspaceId: "ws/extra" }, { workspaceId: "a".repeat(64) }, { model: "toString" }, { model: "qwen-image-3.0-pro" },
      { n: 2 }, { endpoint }, { response_format: "url" }, { seed: -1 }, { seed: 2_147_483_648 }, { seed: 0.5 },
      { width: 511 }, { width: 2049, height: 2048 }, { width: 2304, height: 256 }, { width: 1536, height: 224 },
      { prompt: "   " }, { prompt: "a\0b" }, { prompt: "字".repeat(6000) },
      { references: [Buffer.alloc(10_000_001)] }, { references: Array(11).fill(png) },
      { references: ["https://example.invalid/image.png"] }, { references: [Buffer.from("not an image")] },
      { references: [png.subarray(0, -8)] }, { references: [Buffer.concat([png, png])] },
      { references: [Buffer.concat([jpeg, jpeg])] }, { references: [fixture("png", "1024x64")] },
    ];
    for (const bad of invalid) expect(() => aliyunQuote({ ...input, ...bad } as AliyunInput)).toThrow(/IPE_ALIYUN_/);
    vi.stubEnv("WL_FFMPEG", "/nonexistent-fixture/ffmpeg");
    expect(() => aliyunQuote(input)).toThrow("IPE_ALIYUN_DECODER");
  });
  it("refuses invalid credentials, stale bytes, workspace or order and even over-reservations", async () => {
    const transport = vi.fn<typeof fetch>(async () => success());
    const request = { ...input, references: [jpeg, png] };
    const auth = reserve(request, transport);
    for (const apiKey of ["", "sk-sp-not-a-real-key", "broken key", "token\n", "非英文"]) {
      expect(aliyunCredentialsReady(apiKey)).toBe(false);
      await expect(generateAliyun(request, { ...auth, apiKey })).rejects.toThrow("IPE_ALIYUN_CREDENTIALS");
    }
    for (const reservedFen of [0, 9, 11, 10.1]) {
      await expect(generateAliyun(request, { ...auth, reservedFen })).rejects.toThrow("IPE_ALIYUN_RESERVATION");
    }
    for (const change of [{ workspaceId: "ws-new" }, { seed: 1 }, { prompt: "日落" }, { references: [png, jpeg] },
      { references: [jpeg, other] }, { references: [] }]) {
      await expect(generateAliyun({ ...request, ...change }, auth)).rejects.toThrow("IPE_ALIYUN_RESERVATION");
    }
    expect(transport).not.toHaveBeenCalled();
  }, 30_000);
  it("rejects concurrent copies and a replay of the same ambiguous attempt, without retrying", async () => {
    const transport = vi.fn<typeof fetch>(async () => { throw new Error("echo " + key); });
    const auth = reserve(input, transport);
    const first = generateAliyun(input, auth);
    const second = generateAliyun(input, { ...auth });
    await expect(first).rejects.toThrow(/^IPE_ALIYUN_NETWORK$/);
    await expect(second).rejects.toThrow("IPE_ALIYUN_DUPLICATE");
    await expect(generateAliyun(input, auth)).rejects.toThrow("IPE_ALIYUN_DUPLICATE");
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("aborts a stalled POST and never resubmits", async () => {
    vi.useFakeTimers();
    const transport = vi.fn<typeof fetch>(async (_url, init) => new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("private connection detail")));
    }));
    const pending = expect(generateAliyun(input, reserve(input, transport))).rejects.toThrow("IPE_ALIYUN_TIMEOUT");
    await vi.advanceTimersByTimeAsync(180_000);
    await pending;
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("keeps the original incompatible receipt for offline diagnosis and rejects a failed private write", async () => {
    const body = { ...packet(), usage: { ...usage, image_count: "1" } };
    const transport = vi.fn<typeof fetch>(async () => Response.json(body, { headers }));
    const captures: AliyunResponseCapture[] = [];
    await expect(generateAliyun(input, { ...reserve(input, transport), onResponse: response => {
      captures.push(response);
    } })).rejects.toThrow("IPE_ALIYUN_RECEIPT");
    expect(captures[0]?.requestId).toBe(headers["x-request-id"]);
    expect(JSON.parse(captures[0]!.body.toString())).toEqual(body);
    expect(() => replayAliyunResponse(input, captures[0]!)).toThrow("IPE_ALIYUN_RECEIPT");
    expect(transport).toHaveBeenCalledTimes(1);
    await expect(generateAliyun(input, { ...reserve(input, async () => success()),
      onResponse: async () => { throw new Error("private directory detail"); } })).rejects.toThrow(/^IPE_ALIYUN_CAPTURE$/);
  });
  it("refuses untrusted transport, redirects, excess bytes, HTML and echoed keys", async () => {
    for (const [response, code] of [
      [new Response("ignored", { status: 429 }), "HTTP"],
      [Response.redirect("https://example.invalid"), "HTTP"],
      [new Response(null, { headers }), "RESPONSE"],
      [new Response("invalid", { headers }), "RESPONSE"],
      [new Response(JSON.stringify(packet()), { headers: { ...headers, "content-type": "text/html" } }), "RESPONSE"],
      [new Response("{}", { headers: { ...headers, "content-length": "9999999999" } }), "LIMIT"],
      [new Response(Buffer.alloc(36 * 1024 ** 2), { headers }), "LIMIT"],
      [Response.json({ key }, { headers }), "PRIVATE"],
    ] as const) {
      const transport = vi.fn<typeof fetch>(async () => response);
      await expect(generateAliyun(input, reserve(input, transport))).rejects.toThrow("IPE_ALIYUN_" + code);
      expect(transport).toHaveBeenCalledTimes(1);
    }
  }, 15_000);
  it.each([
    [401, { error: { code: "invalid_api_key", message: key, type: "invalid_request_error" } }, "INVALID_API_KEY"],
    [403, { error: { code: "AccessDenied", message: input.workspaceId } }, "ACCESS_DENIED"],
    [403, { code: "Endpoint.AccessDenied" }, "WORKSPACE_ACCESS_DENIED"],
    [403, { code: "Arrearage" }, "ARREARAGE"],
    [404, { code: "ModelNotFound" }, "MODEL_NOT_FOUND"],
    [429, { error: { type: "insufficient_quota" } }, "QUOTA"],
    [429, { error: { code: "Throttling.RateQuota" } }, "RATE_LIMIT"],
    [400, { error: { code: "InvalidParameter", param: key } }, "INVALID_PARAMETER"],
    [400, { code: "DataInspectionFailed" }, "CONTENT_REJECTED"],
    [500, { code: "InternalError" }, "INTERNAL_ERROR"],
    [502, { code: "AccessDenied." + key, message: input.prompt }, "UNKNOWN"],
    [503, { error: { code: "constructor", type: key } }, "UNKNOWN"],
    [503, { error: { code: "ServiceUnavailable", message: "x".repeat(32768) } }, "UNREADABLE"],
  ] as const)("limits HTTP %i diagnostics to a fixed category, case %#", async (status, body, category) => {
    const transport = vi.fn<typeof fetch>(async () => Response.json(body, { status, headers: { "x-request-id": key } }));
    const capture = vi.fn();
    await expect(generateAliyun(input, { ...reserve(input, transport), onResponse: capture }))
      .rejects.toMatchObject({ code: "IPE_ALIYUN_HTTP_" + status + "_" + category,
        message: "IPE_ALIYUN_HTTP_" + status + "_" + category });
    expect(capture).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("requires one genuine PNG, coherent usage, model and request id with matching pixels", async () => {
    const corrupt = Buffer.from(png);
    corrupt[40] = corrupt[40]! ^ 1;
    for (const [body, code] of [
      [{ ...packet(), error: { message: "private" } }, "RECEIPT"],
      [{ ...packet(), created: 0 }, "RECEIPT"],
      [{ ...packet(), model: "other" }, "RECEIPT"],
      [{ ...packet(), usage: { ...usage, image_count: 2 } }, "RECEIPT"],
      [{ ...packet(), usage: { ...usage, width: 513 } }, "RECEIPT"],
      [{ ...packet(), data: [] }, "RECEIPT"],
      [{ ...packet(), data: [...packet().data, ...packet().data] }, "RECEIPT"],
      [{ ...packet(), data: [{ url: "https://example.invalid/result.png", ...packet().data[0] }] }, "RECEIPT"],
      [{ ...packet(), data: [{ b64_json: png.toString("base64") + "?" }] }, "OUTPUT"],
      [packet(corrupt), "OUTPUT"], [packet(jpeg), "OUTPUT"], [packet(other), "DIMENSIONS"],
    ] as const) {
      const transport = vi.fn<typeof fetch>(async () => Response.json(body, { headers }));
      await expect(generateAliyun(input, reserve(input, transport))).rejects.toThrow("IPE_ALIYUN_" + code);
      expect(transport).toHaveBeenCalledTimes(1);
    }
    for (const requestId of ["", "sk-fake", "http://example.invalid/", input.workspaceId]) {
      const transport = async () => Response.json(packet(), { headers: { ...headers, "x-request-id": requestId } });
      await expect(generateAliyun(input, reserve(input, transport))).rejects.toThrow("IPE_ALIYUN_RECEIPT");
    }
  }, 15_000);
});
