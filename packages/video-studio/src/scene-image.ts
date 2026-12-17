/** Local assets only. Pixel coordinates refer to the encoded raster, before EXIF orientation. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export const SCENE_IMAGE_MAX_BYTES = 25 * 1024 * 1024;
export type SceneRect = [number, number, number, number];
export class SceneArchiveError extends Error {
  constructor(readonly code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
  }
}
export function sceneCheck(ok: unknown, code: string): asserts ok {
  if (!ok) throw new SceneArchiveError(code);
}
export function sceneHash(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Never echo OS errors, source paths, URLs or bytes to the caller. */
export function privateFile(root: string, ref: string, limit: number): Buffer {
  sceneCheck(isAbsolute(root) && resolve(root) === root && ref.split("/").every(part =>
    /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,180}$/u.test(part) && !/[ .]$/.test(part)), "SCENE_PATH_INVALID");
  const file = join(root, ref);
  try {
    sceneCheck(realpathSync(file) === file && lstatSync(file).isFile(), "SCENE_PATH_INVALID");
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      sceneCheck(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit, "SCENE_FILE_INVALID");
      const data = readFileSync(fd);
      const current = lstatSync(file);
      sceneCheck(data.length === stat.size && stat.ino === current.ino && stat.dev === current.dev
        && realpathSync(file) === file, "SCENE_FILE_CHANGED");
      return data;
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof SceneArchiveError) throw error;
    throw new SceneArchiveError("SCENE_FILE_UNAVAILABLE");
  }
}

export function sceneDimensions(data: Buffer) {
  const check = (width: number, height: number, codec: "png" | "mjpeg") => {
    sceneCheck(width > 0 && height > 0 && width <= 16000 && height <= 16000
      && width * height <= 40_000_000, "SCENE_DIMENSIONS_INVALID");
    return { width, height, codec };
  };
  if (data.length >= 33 && data.subarray(0, 16).toString("hex") === "89504e470d0a1a0a0000000d49484452") {
    return check(data.readUInt32BE(16), data.readUInt32BE(20), "png");
  }
  sceneCheck(data.length > 16 && data.readUInt16BE(0) === 0xffd8
    && data.readUInt16BE(data.length - 2) === 0xffd9, "SCENE_IMAGE_INVALID");
  let frame: ReturnType<typeof check> | undefined;
  for (let i = 2; i + 4 < data.length;) {
    sceneCheck(data[i] === 0xff, "SCENE_IMAGE_INVALID");
    while (data[i] === 0xff) i++;
    const marker = data[i++];
    sceneCheck(marker !== undefined && i + 2 <= data.length, "SCENE_IMAGE_INVALID");
    const size = data.readUInt16BE(i);
    sceneCheck(size >= 2 && i + size <= data.length - 2, "SCENE_IMAGE_INVALID");
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      sceneCheck(!frame && size >= 11, "SCENE_IMAGE_INVALID");
      frame = check(data.readUInt16BE(i + 5), data.readUInt16BE(i + 3), "mjpeg");
    }
    if (marker === 0xda) {
      sceneCheck(frame && size >= 8 && i + size < data.length - 2, "SCENE_IMAGE_INVALID");
      return frame;
    }
    i += size;
  }
  throw new SceneArchiveError("SCENE_IMAGE_INVALID");
}

function contains(outer: SceneRect, inner: SceneRect): boolean {
  return outer[0] <= inner[0] && outer[1] <= inner[1]
    && outer[0] + outer[2] >= inner[0] + inner[2] && outer[1] + outer[3] >= inner[1] + inner[3];
}

export function sceneGeometry(data: Buffer, aspectRatio: string, view: {
  crop?: SceneRect; clearAreas?: SceneRect[]; protectedAreas?: SceneRect[];
}, safeRect?: SceneRect) {
  const { width, height, codec } = sceneDimensions(data);
  const original: SceneRect = [0, 0, width, height];
  const crop = view.crop ?? original;
  const [x, y, w, h] = crop;
  const [horizontal, vertical] = aspectRatio.split(":").map(Number);
  sceneCheck(contains(original, crop) && Math.min(w, h) >= 240 && Math.max(w, h) <= 8000
    && Math.max(w, h) <= Math.min(w, h) * 8 && w * vertical! === h * horizontal!, "SCENE_CROP_INVALID");
  sceneCheck(view.protectedAreas?.every(rect => contains(crop, rect)) ?? true, "SCENE_LANDMARK_CUT");
  sceneCheck(view.clearAreas?.every(rect => contains(original, rect)) ?? true, "SCENE_CLEAR_AREA_INVALID");
  if (safeRect) {
    // The requested rectangle is in OUTPUT pixels. Project it back into the source image.
    const source: SceneRect = [x + safeRect[0], y + safeRect[1], safeRect[2], safeRect[3]];
    sceneCheck(contains(crop, source) && view.clearAreas?.some(rect => contains(rect, source)), "SCENE_SAFE_AREA_MISSING");
  }
  return { codec, crop };
}

export function assertPreparedScene(data: Buffer, crop: SceneRect): void {
  const { width, height, codec } = sceneDimensions(data);
  sceneCheck(codec === "mjpeg" && width === crop[2] && height === crop[3], "SCENE_OUTPUT_INVALID");
}

/** Decode and crop once at inventory/lock time. Model input always uses the resulting JPEG. */
export function prepareSceneImage(data: Buffer, geometry: ReturnType<typeof sceneGeometry>): Buffer {
  const { codec, crop } = geometry;
  const [x, y, w, h] = crop;
  const result = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", [
    "-v", "error", "-xerror", "-nostdin", "-threads", "1", "-noautorotate", "-protocol_whitelist", "pipe",
    "-f", "image2pipe", "-c:v", codec, "-i", "pipe:0", "-frames:v", "1", "-map_metadata", "-1",
    "-vf", `format=yuvj444p,crop=${w}:${h}:${x}:${y}:exact=1`, "-threads", "1", "-q:v", "2", "-f", "mjpeg", "pipe:1",
  ], { input: data, timeout: 30_000, maxBuffer: SCENE_IMAGE_MAX_BYTES, env: { PATH: process.env.PATH } });
  sceneCheck(!result.error && result.status === 0 && result.stdout.length <= SCENE_IMAGE_MAX_BYTES, "SCENE_DECODE_FAILED");
  assertPreparedScene(result.stdout, crop);
  return result.stdout;
}
