/** Private G6 inbox only. The caller verifies the provider record and obtains a human review.
 * Neither a search hit nor a successful image generation is an image-use grant.
 */
import { randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkSceneRights, inspectSceneInventory, readSceneDraft, sceneBoardPreview,
  type SceneInventory, type SceneInventoryReport, type SceneRights,
} from "./scene-archive.js";
import { sceneInbox } from "./scene-handoff.js";
import {
  prepareSceneImage, privateFile, SCENE_IMAGE_MAX_BYTES, SceneArchiveError, sceneCheck,
  sceneDimensions, sceneGeometry, sceneHash, type SceneRect,
} from "./scene-image.js";

export type { SceneRect, SceneRights };
type View = SceneInventory["views"][number];
type State = SceneInventory["spaces"][number];
type Location = Pick<View, "spaceId" | "stateId" | "cameraId">;
export type IpeInbox = { root: string; inventory?: string };
type Requirement = { shotId: string; code: string; safeRect?: SceneRect; viewId?: string };
export interface IpeDemand extends Location {
  id: string;
  aspectRatio: string;
  truth: State["truth"] | "unknown";
  description: string;
  shotIds: string[];
  requirements: Requirement[];
  prompt?: string;
  reusableViewIds: string[];
  reuseRejected?: Array<{ viewId: string; code: string }>;
}
export interface IpeReview {
  demandId: string;
  sourceSha256: string;
  description: string;
  people: "none";
  watermark: "none";
  locationVerified: boolean;
  protectedAreas?: SceneRect[];
  clearAreas?: SceneRect[];
  crop?: SceneRect;
}
export interface IpeIntakeInput extends IpeInbox {
  demandId: string;
  source: Buffer;
  origin: View["origin"];
  evidenceId: string;
  evidence: Record<string, unknown>;
  rights: SceneRights;
  review: IpeReview;
  shotIds?: string[];
}
export interface IpeIntakeReceipt {
  inventory: string;
  inventorySha256: string;
  revision: number;
  viewId: string;
  shotIds: string[];
  sourceSha256: string;
  evidenceSha256: string;
  selectionSha256: string;
  ready: boolean;
  crop: SceneRect;
}

const MAX_JSON = 4 * 1024 * 1024;
const id = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u;
const key = (v: Location) => JSON.stringify([v.spaceId, v.stateId, v.cameraId]);
const json = (v: unknown) => Buffer.from(JSON.stringify(v) + "\n");
const findState = (draft: SceneInventory, v: Location) => draft.spaces.find(state =>
  v.spaceId === state.spaceId && v.stateId === state.stateId);

function loadRequest(root: string) {
  const bytes = privateFile(root, "request.json", MAX_JSON);
  try {
    const { tenantId, workspaceId, projectId, modelId, aspectRatio, shots, shotIds: ids } = JSON.parse(bytes.toString("utf8"));
    const rows = shots ?? ids;
    sceneCheck(Array.isArray(rows) && rows.length && rows.length <= 1000, "IPE_REQUEST_INVALID");
    const shotIds = rows.map(row => typeof row === "string" ? row : row.shotId);
    sceneCheck(!ids || JSON.stringify(shotIds) === JSON.stringify(ids), "SCENE_SHOTS_MISMATCH");
    const spaces = rows.map(row => row.spaceId as string | undefined);
    return { spaces, project: { tenantId, workspaceId, projectId, modelId, aspectRatio, shotIds, requestSha256: sceneHash(bytes) } };
  } catch { throw new SceneArchiveError("IPE_REQUEST_INVALID"); }
}

function snapshot(input: IpeInbox) {
  const root = sceneInbox({ HR_SCENE_ARCHIVE_INBOX: input.root });
  sceneCheck(root && root === input.root, "SCENE_INBOX_INVALID");
  const name = input.inventory ?? "inventory.json";
  sceneCheck(/^inventory(?:-[A-Za-z0-9_-]{1,100})?\.json$/.test(name), "SCENE_INVENTORY_NAME_INVALID");
  const { project, spaces } = loadRequest(root);
  const inventory = { path: join(root, name), sha256: sceneHash(privateFile(root, name, MAX_JSON)) };
  const source = { ...project, inventory };
  const draft = readSceneDraft(source);
  sceneCheck(draft.requestSha256 === project.requestSha256, "SCENE_REQUEST_CHANGED");
  sceneCheck(draft.shots.every((shot, i) => !spaces[i] || !("spaceId" in shot) || shot.spaceId === spaces[i]),
    "SCENE_SPACE_MISMATCH");
  const report = inspectSceneInventory(source);
  const recheck = () => {
    sceneCheck(sceneHash(privateFile(root, "request.json", MAX_JSON)) === project.requestSha256, "SCENE_REQUEST_CHANGED");
    sceneCheck(sceneHash(privateFile(root, name, MAX_JSON)) === inventory.sha256, "SCENE_SELECTION_CHANGED");
  };
  recheck();
  return { root, project, spaces, draft, report, recheck };
}
type Snapshot = ReturnType<typeof snapshot>;

function reusable(s: Snapshot, state: State, views: View[], requirements: Requirement[]) {
  const result: string[] = [];
  const rejected: Array<{ viewId: string; code: string }> = [];
  const pinned = requirements.some(row => row.viewId);
  for (const view of views) {
    if (!view.ipeEvidenceSha256 || view.stateRevision !== state.revision) continue;
    try {
      sceneBoardPreview({ root: s.root, scope: s.draft.scope, state, view, now: Date.now() });
      const bytes = privateFile(s.root, view.sourceRef, SCENE_IMAGE_MAX_BYTES);
      sceneCheck(sceneHash(bytes) === view.sourceSha256, "SCENE_SOURCE_CHANGED");
      for (const row of requirements) sceneGeometry(bytes, s.draft.scope.aspectRatio, view, row.safeRect);
      if (!pinned) result.push(view.viewId);
    } catch (error) {
      if (!(error instanceof SceneArchiveError)) throw error;
      rejected.push({ viewId: view.viewId, code: error.code });
    }
  }
  return { reusableViewIds: result, ...(rejected.length ? { reuseRejected: rejected } : {}) };
}

function describe(s: Snapshot) {
  const { scope, revision } = s.draft;
  const { inventorySha256, selectionSha256, ready } = s.report;
  const { requestSha256 } = s.project;
  const groups = new Map<string, Location & { requirements: Requirement[] }>();
  const actions: Array<{ shotId: string; action: "assign-space-state-camera-and-truth"; spaceId?: string }> = [];
  s.draft.shots.forEach((shot, index) => {
    const row = s.report.shots[index]!;
    if (row.status !== "gap") return;
    const { shotId } = shot;
    if (shot.need === "unassigned") {
      const spaceId = s.spaces[index];
      actions.push({ shotId, action: "assign-space-state-camera-and-truth",
        ...(typeof spaceId === "string" && id.test(spaceId) ? { spaceId } : {}) });
      return;
    }
    if (shot.need !== "required") return;
    const { spaceId, stateId, cameraId, safeRect, viewId } = shot;
    const group = groups.get(key(shot)) ?? { spaceId, stateId, cameraId, requirements: [] as Requirement[] };
    group.requirements.push({ shotId, code: row.code ?? "SCENE_GAP", ...(viewId ? { viewId } : {}), ...(safeRect ? { safeRect } : {}) });
    groups.set(key(shot), group);
  });
  const demands: IpeDemand[] = [];
  for (const group of groups.values()) {
    const state = findState(s.draft, group);
    const views = s.draft.views.filter(view => key(view) === key(group));
    const { requirements } = group;
    // A parallel, unrelated location may be filled while this candidate is being reviewed.
    // Changes to this group's requirements, candidate set, state or the G6 request invalidate its id.
    const demandId = sceneHash(json({ scope, requestSha256, state, group, views }));
    const demand: IpeDemand = {
      ...group, id: demandId, truth: state?.truth ?? "unknown", description: state?.description ?? "",
      aspectRatio: scope.aspectRatio, shotIds: requirements.map(row => row.shotId),
      ...(state ? reusable(s, state, views, requirements) : { reusableViewIds: [] }),
    };
    if (state?.truth === "fictional") {
      const clear = [...new Set(requirements.flatMap(row => row.safeRect ? [JSON.stringify(row.safeRect)] : []))];
      demand.prompt = [
        "为虚构空间绘制一张静态空景，禁止用作实景证明。", state.description,
        "机位 " + group.cameraId + "，状态 " + group.stateId + "，画幅 " + scope.aspectRatio + "。",
        "保持地标方位、材质与光线方向，不镜像翻转。画面不含人物、文字、商标或水印。",
        clear.length ? "标题区保持干净低对比，裁切图像素矩形按左、上、宽、高标记 " + clear.join("、") : "",
      ].filter(Boolean).join(" ");
    }
    demands.push(demand);
  }
  s.recheck();
  return { scope, revision, requestSha256, inventorySha256, selectionSha256, ready,
    demands, unassigned: actions.map(row => row.shotId), actions };
}
/** One read-only report for local plans and automated hosts. The inventory selection,
 * digest and IPE grouping come from the same checked snapshot and JPEG preparation. */
export function inspectIpeInventory(input: IpeInbox) {
  const s = snapshot(input);
  return { report: s.report, ipe: describe(s) };
}
export function listIpeDemands(input: IpeInbox) {
  return inspectIpeInventory(input).ipe;
}

function target(input: IpeInbox & { demandId: string; shotIds?: string[] }) {
  const s = snapshot(input);
  sceneCheck(!existsSync(join(s.root, "approved.json")), "IPE_ALREADY_APPROVED");
  const demand = describe(s).demands.find(row => row.id === input.demandId);
  sceneCheck(demand, "IPE_DEMAND_CHANGED");
  const state = findState(s.draft, demand);
  sceneCheck(state, "SCENE_STATE_MISSING");
  const selected = input.shotIds ?? demand.shotIds;
  sceneCheck(Array.isArray(selected) && selected.length && selected.length <= demand.shotIds.length
    && new Set(selected).size === selected.length && selected.every(shot => demand.shotIds.includes(shot)), "IPE_SHOTS_INVALID");
  const requested = demand.requirements.filter(row => selected.includes(row.shotId));
  return { s, demand, state, shotIds: requested.map(row => row.shotId),
    safe: requested.flatMap(row => row.safeRect ? [row.safeRect] : []) };
}
type Target = ReturnType<typeof target>;

function validRect(rect: SceneRect) {
  return Array.isArray(rect) && rect.length === 4 && rect.every((n, index) =>
    Number.isInteger(n) && n >= (index < 2 ? 0 : 1) && n <= 16_000);
}
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));

/** A safe area constrains the crop origin to a union of rectangles, one per marked clear
 * region. Intersect these unions, then choose the largest exact aspect crop, nearest centre.
 * Never rescale, mirror, invent whitespace or infer landmarks from the source pixels.
 */
function autoCrop(width: number, height: number, aspect: string, review: IpeReview, safe: SceneRect[]): SceneRect {
  const [a, b] = aspect.split(":").map(Number) as [number, number];
  function gcd(x: number, y: number): number { return y ? gcd(y, x % y) : x; }
  const unit = gcd(a, b), dx = a / unit, dy = b / unit;
  const marks = review.protectedAreas ?? [];
  const left = Math.min(width, ...marks.map(r => r[0])), top = Math.min(height, ...marks.map(r => r[1]));
  const right = Math.max(0, ...marks.map(r => r[0] + r[2])), bottom = Math.max(0, ...marks.map(r => r[1] + r[3]));
  type Bounds = [number, number, number, number]; // Inclusive minX, minY, maxX, maxY.
  let boxes: Bounds[] = [[0, 0, left, top]];
  let intersections = 0;
  for (const [x, y, w, h] of safe) {
    const next = new Map<string, Bounds>();
    for (const [x1, y1, x2, y2] of boxes) {
      intersections += review.clearAreas?.length ?? 0;
      sceneCheck(intersections <= 1_000_000, "IPE_CROP_REVIEW_REQUIRED");
      for (const [cx, cy, cw, ch] of review.clearAreas ?? []) {
        const area: Bounds = [Math.max(x1, cx - x), Math.max(y1, cy - y),
          Math.min(x2, cx + cw - x - w), Math.min(y2, cy + ch - y - h)];
        if (area[0] <= area[2] && area[1] <= area[3]) next.set(area.join(","), area);
      }
      sceneCheck(next.size <= 4096, "IPE_CROP_REVIEW_REQUIRED");
    }
    sceneCheck(next.size, "SCENE_SAFE_AREA_MISSING");
    boxes = [...next.values()];
  }
  const minW = Math.max(240, ...safe.map(r => r[0] + r[2])), minH = Math.max(240, ...safe.map(r => r[1] + r[3]));
  let best: SceneRect | undefined, distance = Infinity;
  for (const [x1, y1, x2, y2] of boxes) {
    const scale = Math.floor(Math.min(Math.min(8000, width - x1) / dx, Math.min(8000, height - y1) / dy));
    const w = dx * scale, h = dy * scale;
    if (w < minW || h < minH || (best && w < best[2])) continue;
    const lowX = Math.max(x1, right - w), lowY = Math.max(y1, bottom - h);
    const highX = Math.min(x2, width - w), highY = Math.min(y2, height - h);
    if (lowX > highX || lowY > highY) continue;
    const x = clamp(Math.floor((width - w) / 2), lowX, highX);
    const y = clamp(Math.floor((height - h) / 2), lowY, highY);
    const delta = (2*x + w - width)**2 + (2*y + h - height)**2;
    if (!best || w > best[2] || delta < distance) {
      best = [x, y, w, h];
      distance = delta;
    }
  }
  sceneCheck(best, "IPE_CROP_IMPOSSIBLE");
  return best;
}

/** Reject multi-frame sources. The operator must review exactly one still, not just frame zero. */
export function checkStill(source: Buffer, codec: "png" | "mjpeg"): void {
  if (codec === "png") {
    for (let i = 8; i < source.length;) {
      sceneCheck(i + 12 <= source.length, "IPE_STILL_REQUIRED");
      const end = i + 12 + source.readUInt32BE(i);
      const kind = source.toString("latin1", i + 4, i + 8);
      sceneCheck(end <= source.length && !["acTL", "fcTL", "fdAT"].includes(kind)
        && crc32(source.subarray(i + 4, end - 4)) === source.readUInt32BE(end - 4), "IPE_STILL_REQUIRED");
      if (kind === "IEND") {
        sceneCheck(end === source.length && end === i + 12, "IPE_STILL_REQUIRED");
        return;
      }
      i = end;
    }
    throw new SceneArchiveError("IPE_STILL_REQUIRED");
  }
  const decoded = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", [
    "-v", "error", "-xerror", "-nostdin", "-threads", "1", "-noautorotate", "-protocol_whitelist", "pipe",
    "-max_pixels", "40000000", "-f", "image2pipe", "-c:v", codec, "-i", "pipe:0", "-frames:v", "2",
    "-threads", "1", "-f", "framehash", "pipe:1",
  ], { input: source, timeout: 30_000, maxBuffer: 64 * 1024, env: { PATH: process.env.PATH } });
  sceneCheck(!decoded.error && decoded.status === 0 && decoded.stdout.toString("ascii").match(/^0,/gm)?.length === 1,
    "IPE_STILL_REQUIRED");
}

/** Keep the source evidence private. Only the caller's already redacted, attributable record
 * may enter here. Refuse obvious credential fields, signed or inline URLs and machine paths. */
function evidenceFor(input: IpeIntakeInput) {
  const evidence = input.evidence;
  sceneCheck(evidence && typeof evidence === "object" && !Array.isArray(evidence) && Object.keys(evidence).length,
    "IPE_EVIDENCE_INVALID");
  function inspect(value: unknown, depth: number) {
    sceneCheck(depth <= 12, "IPE_EVIDENCE_INVALID");
    if (value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return;
    if (typeof value === "string") {
      sceneCheck(!/^(?:data:|file:|bearer\s|\/(?:Users|home|tmp|private)\/)|https?:\/\/[^/\s]+@|[?&](?:[^=&#]*signature|[^=&#]*token|accesskeyid|api[_-]?key|credential|sig)=/i.test(value),
        "IPE_EVIDENCE_PRIVATE");
      return;
    }
    sceneCheck(value && typeof value === "object", "IPE_EVIDENCE_INVALID");
    for (const [field, nested] of Object.entries(value)) {
      sceneCheck(!/(?:^__proto__$|^constructor$|^prototype$|password|secret|authorization|cookie|token$|api[_-]?key|private[_-]?key|credential|signature$|localPath|signedUrl)/i.test(field),
        "IPE_EVIDENCE_PRIVATE");
      if (["origin", "kind", "sourceType", "mode", "source"].includes(field) && nested === "generated") {
        sceneCheck(input.origin === "generated", "IPE_ORIGIN_MISMATCH");
      }
      inspect(nested, depth + 1);
    }
  }
  inspect(evidence, 0);
  sceneCheck(evidence.origin === undefined || evidence.origin === input.origin, "IPE_ORIGIN_MISMATCH");
  sceneCheck(!["aliyun", "imagegen"].includes(String(evidence.provider)) || input.origin === "generated", "IPE_ORIGIN_MISMATCH");
  return evidence;
}

/** First write all bytes to a private, uniquely named file. Link it into place only after
 * validation. We never rename over another writer and never delete another writer's files.
 */
function publish(root: string, name: string, data: Buffer, reuse: boolean, verify?: (path: string) => void) {
  const temp = join(root, "ipe-stage-" + randomUUID() + ".tmp");
  try {
    sceneCheck(realpathSync(root) === root, "SCENE_INBOX_INVALID");
    writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
    try {
      verify?.(temp);
      try { linkSync(temp, join(root, name)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        sceneCheck(reuse && privateFile(root, name, SCENE_IMAGE_MAX_BYTES).equals(data), "IPE_INVENTORY_CONFLICT");
      }
    } finally { unlinkSync(temp); }
  } catch (error) {
    if (error instanceof SceneArchiveError) throw error;
    throw new SceneArchiveError("SCENE_WRITE_FAILED");
  }
}

function save(t: Target, view: View, existing: boolean): IpeIntakeReceipt {
  const { s, shotIds } = t;
  const { root, draft, project } = s;
  sceneCheck(view.ipeEvidenceSha256 && view.crop, "SCENE_IPE_EVIDENCE_INVALID");
  const revision = draft.revision + 1;
  sceneCheck(Number.isSafeInteger(revision) && !existsSync(join(root, "scene-v" + revision + ".json")),
    "SCENE_REVISION_CONFLICT");
  const inventory = "inventory-ipe-v" + revision + ".json";
  const data = json({
    ...draft, revision, views: existing ? draft.views : [...draft.views, view],
    shots: draft.shots.map(shot => shotIds.includes(shot.shotId) ? { ...shot, viewId: view.viewId } : shot),
  });
  sceneCheck(data.length <= MAX_JSON, "SCENE_ARCHIVE_TOO_LARGE");
  const inventorySha256 = sceneHash(data);
  let report: SceneInventoryReport | undefined;
  publish(root, inventory, data, false, path => {
    const after = inspectSceneInventory({ ...project, inventory: { path, sha256: inventorySha256 } });
    after.shots.forEach((row, i) => {
      if (shotIds.includes(row.shotId)) {
        sceneCheck(row.status === "selected" && row.viewId === view.viewId, row.code ?? "IPE_ASSIGNMENT_FAILED");
      } else {
        sceneCheck(JSON.stringify(row) === JSON.stringify(s.report.shots[i]), "IPE_OTHER_SHOT_CHANGED");
      }
    });
    s.recheck();
    sceneCheck(!existsSync(join(root, "approved.json")), "IPE_ALREADY_APPROVED");
    report = after;
  });
  sceneCheck(report, "SCENE_WRITE_FAILED");
  return { inventory, inventorySha256, revision, viewId: view.viewId, shotIds,
    sourceSha256: view.sourceSha256, evidenceSha256: view.ipeEvidenceSha256, crop: view.crop,
    selectionSha256: report.selectionSha256, ready: report.ready };
}

/** Reuse only an exact, already reviewed view, after checking its live grant and crop for each shot. */
export function reuseIpeCandidate(input: IpeInbox & { demandId: string; viewId?: string }): IpeIntakeReceipt {
  const t = target(input);
  const viewId = input.viewId ?? t.demand.reusableViewIds[0];
  sceneCheck(viewId && t.demand.reusableViewIds.includes(viewId), "IPE_REUSE_UNAVAILABLE");
  const view = t.s.draft.views.find(v => v.viewId === viewId);
  sceneCheck(view, "IPE_REUSE_UNAVAILABLE");
  return save(t, view, true);
}

export function ingestIpeCandidate(input: IpeIntakeInput): IpeIntakeReceipt {
  const t = target(input);
  const { s, demand, state, safe, shotIds } = t;
  const { review, source, origin, evidenceId } = input;
  sceneCheck(Buffer.isBuffer(source) && source.length && source.length <= SCENE_IMAGE_MAX_BYTES, "SCENE_FILE_INVALID");
  const sourceSha256 = sceneHash(source);
  sceneCheck(review && review.sourceSha256 === sourceSha256 && review.demandId === demand.id, "IPE_REVIEW_MISMATCH");
  sceneCheck(Object.keys(review).every(k => ["sourceSha256", "demandId", "description", "people", "watermark",
    "locationVerified", "clearAreas", "protectedAreas", "crop"].includes(k)), "IPE_REVIEW_INVALID");
  sceneCheck(review.people === "none" && review.watermark === "none", "SCENE_NOT_CLEAN");
  sceneCheck(typeof review.description === "string" && review.description.trim() === review.description
    && review.description.length > 0 && review.description.length <= 119 && !/[\p{C}\p{Zl}\p{Zp}@＠【】\/\\]/u.test(review.description)
    && typeof evidenceId === "string" && id.test(evidenceId), "IPE_REVIEW_INVALID");
  sceneCheck(["photo", "generated", "illustration"].includes(origin) && typeof review.locationVerified === "boolean"
    && (origin === "photo" || !review.locationVerified) && (state.truth !== "verified-location"
      || origin === "photo" && review.locationVerified), "SCENE_LOCATION_UNVERIFIED");
  for (const marks of [review.protectedAreas, review.clearAreas]) {
    sceneCheck(marks === undefined || Array.isArray(marks) && marks.length <= 64 && marks.every(validRect), "IPE_RECT_INVALID");
  }
  sceneCheck(review.crop === undefined || validRect(review.crop), "IPE_RECT_INVALID");
  const evidence = evidenceFor(input);
  const { root, draft } = s;
  sceneCheck(origin === "generated" || !draft.views.some(v => v.sourceSha256 === sourceSha256 && v.origin === "generated"),
    "IPE_ORIGIN_MISMATCH");
  const proposed = json(input.rights);
  sceneCheck(proposed.length <= 64 * 1024, "SCENE_RIGHTS_INVALID");
  const rights = checkSceneRights(proposed, draft.scope, sourceSha256);
  // The same authorization record always addresses the same file, even if resubmitted
  // with re-ordered keys or different dates after revocation. A renewal needs new evidence.
  const rightsIdentity = sceneHash(json([draft.scope, sourceSha256, rights.evidenceId]));
  const rightsBytes = json({ ...rights, permissions: [...rights.permissions].sort() });
  const rightsSha256 = sceneHash(rightsBytes);
  const { width, height, codec } = sceneDimensions(source);
  checkStill(source, codec);
  const crop = review.crop ?? autoCrop(width, height, demand.aspectRatio, review, safe);
  const view: View = {
    viewId: "ipe-" + sceneHash(json([demand.id, sourceSha256, evidenceId, rightsSha256, crop, shotIds])),
    revision: 1, spaceId: demand.spaceId, stateId: demand.stateId, stateRevision: state.revision,
    cameraId: demand.cameraId, description: review.description, evidenceId, origin,
    locationVerified: review.locationVerified, watermark: review.watermark, people: review.people,
    sourceRef: "ipe-source-" + sourceSha256 + (codec === "png" ? ".png" : ".jpg"), sourceSha256,
    rightsRef: "ipe-rights-" + rightsIdentity + ".json", crop,
    ...(review.clearAreas ? { clearAreas: review.clearAreas } : {}),
    ...(review.protectedAreas ? { protectedAreas: review.protectedAreas } : {}),
  };
  sceneCheck(draft.views.length < 2000 && !draft.views.some(row => row.viewId === view.viewId), "IPE_VIEW_CONFLICT");
  for (const rect of safe) sceneGeometry(source, demand.aspectRatio, view, rect);
  // Decode before publishing any bytes. Preview and lock derive the same JPEG from this source.
  prepareSceneImage(source, sceneGeometry(source, demand.aspectRatio, view));
  const receipt = json({ schemaVersion: "workloom.ipe-evidence/v1", scope: draft.scope,
    requestSha256: s.project.requestSha256, demandId: demand.id, shotIds, state, view, rightsSha256, evidence });
  sceneCheck(receipt.length <= 256 * 1024, "IPE_EVIDENCE_TOO_LARGE");
  view.ipeEvidenceSha256 = sceneHash(receipt);
  s.recheck();
  sceneCheck(Date.parse(rights.expiresAt) > Date.now(), "SCENE_RIGHTS_EXPIRED");
  if (existsSync(join(root, view.rightsRef))) {
    const existing = privateFile(root, view.rightsRef, 64 * 1024);
    checkSceneRights(existing, draft.scope, sourceSha256);
    sceneCheck(sceneHash(existing) === rightsSha256, "SCENE_RIGHTS_CHANGED");
  }
  publish(root, view.sourceRef, source, true);
  publish(root, view.rightsRef, rightsBytes, true);
  publish(root, "ipe-evidence-" + view.ipeEvidenceSha256 + ".json", receipt, true);
  return save(t, view, false);
}
