/** A single production process may wait for a private operator selection at G6.
 * The directory is exclusive to this run. No HTTP client can supply its path or approval. */
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { SceneManifestPin } from "./scene-archive.js";
import { privateFile, SceneArchiveError, sceneCheck, sceneHash } from "./scene-image.js";

export function sceneInbox(env: NodeJS.ProcessEnv): string | undefined {
  const root = env.HR_SCENE_ARCHIVE_INBOX?.trim();
  if (root === undefined) return undefined;
  sceneCheck(env.HR_SCENE_ARCHIVE_MANIFEST === undefined && env.HR_SCENE_ARCHIVE_SHA256 === undefined
    && isAbsolute(root), "SCENE_INBOX_CONFIG_INVALID");
  try {
    const stat = statSync(root);
    sceneCheck(realpathSync(root) === root && stat.isDirectory() && (process.platform === "win32"
      || (!(stat.mode & 0o077) && stat.uid === process.getuid?.())), "SCENE_INBOX_INVALID");
  } catch { throw new SceneArchiveError("SCENE_INBOX_INVALID"); }
  return root;
}
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const approval = z.strictObject({ revision: z.number().int().positive(), sha256: hash, requestSha256: hash });

export function approvedSceneManifest(root: string, expected?: string): SceneManifestPin {
  const actual = sceneHash(privateFile(root, "request.json", 4 * 1024 * 1024));
  let raw: unknown;
  try { raw = JSON.parse(privateFile(root, "approved.json", 4096).toString("utf8")); }
  catch { throw new SceneArchiveError("SCENE_APPROVAL_INVALID"); }
  const record = approval.safeParse(raw);
  sceneCheck(record.success && record.data.requestSha256 === actual
    && (!expected || actual === expected), "SCENE_APPROVAL_MISMATCH");
  const name = `scene-v${record.data.revision}.json`;
  const bytes = privateFile(root, name, 4 * 1024 * 1024);
  let locked: unknown;
  try { locked = JSON.parse(bytes.toString("utf8")); }
  catch { throw new SceneArchiveError("SCENE_APPROVAL_INVALID"); }
  sceneCheck(sceneHash(bytes) === record.data.sha256 && z.object({ revision: z.literal(record.data.revision),
    requestSha256: z.literal(actual) }).safeParse(locked).success, "SCENE_APPROVAL_MISMATCH");
  return { path: join(root, name), sha256: record.data.sha256 };
}

type Request = {
  tenantId: string; workspaceId: string; projectId: string; aspectRatio: string; modelId: string;
  shots: ReadonlyArray<Record<string, unknown>>;
};
export async function awaitSceneManifest(root: string, request: Request, control: {
  timeoutMs: number; aborted: () => boolean; heartbeat: () => Promise<void>;
}): Promise<SceneManifestPin> {
  const { tenantId, workspaceId, projectId, aspectRatio, modelId } = request;
  const shots = request.shots.map(row => {
    const fields = row.fields && typeof row.fields === "object" ? row.fields as Record<string, unknown> : {};
    const hint = (key: string) => {
      const v = fields[key] ?? row[key];
      return typeof v === "string" && !/data:|https?:\/\//i.test(v) ? v.slice(0, 800) : undefined;
    };
    sceneCheck(typeof row.shotId === "string" && row.shotId.trim(), "SCENE_SHOT_INVALID");
    return { shotId: row.shotId, sceneId: hint("sceneId") ?? hint("scene_id"), spaceId: hint("spaceId") ?? hint("space_id"),
      scene: hint("scene"),
      camera: hint("camera") ?? hint("camera_movement"), composition: hint("composition"), action: hint("action") };
  });
  sceneCheck(modelId === "happywan" && shots.length && new Set(shots.map(s => s.shotId)).size === shots.length,
    "SCENE_REQUEST_INVALID");
  const data = Buffer.from(JSON.stringify({ tenantId, workspaceId, projectId, aspectRatio, modelId, shots }, null, 2) + "\n");
  sceneCheck(data.length <= 4 * 1024 * 1024 && !existsSync(join(root, "approved.json")), "SCENE_INBOX_OCCUPIED");
  try { writeFileSync(join(root, "request.json"), data, { mode: 0o600, flag: "wx" }); }
  catch { throw new SceneArchiveError("SCENE_INBOX_WRITE_FAILED"); }
  const deadline = Date.now() + control.timeoutMs;
  let nextBeat = 0;
  while (Date.now() < deadline) {
    sceneCheck(!control.aborted(), "SCENE_HANDOFF_ABORTED");
    if (existsSync(join(root, "approved.json"))) return approvedSceneManifest(root, sceneHash(data));
    if (Date.now() >= nextBeat) {
      await control.heartbeat();
      nextBeat = Date.now() + 15_000;
    }
    await delay(Math.min(1000, Math.max(0, deadline - Date.now())));
  }
  throw new SceneArchiveError("SCENE_HANDOFF_TIMEOUT");
}
