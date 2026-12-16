/** Ordered references are identities. A malformed entry must never be filtered out or silently retried as text. */
import { createHash } from "node:crypto";
import { SubmissionError } from "./submission-ledger.js";

const JPEG = "data:image/jpeg;base64,";
const MAX_BYTES = 25 * 1024 * 1024; // The stricter existing G6 asset limit.
export const HAPPY_WAN_MAX_REFERENCE_IMAGES = 50;
export interface HappyWanReference {
  role: "reference_image"; mediaType: "image/jpeg"; sha256: string; bytes: number;
}

function reject(): never {
  throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID",
    `须按 G6 顺序传入 1–${HAPPY_WAN_MAX_REFERENCE_IMAGES} 张不同的已审 JPEG 原图，不能改用地址、替换或漏图`);
}

/** Check the encoded frame dimensions without decoding a large bitmap or changing any image bytes. */
function checkJpeg(bytes: Buffer): void {
  if (bytes.length < 16 || bytes.length > MAX_BYTES || bytes.readUInt16BE(0) !== 0xffd8
    || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) reject();
  let frame = false;
  for (let i = 2; i + 4 < bytes.length;) {
    if (bytes[i] !== 0xff) reject();
    while (bytes[i] === 0xff) i++;
    const marker = bytes[i++];
    if (marker === undefined || i + 2 > bytes.length) reject();
    const size = bytes.readUInt16BE(i);
    if (size < 2 || i + size > bytes.length - 2) reject();
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || size < 11) reject();
      const height = bytes.readUInt16BE(i + 3), width = bytes.readUInt16BE(i + 5);
      const small = Math.min(height, width), large = Math.max(height, width);
      if (small < 240 || large > 8000 || large > small * 8) reject();
      frame = true;
    }
    if (marker === 0xda) {
      if (!frame || size < 8 || i + size >= bytes.length - 2) reject();
      return;
    }
    i += size;
  }
  reject();
}

export function happyWanReferences(urls: unknown): HappyWanReference[] {
  if (!Array.isArray(urls) || urls.length < 1 || urls.length > HAPPY_WAN_MAX_REFERENCE_IMAGES) reject();
  const seen = new Set<string>();
  return Array.from(urls, url => {
    if (typeof url !== "string" || !url.startsWith(JPEG)
      || url.length > JPEG.length + Math.ceil(MAX_BYTES / 3) * 4) reject();
    const encoded = url.slice(JPEG.length);
    const bytes = Buffer.from(encoded, "base64");
    if (encoded !== bytes.toString("base64")) reject();
    checkJpeg(bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (seen.has(sha256)) reject();
    seen.add(sha256);
    return { role: "reference_image", mediaType: "image/jpeg", bytes: bytes.length, sha256 };
  });
}

/** Read the serialized POST again. Count, role, order and JPEG bytes must match the signed source. */
export function verifyHappyWanMedia(body: Record<string, unknown>, approved: HappyWanReference[]): void {
  const input = body.input as { media?: unknown } | undefined;
  const params = body.parameters as { reference_task_type?: unknown } | undefined;
  const media = input?.media;
  if (!approved.length) {
    if (media !== undefined || params?.reference_task_type !== "auto") reject();
    return;
  }
  if (!Array.isArray(media) || media.length !== approved.length || params?.reference_task_type !== "reference") reject();
  const actual = happyWanReferences(media.map(entry => {
    if (!entry || entry.type !== "reference_image" || Object.keys(entry).length !== 2) reject();
    return entry.url;
  }));
  for (const [index, image] of actual.entries()) {
    const expected = approved[index];
    if (expected?.role !== image.role || expected.mediaType !== image.mediaType
      || expected.sha256 !== image.sha256 || expected.bytes !== image.bytes) reject();
  }
}
