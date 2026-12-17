/** Only the operator can pin a scene archive. Prompt fields never supply paths, grants or bytes. */
import { isDeepStrictEqual } from "node:util";
import { isAbsolute } from "node:path";
import {
  approvedSceneManifest, sceneInbox, readSceneImage, resolveScenePlan, type SceneManifestPin, type SceneReference, type PromptCompileOptions,
} from "@hyperreality/video-studio";

type Scope = { tenantId: string; workspaceId: string; projectId: string };
type Shot = { shotId: unknown; spaceId?: unknown; space_id?: unknown; fields?: unknown };
export function sceneManifest(env: NodeJS.ProcessEnv): SceneManifestPin | undefined {
  const inbox = sceneInbox(env);
  if (inbox) return approvedSceneManifest(inbox);
  const path = env.HR_SCENE_ARCHIVE_MANIFEST?.trim(), sha256 = env.HR_SCENE_ARCHIVE_SHA256?.trim();
  if (path === undefined && sha256 === undefined) return undefined;
  if (!path || !isAbsolute(path) || !sha256 || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("SCENE_MANIFEST_INVALID: 必须同时设置场景档案绝对路径及 SHA-256");
  }
  return { path, sha256 };
}

export function sceneBindings(pin: SceneManifestPin, scope: Scope, shots: Shot[], aspectRatio: string, modelId: string) {
  const shotIds = shots.map(({ shotId }) => {
    if (typeof shotId !== "string" || !shotId.trim()) throw new Error("SCENE_SHOT_INVALID");
    return shotId;
  });
  const plan = resolveScenePlan({ manifest: pin, ...scope, shotIds, aspectRatio, modelId });
  const byShot = new Map(plan.shots.map(({ shotId, scene }) => [shotId, scene]));
  if (byShot.size !== shots.length || byShot.size !== plan.shots.length || shotIds.some(id => !byShot.has(id))
    || new Set(shotIds).size !== shots.length) throw new Error("SCENE_SHOT_SET_MISMATCH");
  return byShot;
}

/** Run after G5's independent, portrait-only validation, both at G6 and when G7 recompiles. */
export function attachSceneBindings(pin: SceneManifestPin | undefined, scope: Scope, shots: {
  source: Shot; compile: PromptCompileOptions;
}[]): void {
  if (!pin) return;
  const first = shots[0]?.compile;
  if (!first || first.model.modelId !== "happywan") throw new Error("SCENE_MODEL_UNSUPPORTED");
  const scenes = sceneBindings(pin, scope, shots.map(s => s.source), first.delivery.aspectRatio, first.model.modelId);
  for (const { source, compile } of shots) {
    if (compile.model.modelId !== first.model.modelId || compile.delivery.aspectRatio !== first.delivery.aspectRatio
      || compile.sceneReference || compile.assets?.some(a => a.field !== "portraits")) throw new Error("SCENE_COMPILE_CONFLICT");
    const scene = scenes.get(String(source.shotId));
    if (!scene) continue;
    const fields = source.fields && typeof source.fields === "object" ? source.fields as Record<string, unknown> : {};
    if ([source.spaceId, source.space_id, fields.spaceId, fields.space_id].some(id => id !== undefined && id !== scene.spaceId)) {
      throw new Error("SCENE_SPACE_MISMATCH");
    }
    compile.sceneReference = scene;
    compile.assets = [...(compile.assets ?? []), {
      field: "sceneReferences", role: "reference_image", mediaType: "image/jpeg",
      sourceRef: scene.sourceRef, bytes: scene.bytes, sha256: scene.sha256,
    }];
    compile.requiredClauses = compile.requiredClauses?.map(clause =>
      clause.replace("不得用参考图背景、光线或色调替换本镜场景", "不得用人物定妆照的背景、光线或色调替换本镜场景"));
  }
}

export function verifiedScene(input: {
  pin?: SceneManifestPin; digest: unknown; scope: Scope; shots: Shot[]; shotId: string;
  aspectRatio: string; modelId: string; scene?: SceneReference; field: unknown;
}) {
  const { pin, digest, scope, shots, shotId, aspectRatio, modelId, scene, field } = input;
  if (!pin && digest === undefined && scene === undefined && field === undefined) return undefined;
  if (!pin || pin.sha256 !== digest || modelId !== "happywan") throw new Error("SCENE_ARCHIVE_CHANGED");
  const approved = sceneBindings(pin, scope, shots, aspectRatio, modelId).get(shotId);
  if (!isDeepStrictEqual(approved, scene)
    || !isDeepStrictEqual(field, approved && { description: approved.description, bindingSha256: approved.bindingSha256 })) {
    throw new Error("SCENE_REFERENCE_CHANGED");
  }
  return approved;
}

export function sceneMedia(pin: SceneManifestPin, scene: SceneReference) {
  const bytes = readSceneImage(pin, scene);
  return {
    url: "data:image/jpeg;base64," + bytes.toString("base64"),
    purpose: { sha256: scene.sha256, bindingSha256: scene.bindingSha256 },
  };
}
