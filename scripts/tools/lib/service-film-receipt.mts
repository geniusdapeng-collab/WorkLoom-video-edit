/** Verify a finished remote render. The public key comes from the authenticated
 * product channel, never from the document or the caller's shot descriptions. */
import { createHash, createPublicKey, verify } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HASH = /^[0-9a-f]{64}$/;
const id = (value: unknown): value is string => typeof value === "string"
  && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(value) && !value.includes("..");
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const clipMax = 300 * 1024 * 1024;
function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error("SERVICE_SOURCE_" + code);
}

interface Clip {
  shotId: string; durationSec: number; promptSha256: string; sha256: string; bytes: number;
  taskId: string; jobId: string; scriptId: string; assetId: string; qualificationId: string;
  requestHash: string; payloadHash: string; modelId: string; provider: string;
}
interface Receipt {
  payload: { schemaVersion: string; projectId: string; tenantId: string; workspaceId: string;
    runId: string; attempt: number; stageRunId: string; outputSha256: string; shotlistSha256: string;
    promptsSha256: string; shots: Clip[] };
  signature: string;
}
interface Source {
  projectId: string; shotlist: Record<string, unknown>; shotlistSha256: string;
  clipDir: string; publicKey?: string;
}

function validSignature(pin: string, body: unknown, signature: unknown) {
  const key = createPublicKey({ format: "der", type: "spki", key: Buffer.from(pin, "base64") });
  return key.asymmetricKeyType === "ed25519" && typeof signature === "string"
    && /^[\w-]{86}$/u.test(signature) && Buffer.from(signature, "base64url").toString("base64url") === signature
    && verify(null, Buffer.from(JSON.stringify(body)), key, Buffer.from(signature, "base64url"));
}

/** Read-only status can authenticate the batch before touching any local media. */
export function verifyServiceSignature(bytes: Buffer, pin?: string) {
  check(pin && bytes.length > 0 && bytes.length <= 1024 * 1024, "RECEIPT_REQUIRED");
  const receipt = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)) as Receipt;
  const p = receipt?.payload, signature = receipt?.signature;
  check(validSignature(pin, p, signature) && bytes.equals(Buffer.from(JSON.stringify({ payload: p, signature }) + "\n")),
    "SIGNATURE_INVALID");
  check(p.schemaVersion === "workloom.service-film-sources/v1", "SCOPE_MISMATCH");
  return p;
}

/** Run after verifying the v1 source on the same authenticated connection.
 * A missing or invalid trace revokes attribution only, never source validity. */
export function hasCinematographyProof(bytes: Buffer, pin: string, cinematography: unknown[], signature: unknown) {
  return validSignature(pin, { schemaVersion: "workloom.service-film-cinematography/v1",
    serviceReceiptSha256: sha(bytes), cinematography }, signature);
}

function decode(bytes: Buffer, input: Source) {
  const p = verifyServiceSignature(bytes, input.publicKey ?? process.env.WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY);
  const sheet = input.shotlist, origin = sheet.source as Record<string, unknown> | undefined;
  check(sheet.schemaVersion === "workloom.preproduction-cli-handoff/v1" && origin?.issuer === "workloom.studio-worker"
    && [p.projectId, p.workspaceId, p.tenantId, p.runId, p.stageRunId].every(id)
    && [p.outputSha256, p.shotlistSha256, p.promptsSha256].every(value => typeof value === "string" && HASH.test(value))
    && p.projectId === input.projectId && p.shotlistSha256 === input.shotlistSha256 && p.projectId === sheet.projectId
    && p.projectId === origin.projectId && p.workspaceId === origin.workspaceId && p.tenantId === origin.tenantId
    && p.runId === origin.runId && Number.isSafeInteger(p.attempt) && p.attempt > 0 && p.attempt === origin.attempt
    && Array.isArray(sheet.shots) && Array.isArray(p.shots) && p.shots.length > 0 && p.shots.length === sheet.shots.length, "SCOPE_MISMATCH");
  const shots = new Map<string, Clip>();
  const tasks = new Set<string>(), jobs = new Set<string>();
  for (const [i, clip] of p.shots.entries()) {
    const shot = sheet.shots[i];
    check(shot && [clip.shotId, clip.jobId, clip.scriptId, clip.qualificationId, clip.assetId, clip.provider, clip.modelId].every(id)
      && typeof clip.taskId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/u.test(clip.taskId)
      && [clip.payloadHash, clip.requestHash, clip.sha256].every(value => typeof value === "string" && HASH.test(value))
      && Number.isSafeInteger(clip.bytes) && clip.bytes > 0 && clip.bytes <= clipMax
      && !shots.has(clip.shotId) && !tasks.has(clip.taskId) && !jobs.has(clip.jobId)
      && clip.shotId === shot.shotId && (shot.shot_id === undefined || shot.shot_id === clip.shotId)
      && clip.durationSec === shot.duration && Number.isSafeInteger(clip.durationSec) && clip.durationSec > 0
      && typeof shot.prompt === "string" && sha(shot.prompt) === clip.promptSha256, "SHOT_MISMATCH");
    shots.set(clip.shotId, clip); tasks.add(clip.taskId); jobs.add(clip.jobId);
  }
  return { sha256: sha(bytes), shots, workspaceId: p.workspaceId };
}

function read(file: string, limit: number, consume: (fd: number, size: number) => void) {
  check(realpathSync(file) === file, "UNSAFE_PATH");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= limit, "UNSAFE_FILE");
    consume(fd, stat.size);
    const after = fstatSync(fd);
    check(after.size === stat.size && after.ctimeMs === stat.ctimeMs && after.mtimeMs === stat.mtimeMs, "FILE_CHANGED");
  } finally { closeSync(fd); }
}

function verifyClip(file: string, clip: Clip, destination?: string) {
  read(file, clipMax, (fd, size) => {
    check(size === clip.bytes, "SIZE_MISMATCH");
    const target = destination ? openSync(destination, "wx", 0o600) : undefined;
    try {
      const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(1024 * 1024);
      let n, total = 0;
      while ((n = readSync(fd, buffer)) > 0) {
        total += n;
        check(total <= size, "SIZE_MISMATCH");
        const chunk = buffer.subarray(0, n);
        hash.update(chunk);
        if (target !== undefined) writeFileSync(target, chunk);
      }
      check(total === size && hash.digest("hex") === clip.sha256, "DIGEST_MISMATCH");
      if (target !== undefined) fsyncSync(target);
    } finally { if (target !== undefined) closeSync(target); }
  });
}

export function verifyServiceSources(input: Source & { path: string; postOnly: boolean }) {
  check(input.postOnly, "POST_ONLY_REQUIRED");
  let bytes = Buffer.alloc(0) as Buffer;
  read(input.path, 1024 * 1024, fd => { bytes = readFileSync(fd); });
  const verified = decode(bytes, input);
  for (const clip of verified.shots.values()) verifyClip(join(input.clipDir, clip.shotId + ".mp4"), clip);
  return verified;
}

/** Only the digest-named original inside this workspace's media store is eligible. */
export function copyServiceSources(input: Source & { bytes: Buffer; mediaRoot: string }) {
  const { shots, workspaceId } = decode(input.bytes, input);
  mkdirSync(input.clipDir, { recursive: true, mode: 0o700 });
  check(realpathSync(input.clipDir) === input.clipDir, "UNSAFE_PATH");
  for (const clip of shots.values()) {
    verifyClip(join(input.mediaRoot, "video", workspaceId, clip.sha256 + ".mp4"), clip, join(input.clipDir, clip.shotId + ".mp4"));
  }
}
