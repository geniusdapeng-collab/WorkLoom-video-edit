/** Only caller-authorized bytes enter this process. Coordinates always refer to
 * the stored raster, matching scene-image, without EXIF autorotation. */
import { spawnSync } from "node:child_process";
import { crc32 } from "node:zlib";
import { sceneDimensions, SCENE_IMAGE_MAX_BYTES } from "./scene-image.js";

export interface Raster {
  width: number;
  height: number;
  pixels: Buffer; // straight-alpha RGBA, row-major
}

export function checkMedia(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error("ASSET_MEDIA_" + code);
}

const pixelLimit = 12_000_000;

function staticPNG(data: Buffer) {
  let idat = false;
  for (let offset = 8, count = 0; offset + 12 <= data.length && count < 8192; count++) {
    const length = data.readUInt32BE(offset);
    const type = data.toString("latin1", offset + 4, offset + 8);
    const end = offset + 8 + length;
    checkMedia(end + 4 <= data.length && crc32(data.subarray(offset + 4, end)) === data.readUInt32BE(end), "INVALID_PNG");
    checkMedia(!["acTL", "fcTL", "fdAT"].includes(type), "ANIMATION");
    checkMedia(type !== "IHDR" || (count === 0 && length === 13), "INVALID_PNG");
    if (type === "IDAT") idat = true;
    offset = end + 4;
    if (type === "IEND") return idat && length === 0 && offset === data.length;
  }
  return false;
}

function header(data: Buffer) {
  checkMedia(Buffer.isBuffer(data) && data.length > 0 && data.length <= SCENE_IMAGE_MAX_BYTES, "SIZE");
  const shape = sceneDimensions(data);
  checkMedia(shape.width * shape.height <= pixelLimit, "PIXELS");
  if (shape.codec === "png") checkMedia(staticPNG(data), "INVALID_PNG");
  return shape;
}

/** Bound total work before invoking the first decoder. */
export function checkBatch(inputs: readonly Buffer[], maxPixels: number) {
  let bytes = 0, pixels = 0;
  for (const data of inputs) {
    const { width, height } = header(data);
    bytes += data.length;
    pixels += width * height;
    checkMedia(bytes <= 96 * 1024 * 1024 && pixels <= maxPixels, "BATCH_SIZE");
  }
}

function pipe(data: Buffer, args: string[], maxBuffer: number) {
  const result = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", [
    "-nostdin", "-v", "error", "-xerror", "-max_alloc", "134217728", "-threads", "1", "-filter_threads", "1",
    "-protocol_whitelist", "pipe", ...args, "pipe:1",
  ], { input: data, maxBuffer, timeout: 15_000, env: { PATH: process.env.PATH } });
  checkMedia(!result.error && result.status === 0 && result.stdout.length > 0 && !result.stderr.length, "CODEC");
  return result.stdout;
}

export function decodeRaster(data: Buffer): Raster {
  const { codec, width, height } = header(data);
  const size = width * height * 4;
  // A second decoded frame or inconsistent decoded dimensions fails the length check.
  const pixels = pipe(data, [
    "-max_pixels", String(pixelLimit), "-err_detect", "explode", "-noautorotate", "-f", "image2pipe",
    "-c:v", codec, "-i", "pipe:0", "-map", "0:v:0", "-frames:v", "2", "-threads", "1",
    "-pix_fmt", "rgba", "-f", "rawvideo",
  ], size + 1024);
  checkMedia(pixels.length === size, "RASTER");
  return { width, height, pixels };
}

export function encodeRaster({ width, height, pixels }: Raster) {
  const png = pipe(pixels, [
    "-f", "rawvideo", "-pixel_format", "rgba", "-video_size", width + "x" + height, "-i", "pipe:0",
    "-map", "0:v:0", "-map_metadata", "-1", "-frames:v", "1", "-threads", "1",
    "-c:v", "png", "-f", "image2pipe",
  ], SCENE_IMAGE_MAX_BYTES);
  const check = decodeRaster(png);
  checkMedia(check.width === width && check.height === height && check.pixels.equals(pixels), "OUTPUT_CHANGED");
  return png;
}

/** Area filter in premultiplied space. Transparent matte RGB must not bleed into
 * the subject when a cutout is reduced for compositing. */
export function resizeRaster(source: Raster, width: number, height: number): Raster {
  if (source.width === width && source.height === height) return source;
  const pixels = Buffer.alloc(width * height * 4);
  const src = source.pixels;
  const dx = source.width / width, dy = source.height / height;
  for (let y = 0; y < height; y++) {
    const top = y * dy, bottom = Math.min((y + 1) * dy, source.height);
    for (let x = 0; x < width; x++) {
      const left = x * dx, right = Math.min((x + 1) * dx, source.width);
      let a = 0, r = 0, g = 0, b = 0;
      for (let j = Math.floor(top); j < bottom; j++) {
        const weight = Math.min(j + 1, bottom) - Math.max(j, top);
        for (let i = Math.floor(left); i < right; i++) {
          const k = (j * source.width + i) * 4;
          const alpha = weight * (Math.min(i + 1, right) - Math.max(i, left)) * src[k + 3]!;
          r += src[k]! * alpha;
          g += src[k + 1]! * alpha;
          b += src[k + 2]! * alpha;
          a += alpha;
        }
      }
      const k = (y * width + x) * 4;
      pixels[k + 3] = Math.round(a / (dx * dy));
      if (pixels[k + 3]) {
        pixels[k] = Math.round(r / a);
        pixels[k + 1] = Math.round(g / a);
        pixels[k + 2] = Math.round(b / a);
      }
    }
  }
  return { width, height, pixels };
}
