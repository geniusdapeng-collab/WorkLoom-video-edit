/** Single-shot Beijing Qwen Image transport. The caller owns rights, authorization and the durable ledger. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { SCENE_IMAGE_MAX_BYTES, SceneArchiveError, sceneCheck, sceneDimensions, sceneHash } from "../../../packages/video-studio/src/scene-image.js";

const ratesFen = { "qwen-image-2.1-turbo": 10, "qwen-image-2.1-pro": 25 } as const;
export type AliyunModel = keyof typeof ratesFen;
export type AliyunInput = {
  workspaceId: string;
  prompt: string;
  model?: AliyunModel;
  width: number;
  height: number;
  references?: readonly Buffer[];
  seed?: number;
};
export type AliyunReservation = {
  apiKey: string;
  reservedFen: number;
  requestSha256: string;
  fetch?: typeof fetch;
  onResponse?: (response: AliyunResponseCapture) => void | Promise<void>;
};
export type AliyunResponseCapture = {
  requestSha256: string;
  requestId?: string;
  contentType: string;
  body: Buffer;
};
const minArea = 512 ** 2, maxArea = 2048 ** 2;
const maxEncoded = Math.ceil(SCENE_IMAGE_MAX_BYTES / 3) * 4;
const maxResponse = maxEncoded + 64 * 1024;
const inFlight = new Set<string>();
const dispatched = new WeakSet<AliyunReservation>();

export function aliyunCredentialsReady(apiKey?: string): boolean {
  return typeof apiKey === "string" && /^[!-~]{1,512}$/.test(apiKey) && !/^sk-sp-/i.test(apiKey);
}

function checkedSize(width: number, height: number) {
  sceneCheck(Number.isSafeInteger(width) && Number.isSafeInteger(height) && Math.min(width, height) >= 240
    && width * height >= minArea && width * height <= maxArea
    && Math.max(width, height) <= Math.min(width, height) * 8, "IPE_ALIYUN_SIZE");
  return { width, height };
}

/** Prefer exact scene ratios on a 16-pixel grid. Never adjust a caller's explicit width/height. */
export function aliyunSize(aspectRatio: string, safeRects: readonly (readonly number[])[] = []) {
  sceneCheck(typeof aspectRatio === "string" && /^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(aspectRatio), "IPE_ALIYUN_SIZE");
  const [x, y] = aspectRatio.split(":").map(Number) as [number, number];
  let a = x, b = y;
  while (b) [a, b] = [b, a % b];
  const w = x / a, h = y / a, area = w * h;
  const maxScale = Math.floor(Math.sqrt(maxArea / area));
  const preferred = w === h ? 1024 : Math.max(w, h) === 4 && Math.min(w, h) === 3 ? 320
    : Math.min(Math.floor(maxScale / 16), Math.round(1152 / Math.sqrt(area) / 16)) * 16;
  let factor = area * preferred ** 2 >= minArea ? preferred : maxScale;
  sceneCheck(Array.isArray(safeRects) && safeRects.length <= 1000, "IPE_ALIYUN_SAFE_RECT");
  for (const rect of safeRects) {
    sceneCheck(Array.isArray(rect) && rect.length === 4 && Array.from(rect).every((value, i) =>
      Number.isSafeInteger(value) && value >= (i < 2 ? 0 : 1) && value <= 16_000), "IPE_ALIYUN_SAFE_RECT");
    const [left, top, width, height] = rect as [number, number, number, number];
    const needed = Math.ceil(Math.max((left + width) / w, (top + height) / h));
    sceneCheck(needed <= maxScale, "IPE_ALIYUN_SAFE_RECT");
    if (needed > factor) factor = Math.min(maxScale, Math.ceil(needed / 16) * 16);
  }
  return checkedSize(w * factor, h * factor);
}

/** Decode a single raster locally, with no file/network protocols or parent credentials. */
function raster(data: Buffer, output = false) {
  const failure = output ? "IPE_ALIYUN_OUTPUT" : "IPE_ALIYUN_REFERENCE";
  sceneCheck(Buffer.isBuffer(data) && data.length >= 16
    && data.length <= (output ? SCENE_IMAGE_MAX_BYTES : 10_000_000), failure);
  let dimensions: ReturnType<typeof sceneDimensions>;
  try { dimensions = sceneDimensions(data); }
  catch { throw new SceneArchiveError(failure); }
  const { width, height, codec } = dimensions;
  const png = codec === "png";
  sceneCheck((png || !output) && Math.max(width, height) <= 8000
    && Math.max(width, height) <= 10 * Math.min(width, height), failure);
  if (png) {
    sceneCheck(data.subarray(-12).toString("hex") === "0000000049454e44ae426082", failure);
    // Reject animated PNGs, malformed chunk lengths and concatenated images.
    for (let i = 8; i < data.length;) {
      sceneCheck(i + 12 <= data.length, failure);
      const next = i + data.readUInt32BE(i) + 12;
      const kind = data.toString("latin1", i + 4, i + 8);
      sceneCheck(next <= data.length && kind !== "acTL" && (kind !== "IEND" || next === data.length), failure);
      sceneCheck(crc32(data.subarray(i + 4, next - 4)) === data.readUInt32BE(next - 4), failure);
      i = next;
    }
  }
  const decoded = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", [
    "-v", "error", "-xerror", "-nostdin", "-threads", "1", "-noautorotate", "-protocol_whitelist", "pipe",
    "-max_pixels", output ? String(maxArea) : "40000000", "-f", "image2pipe", "-c:v", codec,
    "-i", "pipe:0", "-frames:v", "2", "-threads", "1", "-f", "framehash", "pipe:1",
  ], { input: data, timeout: 15_000, maxBuffer: 64 * 1024, env: { PATH: process.env.PATH } });
  sceneCheck(!decoded.error && decoded.status === 0, failure);
  const report = decoded.stdout.toString("ascii");
  sceneCheck(report.match(/^0,/gm)?.length === 1, failure);
  return { width, height, mime: png ? "image/png" : "image/jpeg" };
}

// Verify the actual output decoder before any billable work, even without a PNG input.
const pngProbe = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAABAAAAAQBPJcTWAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");

function prepare(input: AliyunInput) {
  sceneCheck(input && Object.keys(input).every(key =>
    ["workspaceId", "prompt", "model", "width", "height", "references", "seed"].includes(key)), "IPE_ALIYUN_INPUT");
  const { workspaceId, prompt, model = "qwen-image-2.1-turbo", width, height, references = [], seed } = input;
  sceneCheck(typeof workspaceId === "string" && !/^trial$/i.test(workspaceId)
    && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(workspaceId),
    "IPE_ALIYUN_WORKSPACE");
  sceneCheck(typeof model === "string" && Object.hasOwn(ratesFen, model), "IPE_ALIYUN_MODEL");
  sceneCheck(typeof prompt === "string" && prompt.trim() && Buffer.byteLength(prompt) <= 16_384
    && !prompt.includes("\0"), "IPE_ALIYUN_PROMPT");
  sceneCheck(seed === undefined || (Number.isSafeInteger(seed) && seed >= 0 && seed <= 2_147_483_647), "IPE_ALIYUN_SEED");
  checkedSize(width, height);
  sceneCheck(Array.isArray(references) && references.length <= 10, "IPE_ALIYUN_REFERENCES");
  const images: string[] = [], referenceSha256: string[] = [];
  for (const bytes of references) {
    sceneCheck(Buffer.isBuffer(bytes) && bytes.length <= 10_000_000, "IPE_ALIYUN_REFERENCE");
    const reference = Buffer.from(bytes);
    const { mime } = raster(reference);
    images.push("data:" + mime + ";base64," + reference.toString("base64"));
    referenceSha256.push(sceneHash(reference));
  }
  if (!images.some(image => image.startsWith("data:image/png;"))) {
    try { raster(pngProbe, true); }
    catch { throw new SceneArchiveError("IPE_ALIYUN_DECODER"); }
  }
  const endpoint = "https://" + workspaceId.toLowerCase() + ".cn-beijing.maas.aliyuncs.com/compatible-mode/v1/images/generations";
  const body = JSON.stringify({
    model, prompt, size: width + "x" + height, n: 1, response_format: "b64_json",
    prompt_extend: false, watermark: false, seed,
    ...(images.length ? { image: images.length === 1 ? images[0] : images } : {}),
  });
  const requestSha256 = createHash("sha256").update(endpoint).update("\n").update(body).digest("hex");
  const quote = { model, costFen: ratesFen[model], requestSha256, width, height,
    workspaceSha256: sceneHash(workspaceId.toLowerCase()), promptSha256: sceneHash(prompt), referenceSha256 };
  return { endpoint, body, quote };
}

export function aliyunQuote(input: AliyunInput) {
  return prepare(input).quote;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function readBounded(response: Response, limit: number) {
  const length = response.headers.get("content-length");
  sceneCheck(length === null || (/^\d+$/.test(length) && Number(length) <= limit), "IPE_ALIYUN_LIMIT");
  sceneCheck(response.body, "IPE_ALIYUN_RESPONSE");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    sceneCheck(total <= limit, "IPE_ALIYUN_LIMIT");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

// Only fixed labels reach the CLI. Never echo messages, request IDs, headers or arbitrary gateway codes.
const errorKinds = new Map([
  ["invalidapikey", "INVALID_API_KEY"], ["accessdenied", "ACCESS_DENIED"],
  ["model.accessdenied", "MODEL_ACCESS_DENIED"], ["endpoint.accessdenied", "WORKSPACE_ACCESS_DENIED"],
  ["accessdenied.unpurchased", "UNPURCHASED"], ["arrearage", "ARREARAGE"],
  ["modelnotfound", "MODEL_NOT_FOUND"], ["notfound", "NOT_FOUND"],
  ["invalidparameter", "INVALID_PARAMETER"], ["internalerror.algo.invalidparameter", "INVALID_PARAMETER"],
  ["invalidrequesterror", "INVALID_REQUEST"], ["datainspectionfailed", "CONTENT_REJECTED"],
  ["throttling.ratequota", "RATE_LIMIT"], ["ratelimitexceeded", "RATE_LIMIT"],
  ["throttling.allocationquota", "QUOTA"], ["insufficientquota", "QUOTA"],
  ["internalerror", "INTERNAL_ERROR"], ["serviceunavailable", "SERVICE_UNAVAILABLE"],
]);
async function rejection(response: Response) {
  const status = Number.isSafeInteger(response.status) && response.status >= 100 && response.status <= 599
    ? response.status : 0;
  const prefix = "IPE_ALIYUN_HTTP_" + status + "_";
  try {
    const body: unknown = JSON.parse((await readBounded(response, 32 * 1024)).toString("utf8"));
    if (record(body)) {
      const error = record(body.error) ? body.error : body;
      for (const value of [error.code, body.code, error.type]) {
        if (typeof value !== "string" || value.length > 80) continue;
        const kind = errorKinds.get(value.toLowerCase().replaceAll("_", ""));
        if (kind) return new SceneArchiveError(prefix + kind);
      }
    }
  } catch {
    return new SceneArchiveError(prefix + "UNREADABLE");
  }
  return new SceneArchiveError(prefix + "UNKNOWN");
}

async function capture(response: Response, requestSha256: string, key: string): Promise<AliyunResponseCapture> {
  const body = await readBounded(response, maxResponse);
  const requestId = response.headers.get("x-request-id") ?? "";
  const contentType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  sceneCheck(!body.includes(key) && !requestId.includes(key) && !contentType.includes(key), "IPE_ALIYUN_PRIVATE");
  return { requestSha256, body, contentType, ...(validId(requestId) ? { requestId } : {}) };
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) && !/^sk-/i.test(value);
}

function decode(response: AliyunResponseCapture, quote: ReturnType<typeof aliyunQuote>) {
  sceneCheck(response && response.requestSha256 === quote.requestSha256, "IPE_ALIYUN_RESERVATION");
  const { body, requestId, contentType } = response;
  sceneCheck(Buffer.isBuffer(body) && body.length <= maxResponse && contentType === "application/json", "IPE_ALIYUN_RESPONSE");
  let result: unknown;
  try { result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { throw new SceneArchiveError("IPE_ALIYUN_RESPONSE"); }
  sceneCheck(validId(requestId) && sceneHash(requestId.toLowerCase()) !== quote.workspaceSha256
    && record(result) && result.error === undefined && result.code === undefined
    && (result.model === undefined || result.model === quote.model)
    && typeof result.created === "number" && Number.isSafeInteger(result.created) && result.created > 0
    && record(result.usage) && result.usage.image_count === 1
    && result.usage.width === quote.width && result.usage.height === quote.height
    && Array.isArray(result.data) && result.data.length === 1 && record(result.data[0])
    && result.data[0].url === undefined, "IPE_ALIYUN_RECEIPT");
  const encoded = result.data[0].b64_json;
  sceneCheck(typeof encoded === "string" && encoded.length <= maxEncoded, "IPE_ALIYUN_OUTPUT");
  const bytes = Buffer.from(encoded, "base64");
  sceneCheck(bytes.toString("base64") === encoded, "IPE_ALIYUN_OUTPUT");
  const { width, height } = raster(bytes, true);
  sceneCheck(width === quote.width && height === quote.height, "IPE_ALIYUN_DIMENSIONS");
  return { bytes, receipt: { ...quote, requestId, created: result.created, imageCount: 1 as const,
    mediaType: "image/png" as const, sha256: sceneHash(bytes), bytes: bytes.length } };
}

/** Re-parse a trusted, independently sealed private capture without another provider call. */
export function replayAliyunResponse(input: AliyunInput, response: AliyunResponseCapture) {
  return decode(response, aliyunQuote(input));
}

/** One reservation object, one POST. Uncertain outcomes retain the caller's durable reservation. */
export async function generateAliyun(input: AliyunInput, reservation: AliyunReservation) {
  sceneCheck(reservation && aliyunCredentialsReady(reservation.apiKey), "IPE_ALIYUN_CREDENTIALS");
  const { endpoint, body, quote } = prepare(input);
  sceneCheck(reservation.reservedFen === quote.costFen && reservation.requestSha256 === quote.requestSha256,
    "IPE_ALIYUN_RESERVATION");
  sceneCheck(!dispatched.has(reservation) && !inFlight.has(quote.requestSha256), "IPE_ALIYUN_DUPLICATE");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 180_000);
  dispatched.add(reservation);
  inFlight.add(quote.requestSha256);
  try {
    const response = await (reservation.fetch ?? fetch)(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + reservation.apiKey },
      body, redirect: "error", signal: controller.signal,
    });
    sceneCheck(!response.redirected && (!response.url || response.url === endpoint), "IPE_ALIYUN_HTTP_REDIRECT");
    if (response.status !== 200) throw await rejection(response);
    const result = await capture(response, quote.requestSha256, reservation.apiKey);
    if (reservation.onResponse) {
      try { await reservation.onResponse({ ...result, body: Buffer.from(result.body) }); }
      catch { throw new SceneArchiveError("IPE_ALIYUN_CAPTURE"); }
    }
    return decode(result, quote);
  } catch (error) {
    if (error instanceof SceneArchiveError) throw error;
    throw new SceneArchiveError(controller.signal.aborted ? "IPE_ALIYUN_TIMEOUT" : "IPE_ALIYUN_NETWORK");
  } finally {
    controller.abort();
    clearTimeout(timer);
    inFlight.delete(quote.requestSha256);
  }
}
