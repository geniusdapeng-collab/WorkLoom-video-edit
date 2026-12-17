/** Immutable objects in the operator's private G6 directory. Never accept a remote asset path. */
import { existsSync, linkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { sceneInbox } from "../../../packages/video-studio/src/scene-handoff.js";
import { prepareSceneImage, privateFile, sceneCheck, sceneDimensions, sceneHash, SceneArchiveError,
  SCENE_IMAGE_MAX_BYTES } from "../../../packages/video-studio/src/scene-image.js";
import { checkStill, listIpeDemands } from "./ipe-intake.mjs";

export type Inbox = { root: string; inventory?: string };
export type Target = Inbox & { demandId: string };
export const sha = (obj: unknown) => sceneHash(JSON.stringify(obj));
export const hashId = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
export function validRoot(root: string) {
  sceneCheck(sceneInbox({ HR_SCENE_ARCHIVE_INBOX: root }) === root && !!root, "SCENE_INBOX_INVALID");
}
export function targetFor(t: Target) {
  validRoot(t.root);
  sceneCheck(!existsSync(join(t.root, "approved.json")), "IPE_ALREADY_APPROVED");
  const plan = listIpeDemands(t);
  const demand = plan.demands.find(row => row.id === t.demandId);
  sceneCheck(demand && hashId(t.demandId), "IPE_DEMAND_CHANGED");
  sceneCheck(demand.truth !== "unknown", "IPE_TRUTH_REQUIRED");
  return { demand, plan };
}
export function readJson<T>(root: string, name: string, max = 262144): T {
  const data = privateFile(root, name, max);
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data)); }
  catch { throw new SceneArchiveError("IPE_INVALID_JSON"); }
}
export function put(root: string, name: string, data: Buffer, exclusive = false) {
  validRoot(root);
  sceneCheck(/^[a-z][a-z0-9_.-]{1,176}$/.test(name), "IPE_INVALID_NAME");
  const temp = join(root, ".ipe-tmp-" + randomUUID());
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
    try {
      sceneCheck(realpathSync(root) === root, "IPE_INVALID_DIRECTORY");
      linkSync(temp, join(root, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      sceneCheck(!exclusive && privateFile(root, name, data.length).equals(data), "IPE_CONFLICT");
    } finally { unlinkSync(temp); }
  } catch (err) {
    if (err instanceof SceneArchiveError) throw err;
    throw new SceneArchiveError("IPE_STORAGE_FAILED");
  }
}
export function putJson(root: string, name: string, value: unknown, exclusive = false) {
  const bytes = Buffer.from(JSON.stringify(value) + "\n");
  sceneCheck(bytes.length <= 262144, "IPE_METADATA_TOO_LARGE");
  put(root, name, bytes, exclusive);
}
export function errorCode(err: unknown) {
  return err instanceof SceneArchiveError && /^(?:IPE|SCENE)_[A-Z0-9_]+$/.test(err.code)
    ? err.code : "IPE_IO_OR_ARGUMENT_INVALID";
}
export function publicText(text: string, max: number) {
  sceneCheck(typeof text === "string" && text.trim() && text.length <= max &&
    !/[\p{C}\p{Zl}\p{Zp}]|https?:|data:|file:|@|(?:sk-|gh[pousr]_|github_pat_|bearer\s)|(?:\d[ -]?){11}/iu.test(text),
    "IPE_PRIVATE_OR_INVALID_TEXT");
  return text.trim();
}
export type Candidate = { requestSha256: string; demandId: string; provider: "search" | "imagegen" | "aliyun";
  file: string; sha256: string; width: number; height: number; evidence: Record<string, unknown> };
export function keepCandidate(t: Target, provider: Candidate["provider"], bytes: Buffer, evidence: Candidate["evidence"]) {
  const { demand, plan } = targetFor(t);
  sceneCheck(provider === "search" || demand.truth === "fictional", "IPE_REAL_REQUIRES_PHOTO");
  sceneCheck(bytes.length <= SCENE_IMAGE_MAX_BYTES, "IPE_TOO_LARGE");
  const { width, height, codec } = sceneDimensions(bytes);
  checkStill(bytes,codec);
  const [x, y] = demand.aspectRatio.split(":").map(Number) as [number,number];
  let a=x, b=y;
  while (b) [a,b]=[b,a%b];
  const k = Math.floor(Math.min(width/(x/a),height/(y/a),8000/Math.max(x/a,y/a)));
  const w = k*(x/a), h = k*(y/a);
  sceneCheck(Math.min(w,h) >= 240 && Math.max(w,h) <= Math.min(w,h)*8 &&
    demand.requirements.every(({safeRect:r}) => !r || r[0]+r[2]<=w && r[1]+r[3]<=h), "IPE_IMAGE_TOO_SMALL");
  // Verify actual decoding locally before counting a hit. No preview or usage grant is issued here.
  prepareSceneImage(bytes, { codec, crop:[0,0,w,h] });
  const sha256 = sceneHash(bytes);
  const file = "ipe-candidate-" + sha256 + (codec === "png" ? ".png" : ".jpg");
  const record: Candidate = { requestSha256:plan.requestSha256, demandId:t.demandId, provider,
    file, sha256, width, height, evidence };
  const id = sha(record);
  put(t.root,file,bytes);
  putJson(t.root,"ipe-result-"+id+".json",record);
  return { id, ...record, status: "review-required" as const };
}
export function openCandidate(t: Target, id: string) {
  const { demand, plan } = targetFor(t);
  sceneCheck(hashId(id), "IPE_INVALID_CANDIDATE");
  const c = readJson<Candidate>(t.root,"ipe-result-"+id+".json");
  sceneCheck(c && sha(c) === id && c.requestSha256 === plan.requestSha256 && c.demandId === demand.id
    && ["search","imagegen","aliyun"].includes(c.provider) && hashId(c.sha256)
    && ["png","jpg"].some(ext => c.file === "ipe-candidate-"+c.sha256+"."+ext), "IPE_CANDIDATE_CHANGED");
  const source = privateFile(t.root,c.file,SCENE_IMAGE_MAX_BYTES);
  sceneCheck(sceneHash(source) === c.sha256, "IPE_CANDIDATE_CHANGED");
  sceneCheck(c.provider === "search" || demand.truth === "fictional", "IPE_REAL_REQUIRES_PHOTO");
  return { c, source, plan };
}
