/**
 * Edit scene inventory → shot selection → immutable, project-bound reference plan.
 * Only the service's pinned manifest is a production input. Drafts, selections,
 * local content paths and rights records must never be accepted from a client.
 */
import { existsSync, linkSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { verifySceneMedia } from "./scene-media.js";
import { materialsSummary, practicalLightsSummary, spaceSummary, validateSceneBible, type SceneBible } from "./scene-bible.js";
import {
  assertPreparedScene, prepareSceneImage, privateFile, SCENE_IMAGE_MAX_BYTES, SceneArchiveError,
  sceneCheck, sceneGeometry, sceneHash,
} from "./scene-image.js";

export { SceneArchiveError };
export interface SceneReference {
  spaceId: string;
  stateId: string;
  viewId: string;
  description: string;
  sha256: string;
  bytes: number;
  sourceRef: string;
  bindingSha256: string;
}
export interface SceneManifestPin { path: string; sha256: string }
export interface ScenePlanInput {
  manifest: SceneManifestPin;
  tenantId: string;
  workspaceId: string;
  projectId: string;
  shotIds: string[];
  aspectRatio: string;
  modelId: string;
  now?: number;
}
export interface ScenePlan {
  sha256: string;
  shots: Array<{ shotId: string; scene?: SceneReference }>;
}

const id = z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const description = z.string().min(1).max(300).refine(value =>
  value.trim() === value && !/[\p{C}\p{Zl}\p{Zp}@＠【】\/\\]/u.test(value));
const size = z.number().int().positive().max(SCENE_IMAGE_MAX_BYTES);
const revision = z.number().int().positive();
const coordinate = z.number().int().min(0).max(16000);
const span = coordinate.min(1);
const rectangle = z.tuple([coordinate, coordinate, span, span]);
const relative = z.string().min(1).max(512);
const reference = z.strictObject({
  spaceId: id, stateId: id, viewId: id, description, sha256: digest, bytes: size,
  sourceRef: relative, bindingSha256: digest,
});
export function isSceneReference(value: unknown): value is SceneReference {
  const result = reference.safeParse(value);
  return result.success && result.data.sourceRef === imageName(result.data.sha256);
}

const scopeSchema = z.strictObject({
  tenantId: id, workspaceId: id, projectId: id, modelId: z.literal("happywan"),
  aspectRatio: z.string().regex(/^[1-9]\d{0,3}:[1-9]\d{0,3}$/),
});
const stateSchema = z.strictObject({
  spaceId: id, stateId: id, revision, truth: z.enum(["verified-location", "fictional"]),
  description: description.refine(text => text.length <= 180), sceneBibleSha256: digest.optional(),
});
const viewSchema = z.strictObject({
  viewId: id, revision, spaceId: id, stateId: id, stateRevision: revision, cameraId: id,
  description: description.refine(text => text.length <= 119),
  sourceRef: relative, sourceSha256: digest, rightsRef: relative, mediaReceiptSha256: digest.optional(),
  ipeEvidenceSha256: digest.optional(),
  // evidenceId identifies the source/location record, not a license.
  origin: z.enum(["photo", "generated", "illustration"]), evidenceId: id, locationVerified: z.boolean(),
  people: z.enum(["none", "present", "unknown"]), watermark: z.enum(["none", "present", "unknown"]),
  crop: rectangle.optional(), clearAreas: z.array(rectangle).max(64).optional(),
  protectedAreas: z.array(rectangle).max(64).optional(),
});
const grantSchema = z.strictObject({
  schemaVersion: z.literal("workloom.scene-rights/v1"), scope: scopeSchema, sourceSha256: digest,
  // evidenceId identifies the separate grant authorizing this project and use.
  evidenceId: id, status: z.enum(["approved", "pending", "revoked"]),
  validFrom: z.iso.datetime({ offset: true }), expiresAt: z.iso.datetime({ offset: true }),
  permissions: z.array(z.enum(["derive", "model-input", "generated-output"])).max(3),
});
const targetSchema = z.strictObject({
  shotId: id, need: z.enum(["required", "optional"]), spaceId: id, stateId: id, cameraId: id,
  viewId: id.optional(), safeRect: rectangle.optional(),
});
const skipSchema = z.strictObject({ shotId: id, need: z.literal("none"), reason: description });
const pendingSchema = z.strictObject({ shotId: id, need: z.literal("unassigned") });
const draftSchema = z.strictObject({
  schemaVersion: z.literal("workloom.scene-inventory/v1"), scope: scopeSchema, revision, requestSha256: digest.optional(),
  spaces: z.array(stateSchema).max(1000), views: z.array(viewSchema).max(2000),
  shots: z.array(z.union([targetSchema, skipSchema, pendingSchema])).min(1).max(1000),
});
const selectedSchema = z.strictObject({
  request: targetSchema, state: stateSchema, view: viewSchema, rightsSha256: digest,
  jpeg: z.strictObject({ sha256: digest, bytes: size }),
});
const fallbackSchema = z.strictObject({ request: targetSchema.extend({ need: z.literal("optional") }), gap: id });
const lockedSchema = z.strictObject({
  schemaVersion: z.literal("workloom.scene-archive/v1"), scope: scopeSchema, revision, requestSha256: digest.optional(),
  shots: z.array(z.union([selectedSchema, fallbackSchema, z.strictObject({ request: skipSchema })])).min(1).max(1000),
});
export type SceneInventory = z.infer<typeof draftSchema>;
export type SceneRights = z.infer<typeof grantSchema>;
type Scope = SceneInventory["scope"];
type State = SceneInventory["spaces"][number];
type View = SceneInventory["views"][number];
type Target = z.infer<typeof targetSchema>;
type Selection = z.infer<typeof selectedSchema>;
type Archive = z.infer<typeof lockedSchema>;
type Project = Omit<ScenePlanInput, "manifest">;
type PreviewRow = {
  shotId: string; status: "none" | "selected" | "gap" | "optional-skipped";
  code?: string; spaceId?: string; stateId?: string; cameraId?: string;
  viewId?: string; viewRevision?: number; sha256?: string; bytes?: number;
  rejected?: Array<{ viewId: string; code: string }>;
};
export interface SceneInventoryReport {
  ready: boolean; revision: number; inventorySha256: string; selectionSha256: string; shots: PreviewRow[];
}
const imageName = (sha256: string) => `scene-${sha256}.jpg`;
const jsonHash = (value: unknown) => sceneHash(JSON.stringify(value));

function decode<T extends z.ZodType>(schema: T, bytes: Buffer, code: string): z.infer<T> {
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); }
  catch { throw new SceneArchiveError(code); }
  const result = schema.safeParse(parsed);
  if (!result.success) throw new SceneArchiveError(code, result.error.issues[0]?.path.join("."));
  return result.data;
}
function checkPrivateRoot(root: string) {
  try {
    const stat = statSync(root);
    sceneCheck(stat.isDirectory() && realpathSync(root) === root && (process.platform === "win32"
      || (!(stat.mode & 0o077) && stat.uid === process.getuid?.())), "SCENE_DIRECTORY_NOT_PRIVATE");
  } catch { throw new SceneArchiveError("SCENE_DIRECTORY_NOT_PRIVATE"); }
}
/** Import each space independently. A space is never inferred from the first shot or the screenplay scene ID. */
export function sceneBibleInventory(bytes: Buffer): State[] {
  let bible: SceneBible;
  try { bible = JSON.parse(bytes.toString("utf8")); }
  catch { throw new SceneArchiveError("SCENE_BIBLE_INVALID"); }
  sceneCheck(!validateSceneBible(bible).length, "SCENE_BIBLE_INVALID");
  const sceneBibleSha256 = sceneHash(bytes);
  const ids = [bible.spaceId, ...(bible.otherSpaces ?? []).map(space => space.spaceId)];
  sceneCheck(ids.length <= 1000, "SCENE_BIBLE_INVALID");
  return ids.map(spaceId => {
    const text = [spaceSummary(bible, spaceId), materialsSummary(bible, 4, spaceId),
      practicalLightsSummary(bible, spaceId)].filter(Boolean).join("；");
    const state = stateSchema.safeParse({ spaceId, stateId: "initial", revision: 1, truth: "verified-location",
      sceneBibleSha256, description: text });
    sceneCheck(state.success, "SCENE_BIBLE_DESCRIPTION_INVALID");
    return state.data;
  });
}

function readPinned(pin: SceneManifestPin) {
  sceneCheck(pin && typeof pin.path === "string" && isAbsolute(pin.path) && resolve(pin.path) === pin.path
    && digest.safeParse(pin.sha256).success, "SCENE_MANIFEST_INVALID");
  const root = dirname(pin.path);
  checkPrivateRoot(root);
  const bytes = privateFile(root, basename(pin.path), 4 * 1024 * 1024);
  sceneCheck(sceneHash(bytes) === pin.sha256, "SCENE_MANIFEST_CHANGED");
  return { root, bytes };
}
function verifyProject(scope: Scope, shots: string[], project: Project) {
  sceneCheck(scope.tenantId === project.tenantId && scope.workspaceId === project.workspaceId
    && scope.projectId === project.projectId && scope.modelId === project.modelId
    && scope.aspectRatio === project.aspectRatio, "SCENE_SCOPE_MISMATCH");
  sceneCheck(Array.isArray(project.shotIds) && shots.length === project.shotIds.length
    && new Set(shots).size === shots.length && shots.every((shot, index) => shot === project.shotIds[index]),
  "SCENE_SHOTS_MISMATCH");
}
/** Use the same project, digest, permission and time checks before deriving a new view and at dispatch. */
export function checkSceneRights(rightsBytes: Buffer, scope: Scope, sourceSha256: string, now = Date.now()): SceneRights {
  const grant = decode(grantSchema, rightsBytes, "SCENE_RIGHTS_INVALID");
  const actualScope = scopeSchema.safeParse(scope);
  sceneCheck(actualScope.success && jsonHash(grant.scope) === jsonHash(actualScope.data) && grant.sourceSha256 === sourceSha256
    && grant.status === "approved" && new Set(grant.permissions).size === 3, "SCENE_RIGHTS_DENIED");
  sceneCheck(Date.parse(grant.validFrom) <= now && now < Date.parse(grant.expiresAt), "SCENE_RIGHTS_EXPIRED");
  return grant;
}

const intakeEvidence = z.strictObject({
  schemaVersion: z.literal("workloom.ipe-evidence/v1"), scope: scopeSchema, requestSha256: digest,
  demandId: digest, shotIds: z.array(id).min(1).max(1000), state: stateSchema,
  view: viewSchema.omit({ ipeEvidenceSha256: true }), rightsSha256: digest, evidence: z.record(z.string(), z.unknown()),
});

/** Pin the review, original and origin separately from the revocable grant. Never interpret a URL as permission. */
function verifyIntake(root: string, scope: Scope, state: State, view: View, grantHash: string) {
  const { ipeEvidenceSha256, ...recorded } = view;
  if (!ipeEvidenceSha256 && !/^ipe-[a-f0-9]{64}$/.test(view.viewId)
    && !/^ipe-(?:source|candidate|return)-[a-f0-9]{64}\.(jpg|png)$/.test(view.sourceRef)
    && !/^ipe-rights-[a-f0-9]{64}\.json$/.test(view.rightsRef)) return;
  sceneCheck(ipeEvidenceSha256, "SCENE_IPE_EVIDENCE_INVALID");
  const bytes = privateFile(root, `ipe-evidence-${ipeEvidenceSha256}.json`, 256 * 1024);
  sceneCheck(sceneHash(bytes) === ipeEvidenceSha256, "SCENE_IPE_EVIDENCE_CHANGED");
  const proof = decode(intakeEvidence, bytes, "SCENE_IPE_EVIDENCE_INVALID");
  sceneCheck(jsonHash(proof.scope) === jsonHash(scope) && jsonHash(proof.state) === jsonHash(state)
    && jsonHash(proof.view) === jsonHash(recorded) && proof.rightsSha256 === grantHash
    && Object.keys(proof.evidence).length, "SCENE_IPE_EVIDENCE_CHANGED");
}

function checkView(scope: Scope, state: State, target: Target, view: View, root: string, now: number, rightsSha256?: string) {
  sceneCheck(target.spaceId === state.spaceId && target.stateId === state.stateId
    && view.spaceId === state.spaceId && view.stateId === state.stateId && view.stateRevision === state.revision
    && view.cameraId === target.cameraId && (!target.viewId || target.viewId === view.viewId), "SCENE_VIEW_MISMATCH");
  sceneCheck(state.truth !== "verified-location" || (view.origin === "photo" && view.locationVerified), "SCENE_LOCATION_UNVERIFIED");
  // V1 admits clean environments only. Likeness authorization belongs to the portrait workflow.
  sceneCheck(view.people === "none" && view.watermark === "none", "SCENE_NOT_CLEAN");
  verifySceneMedia(root, scope, view);
  const rightsBytes = privateFile(root, view.rightsRef, 64 * 1024);
  const grant = checkSceneRights(rightsBytes, scope, view.sourceSha256, now);
  const grantHash = sceneHash(rightsBytes);
  sceneCheck(!rightsSha256 || grantHash === rightsSha256, "SCENE_RIGHTS_CHANGED");
  verifyIntake(root, scope, state, view, grantHash);
  const source = privateFile(root, view.sourceRef, SCENE_IMAGE_MAX_BYTES);
  sceneCheck(sceneHash(source) === view.sourceSha256, "SCENE_SOURCE_CHANGED");
  return { source, grant, grantHash, geometry: sceneGeometry(source, scope.aspectRatio, view, target.safeRect) };
}

function referenceFor(scope: Scope, selection: Selection): SceneReference {
  const { state, view, jpeg } = selection;
  return {
    spaceId: state.spaceId, stateId: state.stateId, viewId: view.viewId,
    description: state.description + "；" + view.description, ...jpeg, sourceRef: imageName(jpeg.sha256),
    bindingSha256: jsonHash({ schemaVersion: "workloom.scene-binding/v1", scope, selection }),
  };
}

function readSelected(root: string, scope: Scope, row: Selection, now: number) {
  const { geometry } = checkView(scope, row.state, row.request, row.view, root, now, row.rightsSha256);
  const data = privateFile(root, imageName(row.jpeg.sha256), SCENE_IMAGE_MAX_BYTES);
  sceneCheck(data.length === row.jpeg.bytes && sceneHash(data) === row.jpeg.sha256, "SCENE_IMAGE_CHANGED");
  assertPreparedScene(data, geometry.crop);
  return data;
}

function readLocked(pin: SceneManifestPin) {
  const { root, bytes } = readPinned(pin);
  const archive = decode(lockedSchema, bytes, "SCENE_ARCHIVE_INVALID");
  return { root, archive };
}

/** Both G6 and G8 check the exact shot order, original bytes, rights and derived image. */
export function resolveScenePlan(input: ScenePlanInput): ScenePlan {
  const { root, archive } = readLocked(input.manifest);
  const { scope, shots } = archive;
  verifyProject(scope, shots.map(row => row.request.shotId), input);
  const now = input.now ?? Date.now();
  const verified = new Set<string>();
  return { sha256: input.manifest.sha256, shots: shots.map(row => {
    const { shotId } = row.request;
    if (!("view" in row)) return { shotId };
    const identity = jsonHash({ ...row, request: { ...row.request, shotId: "" } });
    if (!verified.has(identity)) {
      readSelected(root, scope, row, now);
      verified.add(identity);
    }
    return { shotId, scene: referenceFor(scope, row) };
  }) };
}

/** Never dereference a caller-supplied path, even one with a plausible SHA. */
export function readSceneImage(manifest: SceneManifestPin, scene: SceneReference): Buffer {
  const checked = reference.safeParse(scene);
  sceneCheck(checked.success && isSceneReference(scene), "SCENE_REFERENCE_INVALID");
  const { root, archive } = readLocked(manifest);
  for (const row of archive.shots) {
    if ("view" in row && jsonHash(reference.parse(referenceFor(archive.scope, row))) === jsonHash(checked.data)) {
      return readSelected(root, archive.scope, row, Date.now());
    }
  }
  throw new SceneArchiveError("SCENE_BINDING_INVALID");
}

export type SceneInventoryInput = Project & { inventory: SceneManifestPin; requestSha256?: string };
export function readSceneDraft(input: SceneInventoryInput): SceneInventory {
  const { bytes } = readPinned(input.inventory);
  const draft = decode(draftSchema, bytes, "SCENE_INVENTORY_INVALID");
  const { scope, spaces, views, shots } = draft;
  sceneCheck(!draft.requestSha256 || draft.requestSha256 === input.requestSha256, "SCENE_REQUEST_CHANGED");
  sceneCheck(input.requestSha256 === undefined || digest.safeParse(input.requestSha256).success, "SCENE_REQUEST_INVALID");
  verifyProject(scope, shots.map(row => row.shotId), input);
  sceneCheck(new Set(spaces.map(state => JSON.stringify([state.spaceId, state.stateId]))).size === spaces.length
    && new Set(views.map(view => view.viewId)).size === views.length, "SCENE_DUPLICATE_ID");
  return draft;
}

/** Called only by the private local board. Never expose the source file or bypass grant checks. */
export function sceneBoardPreview(input: { root: string; scope: Scope; state: State; view: View; now: number }) {
  checkPrivateRoot(input.root);
  const parsed = z.object({ scope: scopeSchema, state: stateSchema, view: viewSchema }).safeParse(input);
  sceneCheck(parsed.success, "SCENE_INVENTORY_INVALID");
  const { scope, state, view } = parsed.data;
  const { source, grant, geometry } = checkView(scope, state, {
    shotId: "board", need: "optional", viewId: view.viewId, spaceId: view.spaceId, stateId: view.stateId,
    cameraId: view.cameraId,
  }, view, input.root, input.now);
  return { jpeg: prepareSceneImage(source, geometry), grant, crop: geometry.crop };
}

function choose(input: SceneInventoryInput, saveImage?: (root: string, sha: string, bytes: Buffer) => void) {
  const root = dirname(input.inventory.path);
  const { scope, revision, spaces, views, shots } = readSceneDraft(input);
  const states = new Map(spaces.map(state => [JSON.stringify([state.spaceId, state.stateId]), state]));
  const now = input.now ?? Date.now();
  const archive: Archive = { schemaVersion: "workloom.scene-archive/v1", scope, revision, requestSha256: input.requestSha256, shots: [] };
  const report: Omit<SceneInventoryReport, "selectionSha256"> = { revision, ready: true, inventorySha256: input.inventory.sha256, shots: [] };
  const prepared = new Map<string, Selection["jpeg"]>();
  const last = new Map<string, string>();
  for (const request of shots) {
    const { shotId } = request;
    if (request.need === "none") {
      report.shots.push({ shotId, status: "none" });
      archive.shots.push({ request });
      continue;
    }
    if (request.need === "unassigned") {
      report.ready = false;
      report.shots.push({ shotId, status: "gap", code: "SCENE_SHOT_UNASSIGNED" });
      continue;
    }
    const { spaceId, stateId, cameraId } = request;
    const key = JSON.stringify([spaceId, stateId, cameraId]);
    const state = states.get(JSON.stringify([spaceId, stateId]));
    const rejected: NonNullable<PreviewRow["rejected"]> = [];
    let selected: Selection | undefined;
    if (state) {
      // IPE assignments must be explicit. A new candidate cannot silently fill or displace another shot.
      const available = views.filter(view => request.viewId ? view.viewId === request.viewId
        : !view.ipeEvidenceSha256 && view.spaceId === spaceId && view.stateId === stateId && view.cameraId === cameraId);
      const prior = last.get(key);
      available.sort((a, b) => Number(b.viewId === prior) - Number(a.viewId === prior));
      for (const view of available) {
        try {
          const { source, grantHash, geometry } = checkView(scope, state, request, view, root, now);
          const cacheKey = jsonHash([view.sourceSha256, geometry.crop]);
          let jpeg = prepared.get(cacheKey);
          if (!jpeg) {
            const image = prepareSceneImage(source, geometry);
            jpeg = { sha256: sceneHash(image), bytes: image.length };
            prepared.set(cacheKey, jpeg);
            saveImage?.(root, jpeg.sha256, image);
          }
          selected = { request, state, view, rightsSha256: grantHash, jpeg };
          break;
        } catch (error) {
          if (!(error instanceof SceneArchiveError) || error.code === "SCENE_WRITE_FAILED") throw error;
          rejected.push({ viewId: view.viewId, code: error.code });
        }
      }
    }
    const preview = { shotId, spaceId, stateId, cameraId, rejected };
    if (selected) {
      if (!selected.view.ipeEvidenceSha256) last.set(key, selected.view.viewId);
      archive.shots.push(selected);
      report.shots.push({ ...preview, status: "selected", viewId: selected.view.viewId,
        viewRevision: selected.view.revision, ...selected.jpeg });
    } else {
      const gap = rejected[0]?.code ?? (!state ? "SCENE_STATE_MISSING"
        : state.truth === "verified-location" ? "SCENE_REAL_VIEW_MISSING" : "SCENE_VIEW_MISSING");
      if (request.need === "optional") {
        archive.shots.push({ request: { ...request, need: "optional" }, gap });
        report.shots.push({ ...preview, status: "optional-skipped", code: gap });
      } else {
        report.ready = false;
        report.shots.push({ ...preview, status: "gap", code: gap });
      }
    }
  }
  return { root, archive, report: { ...report, selectionSha256: jsonHash({ report, archive }) } };
}

export function inspectSceneInventory(input: SceneInventoryInput): SceneInventoryReport {
  return choose(input).report;
}

/** Link a fully written private file. Never overwrite an existing image or revision. */
function publish(root: string, name: string, data: Buffer, reuse: boolean) {
  const temp = join(root, `.scene-${randomUUID()}.tmp`);
  const target = join(root, name);
  try {
    sceneCheck(realpathSync(root) === root, "SCENE_PATH_INVALID");
    writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
    try {
      linkSync(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!reuse) throw new SceneArchiveError("SCENE_REVISION_CONFLICT");
      sceneCheck(privateFile(root, name, SCENE_IMAGE_MAX_BYTES).equals(data), "SCENE_WRITE_FAILED");
    } finally {
      unlinkSync(temp);
    }
  } catch (error) {
    if (error instanceof SceneArchiveError) throw error;
    throw new SceneArchiveError("SCENE_WRITE_FAILED");
  }
}

export function lockSceneArchive(input: SceneInventoryInput, expectedSelectionSha256?: string): SceneManifestPin {
  const preview = choose(input);
  sceneCheck(expectedSelectionSha256 === undefined || expectedSelectionSha256 === preview.report.selectionSha256,
    "SCENE_SELECTION_CHANGED");
  const gap = preview.report.shots.find(row => row.status === "gap");
  if (gap) throw new SceneArchiveError(gap.code ?? "SCENE_GAP", gap.shotId);
  const name = `scene-v${preview.archive.revision}.json`;
  sceneCheck(!existsSync(join(preview.root, name)), "SCENE_REVISION_CONFLICT");
  const { root, archive, report } = choose(input, (dir, sha, bytes) => publish(dir, imageName(sha), bytes, true));
  sceneCheck(report.ready && report.selectionSha256 === preview.report.selectionSha256, "SCENE_SELECTION_CHANGED");
  const bytes = Buffer.from(JSON.stringify(archive) + "\n");
  sceneCheck(bytes.length <= 4 * 1024 * 1024, "SCENE_ARCHIVE_TOO_LARGE");
  const manifest = { path: join(root, name), sha256: sceneHash(bytes) };
  publish(root, name, bytes, false);
  resolveScenePlan({ ...input, manifest });
  return manifest;
}

/** Publish a single local receipt for the G6 request. A receipt does not authorize a video order. */
export function handoffSceneArchive(input: ScenePlanInput, requestSha256: string): void {
  const { root, archive } = readLocked(input.manifest);
  sceneCheck(archive.requestSha256 === requestSha256 && digest.safeParse(requestSha256).success
    && basename(input.manifest.path) === `scene-v${archive.revision}.json`, "SCENE_REQUEST_CHANGED");
  resolveScenePlan(input);
  const record = { revision: archive.revision, sha256: input.manifest.sha256, requestSha256 };
  sceneCheck(sceneHash(privateFile(root, "request.json", 4 * 1024 * 1024)) === requestSha256, "SCENE_REQUEST_CHANGED");
  publish(root, "approved.json", Buffer.from(JSON.stringify(record) + "\n"), false);
}
