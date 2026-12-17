/** Local synthetic fixture for unit/integration tests. Only exported under the testing subpath. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lockSceneArchive, type SceneInventory, type SceneManifestPin, type ScenePlanInput, type SceneRights } from "./scene-archive.js";
import { sceneHash } from "./scene-image.js";

export function sceneInventoryFixture(dir: string, input: Omit<ScenePlanInput, "manifest">, required = input.shotIds.slice(0, 1)) {
  const root = mkdtempSync(join(realpathSync(dir), "scene-test-"));
  const { tenantId, workspaceId, projectId, modelId, aspectRatio } = input;
  if (modelId !== "happywan") throw new Error("scene test fixture requires happywan");
  const scope = { tenantId, workspaceId, projectId, modelId, aspectRatio } as const;
  const [a, b] = aspectRatio.split(":").map(Number);
  const unit = Math.ceil(300 / Math.min(a!, b!));
  const width = a! * unit, height = b! * unit;
  const photo = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", [
    "-v", "error", "-nostdin", "-f", "lavfi", "-i", `testsrc=size=${width + 200}x${height}:rate=1`,
    "-threads", "1", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1",
  ], { env: { PATH: process.env.PATH } });
  if (photo.error || photo.status !== 0 || !photo.stdout.length) throw new Error("scene test image could not be created");
  const sourceSha256 = sceneHash(photo.stdout);
  const now = input.now ?? Date.now();
  const grant: SceneRights = {
    schemaVersion: "workloom.scene-rights/v1", scope, sourceSha256, evidenceId: "synthetic-test-only", status: "approved",
    validFrom: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(),
    permissions: ["derive", "model-input", "generated-output"],
  };
  const target = { spaceId: "river", stateId: "dawn", cameraId: "front" };
  const draft: SceneInventory = {
    schemaVersion: "workloom.scene-inventory/v1", scope, revision: 1,
    spaces: [{ spaceId: "river", stateId: "dawn", revision: 1, truth: "fictional", description: "虚构江岸，清晨逆光" }],
    views: [{ ...target, viewId: "wide", revision: 1, stateRevision: 1, description: "正向远景",
      sourceRef: "source.png", sourceSha256, rightsRef: "rights.json", origin: "illustration", evidenceId: "synthetic",
      locationVerified: false, people: "none", watermark: "none", crop: [100, 0, width, height] }],
    shots: input.shotIds.map(shotId => required.includes(shotId)
      ? { ...target, shotId, need: "required" } : { shotId, need: "none", reason: "无地点要求" }),
  };
  const save = () => {
    writeFileSync(join(root, "rights.json"), JSON.stringify(grant), { mode: 0o600 });
    const data = JSON.stringify(draft);
    const inventory = { path: join(root, "draft.json"), sha256: sceneHash(data) };
    writeFileSync(inventory.path, data, { mode: 0o600 });
    return { ...input, inventory };
  };
  writeFileSync(join(root, "source.png"), photo.stdout, { mode: 0o600 });
  return { root, draft, grant, save };
}

export function sceneFixture(dir: string, input: Omit<ScenePlanInput, "manifest">, required?: string[]): SceneManifestPin {
  return lockSceneArchive(sceneInventoryFixture(dir, input, required).save());
}
