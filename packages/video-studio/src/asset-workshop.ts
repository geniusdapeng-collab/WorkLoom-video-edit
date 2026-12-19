/**
 * Workspace asset workshop for the Edit host. This library never sends a request, decides
 * model eligibility, or authorizes a person's appearance. Only host-controlled callers
 * can import bytes, record reviews or supply a scoped, live Assets resolver.
 */
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { REQUIRED_PORTRAIT_ANGLES } from "./character-archive.js";
import { sceneHash, SCENE_IMAGE_MAX_BYTES } from "./scene-image.js";
import { compareAssetMedia, inspectAssetMedia } from "./asset-media.js";
import { check, digest, WorkshopError, WorkshopStore } from "./asset-workshop-store.js";

export { WorkshopError };
const token = z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,159}$/u)
  .refine(s => !["__proto__", "constructor", "prototype"].includes(s));
const label = z.string().min(1).max(512).refine(s => s === s.trim() && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s));
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const kind = z.enum(["character", "product", "scene"]);
const truth = z.enum(["factual", "creative"]);
const fields = z.record(token, label).refine(f => Object.keys(f).length <= 64);
const view = token.transform(v => v === "three-quarter" ? "threeQuarter" : v);
const viewList = z.array(view).min(1).max(64).refine(v => new Set(v).size === v.length);
const media = z.instanceof(Buffer).refine(b => b.length > 0 && b.length <= SCENE_IMAGE_MAX_BYTES);
const draftSchema = z.strictObject({
  kind, assetId: token, name: label, fields, purpose: token, projectId: token.optional(), truth: truth.optional(),
  expiresAt: z.iso.datetime({ offset: true }).optional(), previousRevisionId: hash.optional(),
  requiredViews: viewList,
  views: z.array(z.strictObject({
    view, data: media, origin: z.enum(["photo", "generated", "derived", "catalog"]),
    evidence: label, parentSha256: hash.optional(), recipe: label.optional(),
  })).max(64),
  claims: z.array(z.strictObject({ field: token, value: label, evidence: label })).max(128).optional(),
});
const projectSchema = z.strictObject({ projectId: token, purpose: token });
const previewSchema = projectSchema.extend({ draftId: hash.optional(), revisionId: hash.optional(), view });
const publication = z.strictObject({ draftId: hash, reviewer: label, note: label });
const suspension = z.strictObject({ revisionId: hash, view: view.optional(), reason: label, reviewer: label });
const selector = z.strictObject({
  kind, assetId: token.optional(), revisionId: token.optional(), name: label.optional(),
  fields: fields.optional(), truth: truth.optional(),
});
const searchSchema = selector.extend({ purpose: token, projectId: token });
const planSchema = z.strictObject({
  projectId: token, purpose: token,
  shots: z.array(z.strictObject({
    shotId: token, items: z.array(selector.extend({ views: viewList, source: z.enum(["local", "assets"]).optional() })).max(24),
  })).min(1).max(1000),
});
const bindingSchema = planSchema.extend({ round: z.number().int().positive(), planHash: hash });
const bindingKey = z.strictObject({ projectId: token, bindingId: hash });
const selectionKey = bindingKey.extend({ shotId: token, ordinal: z.number().int().nonnegative() });
const deliverySchema = selectionKey.extend({ sha256: hash, decisionId: token, useId: token });
const usageSchema = selectionKey.extend({
  stage: z.enum(["submitted", "composited", "received", "reviewed", "adopted"]), sha256: hash, evidence: label,
});
const feedbackSchema = selectionKey.extend({
  text: label,
  expectedRevisionId: token.optional(),
  archiveCorrect: z.boolean().optional(), inputSha256: hash.nullable().optional(),
  sourceCorrect: z.boolean().optional(), finalCorrect: z.boolean().optional(),
});
const remoteSchema = z.strictObject({
  data: media, sha256: hash, decisionId: token, useId: token.optional(), expiresAt: z.iso.datetime({ offset: true }).optional(),
});
const remotePreview = z.strictObject({ sha256: hash });
const impactSchema = z.strictObject({ revisionId: token, view: view.optional(), source: z.enum(["local", "assets"]).optional() });
const impactTarget = impactSchema.required({ source: true });
const impactReportSchema = z.strictObject({
  projectId: token.optional(),
  targets: z.array(impactTarget).min(1).max(128),
});

export type WorkshopDraftInput = z.input<typeof draftSchema>;
export type WorkshopSearchInput = z.input<typeof searchSchema>;
export type WorkshopPlanInput = z.input<typeof planSchema>;
export type WorkshopBindInput = z.input<typeof bindingSchema>;
export type WorkshopUsageInput = z.input<typeof usageSchema>;
export type WorkshopDeliveryInput = z.input<typeof deliverySchema>;
export type WorkshopFeedbackInput = z.input<typeof feedbackSchema>;
export type WorkshopImpactReportInput = z.input<typeof impactReportSchema>;
export type WorkshopKind = z.infer<typeof kind>;
type Truth = z.infer<typeof truth>;
type Inspection = ReturnType<typeof inspectAssetMedia>;
type Demand = WorkshopPlanInput["shots"][number]["items"][number];

export interface WorkshopRemoteRequest {
  tenantId: string; workspaceId: string; projectId: string; purpose: string;
  kind: WorkshopKind; assetId: string; revisionId: string; fields: Record<string, string>; view: string; truth?: Truth;
}
export type WorkshopRemoteResult = z.infer<typeof remoteSchema>;
export interface WorkshopOptions {
  root: string; tenantId: string; workspaceId: string;
  /** Metadata-only preflight. A failed preview never escalates to downloading the media. */
  previewRemote?: (request: WorkshopRemoteRequest) => { sha256: string };
  /** The host verifies the package signature, metadata, purpose, scope and current grant
   * on every invocation. No remote bytes or bearer credentials enter the local archive. */
  resolveRemote?: (request: WorkshopRemoteRequest) => WorkshopRemoteResult;
}
export type WorkshopDraft = Omit<WorkshopDraftInput, "views" | "truth"> & {
  draftId: string; parentDraftId?: string; gaps: string[]; truth: Truth;
  views: Array<Omit<WorkshopDraftInput["views"][number], "data"> & {
    sha256: string; width: number; height: number; inspection: Omit<Inspection, "thumbnailRGBA">;
  }>;
};
export type WorkshopRevision = WorkshopDraft & {
  revisionId: string; reviewer: string; note: string; publishedAt: string;
};
export interface WorkshopItem {
  ordinal: number; source: "local" | "assets"; kind: WorkshopKind; assetId: string; revisionId: string;
  fields: Record<string, string>; view: string; sha256: string; truth?: Truth; decisionId?: string;
}
export interface WorkshopGap {
  code: string; demand: Omit<Demand, "views">; view: string; shotIds: string[];
}
export interface WorkshopPlan {
  projectId: string; purpose: string; ready: boolean; gaps: WorkshopGap[]; planHash: string;
  shots: Array<{ shotId: string; items: WorkshopItem[] }>;
}
export interface WorkshopBinding extends WorkshopPlan { bindingId: string; round: number; requestHash: string }
type Scope = { projectId: string; purpose: string };
type Selection = z.input<typeof selectionKey>;
type EventBody = WorkshopUsageInput | (WorkshopFeedbackInput & { stage: "feedback"; cause: string });

export interface WorkshopImpactShot {
  projectId: string;
  shotId: string;
  views: Array<Pick<WorkshopItem, "kind" | "assetId" | "view" | "ordinal"> & {
    bindingId: string; round: number; received: boolean; reviewed: boolean; adopted: boolean; feedbackCauses: string[];
  }>;
}

// A shot can span multiple views, revisions and production rounds. Keep each
// occurrence for inspection but count a project/shot only once per stage.
function impactCounts(shots: Iterable<WorkshopImpactShot>) {
  const referenced = new Set<string>(), received = new Set<string>(), reviewed = new Set<string>();
  const adopted = new Set<string>(), feedback = new Set<string>();
  const byCause = new Map<string, Set<string>>();
  for (const { projectId, shotId, views } of shots) {
    const key = JSON.stringify([projectId, shotId]);
    referenced.add(key);
    for (const input of views) {
      if (input.received) received.add(key);
      if (input.reviewed) reviewed.add(key);
      if (input.adopted) adopted.add(key);
      for (const cause of input.feedbackCauses) {
        feedback.add(key);
        const affected = byCause.get(cause) ?? new Set<string>();
        affected.add(key);
        byCause.set(cause, affected);
      }
    }
  }
  return { referenced: referenced.size, received: received.size, reviewed: reviewed.size, adopted: adopted.size,
    feedback: feedback.size, feedbackCauses: Object.fromEntries([...byCause].map(([cause, affected]) => [cause, affected.size])) };
}

function selectionId(key: Selection) {
  return digest([key.projectId, key.bindingId, key.shotId, key.ordinal]);
}

function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  check(parsed.success, "WORKSHOP_INVALID");
  return parsed.data;
}

export const workshopIdentityFields = Object.freeze({
  character: Object.freeze(["lookId"]), product: Object.freeze(["skuId", "packId"]),
  scene: Object.freeze(["spaceId", "stateId"]),
});

function variant(entry: { kind: WorkshopKind; fields: Record<string, string> }) {
  const keys = workshopIdentityFields[entry.kind];
  check(keys.every(key => Object.hasOwn(entry.fields, key)), "WORKSHOP_IDENTITY_INCOMPLETE");
  return JSON.stringify(keys.map(key => entry.fields[key]));
}

function usable(entry: WorkshopDraft, scope: Scope) {
  return (!entry.expiresAt || Date.parse(entry.expiresAt) > Date.now())
    && (!entry.projectId || entry.projectId === scope.projectId) && entry.purpose === scope.purpose;
}

function matches(entry: WorkshopRevision, query: WorkshopSearchInput) {
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
  return usable(entry, query) && entry.kind === query.kind
    && (!query.assetId || entry.assetId === query.assetId) && (!query.truth || entry.truth === query.truth)
    && (!query.revisionId || entry.revisionId === query.revisionId)
    && (!query.name || normalize(entry.name) === normalize(query.name))
    && Object.entries(query.fields ?? {}).every(([key, value]) => Object.hasOwn(entry.fields, key) && entry.fields[key] === value);
}

/** Explicit evidence wins. A complaint alone cannot distinguish an archive problem from a bad take. */
function diagnose(issue: WorkshopFeedbackInput, item: WorkshopItem, observed?: string) {
  if (issue.archiveCorrect === false) return "archive";
  if (issue.expectedRevisionId && issue.expectedRevisionId !== item.revisionId) return "selection";
  if (issue.inputSha256 !== undefined && issue.inputSha256 !== item.sha256) return "submission";
  if (issue.sourceCorrect && issue.finalCorrect === false) return "edit";
  if (issue.sourceCorrect === false && issue.archiveCorrect === true
    && issue.expectedRevisionId === item.revisionId && (issue.inputSha256 ?? observed) === item.sha256)
    return "generation";
  return "unresolved";
}

export class AssetWorkshop {
  private readonly store: WorkshopStore;
  private readonly scope: Pick<WorkshopOptions, "tenantId" | "workspaceId">;
  private readonly resolver: WorkshopOptions["resolveRemote"];
  private readonly previewResolver: WorkshopOptions["previewRemote"];
  private readonly downloads = new Map<string, WorkshopDeliveryInput>();

  /** Host-only read. Check the original publication, scope and media together.
   * The ordinal refers to the publication's order, never a filtered search.
   * This method creates neither a workshop nor a production binding. */
  static readPublishedView(input: Pick<WorkshopOptions, "root" | "tenantId" | "workspaceId"> & Scope & {
    revisionId: string; assetId: string; kind: WorkshopKind; truth: Truth; view: string;
  }) {
    const { root, tenantId, workspaceId, view: angle, ...query } = parse(projectSchema.extend({
      root: z.string(), tenantId: token, workspaceId: token, revisionId: hash, assetId: token, kind, truth, view,
    }), input);
    const store = new WorkshopStore(root, tenantId, workspaceId, true);
    return store.run(false, db => {
      const { revisionId } = query;
      const body = store.read<Omit<WorkshopRevision, "revisionId">>(db, "revision", revisionId);
      const { draftId, reviewer, note, publishedAt, ...draft } = body;
      const revision = { ...body, revisionId };
      check(matches(revision, query) && !db.prepare("SELECT 1 FROM revision WHERE parent=?").get(revisionId),
        "WORKSHOP_PREVIEW_UNAVAILABLE", 404);
      AssetWorkshop.checkSuspension(db, revisionId, angle);
      parse(publication, { draftId, reviewer, note });
      const row = db.prepare("SELECT draft, kind, asset, purpose, project, parent FROM revision WHERE id=?").get(revisionId);
      check(Number.isFinite(Date.parse(publishedAt)) && !draft.gaps.length && store.key("draft", draft) === draftId
        && row?.draft === draftId && row.kind === draft.kind && row.asset === draft.assetId && row.purpose === draft.purpose
        && row.project === (draft.projectId ?? null) && row.parent === (draft.previousRevisionId ?? null), "WORKSHOP_RECORD_CHANGED", 409);
      store.read(db, "draft", draftId);
      const index = draft.views.findIndex(item => item.view === angle);
      const picture = draft.views[index];
      check(picture, "WORKSHOP_VIEW_UNKNOWN", 404);
      return { revision, picture, viewOrdinal: index + 1, data: store.bytes(db, picture.sha256) };
    });
  }

  constructor({ root, tenantId, workspaceId, resolveRemote, previewRemote }: WorkshopOptions) {
    this.scope = parse(z.strictObject({ tenantId: token, workspaceId: token }), { tenantId, workspaceId });
    this.store = new WorkshopStore(root, tenantId, workspaceId);
    this.resolver = resolveRemote;
    this.previewResolver = previewRemote;
  }

  draft(input: WorkshopDraftInput): WorkshopDraft {
    return this.createDraft(input);
  }

  private createDraft(input: WorkshopDraftInput, parent?: string): WorkshopDraft {
    const { views, ...entry } = parse(draftSchema, input);
    variant(entry);
    check(!entry.expiresAt || Date.parse(entry.expiresAt) > Date.now(), "WORKSHOP_EXPIRED", 403);
    check(views.reduce((bytes, photo) => bytes + photo.data.length, 0) <= 128 * 1024 * 1024, "WORKSHOP_TOO_LARGE", 413);
    check(new Set(views.map(row => row.view)).size === views.length, "WORKSHOP_DUPLICATE_VIEW");
    const factual = views.every(v => v.origin === "photo" || v.origin === "catalog");
    const status = entry.truth ?? (factual ? "factual" : "creative");
    check(factual || status === "creative", "WORKSHOP_PHOTO_REQUIRED");
    check(!entry.claims || (new Set(entry.claims.map(claim => claim.field)).size === entry.claims.length &&
      entry.claims.every(row => !Object.hasOwn(entry.fields, row.field) || entry.fields[row.field] === row.value)),
      "WORKSHOP_CLAIM_CONFLICT");
    const requiredViews = [...new Set(entry.kind === "character"
      ? [...REQUIRED_PORTRAIT_ANGLES, ...entry.requiredViews] : entry.requiredViews)];
    const gaps = requiredViews.filter(key => !views.some(v => v.view === key));
    check(gaps.length + views.length <= 64, "WORKSHOP_TOO_MANY_VIEWS");
    const thumbnails = new Map<string, string>();
    const pictures = views.map(({ data, ...meta }) => {
      // A reviewed manufacturer's catalogue is factual product evidence only.
      // It is never promoted to photography. No network request is made here.
      if (meta.origin === "catalog") {
        const source = URL.parse(meta.evidence);
        check(entry.kind === "product" && source?.protocol === "https:" && !source.username && !source.password
          && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(source.hostname) && !/\.(localhost|internal|local)$/i.test(source.hostname)
          && !source.search && !source.hash && meta.parentSha256 && (sceneHash(data) === meta.parentSha256 || meta.recipe),
        "WORKSHOP_CATALOG_EVIDENCE");
      }
      check(meta.origin !== "derived" || (meta.parentSha256 && meta.recipe), "WORKSHOP_DERIVATION_MISSING");
      const { thumbnailRGBA, ...inspection } = inspectAssetMedia(data);
      thumbnails.set(inspection.sha256, thumbnailRGBA);
      const { sha256, width, height } = inspection;
      check(Math.min(width, height) >= 240, "WORKSHOP_LOW_RESOLUTION");
      return { ...meta, inspection, sha256, width, height };
    });
    check(new Set(pictures.map(row => row.sha256)).size === pictures.length, "WORKSHOP_DUPLICATE_IMAGE");
    const candidate = { ...entry, ...(parent ? { parentDraftId: parent } : {}), truth: status, requiredViews, views: pictures, gaps };
    const draftId = this.store.key("draft", candidate);
    return this.store.run(true, db => {
      // Repeating an already published draft changes neither its bytes nor its authority.
      if (!db.prepare("SELECT 1 FROM revision WHERE draft=?").get(draftId)) this.checkLocalSources(db, candidate);
      const blob = db.prepare("INSERT OR IGNORE INTO blob VALUES (?, ?, ?)");
      for (const [index, picture] of pictures.entries()) {
        blob.run(picture.sha256, views[index]!.data, thumbnails.get(picture.sha256)!);
        this.store.bytes(db, picture.sha256);
      }
      db.prepare("INSERT OR IGNORE INTO draft VALUES (?, ?)").run(draftId, JSON.stringify(candidate));
      if (parent) {
        check(!db.prepare("SELECT 1 FROM revision WHERE draft=?").get(parent) && this.canPublish(db, candidate),
          "WORKSHOP_REPLACED", 409);
        db.prepare("INSERT OR IGNORE INTO supplement VALUES (?, ?)").run(parent, draftId);
        check(db.prepare("SELECT replacement FROM supplement WHERE previous=?").get(parent)?.replacement === draftId,
          "WORKSHOP_SUPPLEMENT_CONFLICT", 409);
      }
      return { ...candidate, draftId };
    });
  }

  /** An Assets binding is evidence of restricted inputs even when the service is offline.
   * Check the actual image AND any declared parent under the same write lock as the
   * local change. No decision, digest or other project's details leave this boundary. */
  private checkLocalSources(db: DatabaseSync, draft: Omit<WorkshopDraft, "draftId">) {
    if (!draft.views.length) return;
    const inputs = new Set(draft.views.flatMap(v => v.parentSha256 ? [v.sha256, v.parentSha256] : [v.sha256]));
    const restricted = new Set<string>();
    // The immutable binding body is authoritative. A stale secondary selection index
    // must not turn team inputs into local property.
    for (const row of db.prepare("SELECT id FROM binding").iterate()) {
      const binding = this.store.read<Omit<WorkshopBinding, "bindingId">>(db, "binding", String(row.id));
      for (const shot of binding.shots) for (const item of shot.items)
        if (item.source === "assets" && inputs.has(item.sha256)) restricted.add(item.sha256);
    }
    if (!restricted.size) return;

    // A separately reviewed local release may predate an identical team image.
    // Carry its unmodified view forward only in that release's own live lineage.
    const previous = draft.previousRevisionId;
    const denied = "WORKSHOP_USE_DENIED";
    check(previous && db.prepare("SELECT 1 FROM revision WHERE id=? AND NOT EXISTS (SELECT 1 FROM revision WHERE parent=?)")
      .get(previous, previous), denied, 403);
    const prior = this.revision(db, previous);
    check(prior.assetId === draft.assetId && prior.kind === draft.kind && variant(prior) === variant(draft)
      && prior.projectId === draft.projectId && prior.purpose === draft.purpose && prior.truth === draft.truth
      && (!prior.expiresAt || (draft.expiresAt && Date.parse(draft.expiresAt) <= Date.parse(prior.expiresAt))), denied, 403);
    const suspended = db.prepare("SELECT 1 FROM suspension WHERE revision=? AND (view='' OR view=?)");
    for (const picture of draft.views) {
      if (!restricted.has(picture.sha256) && !(picture.parentSha256 && restricted.has(picture.parentSha256))) continue;
      const before = prior.views.find(v => v.view === picture.view);
      check(before && before.sha256 === picture.sha256 && before.parentSha256 === picture.parentSha256
        && before.origin === picture.origin && before.evidence === picture.evidence && before.recipe === picture.recipe
        && !suspended.get(previous, picture.view), denied, 403);
    }
  }

  candidate(input: { draftId: string }): WorkshopDraft {
    const { draftId } = parse(z.strictObject({ draftId: hash }), input);
    return this.store.run(false, db => ({
      ...this.store.read<Omit<WorkshopDraft, "draftId">>(db, "draft", draftId), draftId,
    }));
  }

  private pending(db: DatabaseSync, scope: Scope, draftId?: string): WorkshopDraft[] {
    const rows = db.prepare(`
      SELECT d.id FROM draft d WHERE (? IS NULL OR d.id=?)
      AND NOT EXISTS (SELECT 1 FROM revision r WHERE r.draft=d.id)
      AND NOT EXISTS (SELECT 1 FROM supplement s WHERE s.previous=d.id) ORDER BY d.rowid DESC
    `).all(draftId ?? null, draftId ?? null);
    return rows.flatMap(row => {
      const id = String(row.id);
      const draft = { ...this.store.read<Omit<WorkshopDraft, "draftId">>(db, "draft", id), draftId: id };
      if (!usable(draft, scope)) return [];
      // A stale draft must be rebased on the current revision before display or publication.
      return this.canPublish(db, draft) ? [draft] : [];
    });
  }

  /** A second look, SKU/package or space/state can coexist under the same asset.
   * Only an explicit predecessor can retire a variant. A concurrent successor,
   * another scope, or an already occupied target variant blocks that write. */
  private canPublish(db: DatabaseSync, draft: Omit<WorkshopDraft, "draftId">) {
    const active = db.prepare(`
      SELECT r.id FROM revision r WHERE r.kind=? AND r.asset=? AND r.purpose=? AND r.project IS ?
        AND NOT EXISTS (SELECT 1 FROM revision next WHERE next.parent=r.id)
    `).all(draft.kind, draft.assetId, draft.purpose, draft.projectId ?? null);
    const prior = draft.previousRevisionId;
    if (prior && !active.some(row => row.id === prior)) return false;
    const target = variant(draft);
    return active.every(row => row.id === prior || variant(this.revision(db, String(row.id))) !== target);
  }

  candidates(input: Scope): WorkshopDraft[] {
    const scope = parse(projectSchema, input);
    return this.store.run(false, db => this.pending(db, scope));
  }

  /** This path serves scoped local previews only, never a historical snapshot or a remote blob. */
  preview(input: z.input<typeof previewSchema>): Buffer {
    const { draftId, revisionId, view, ...scope } = parse(previewSchema, input);
    check(Boolean(draftId) !== Boolean(revisionId), "WORKSHOP_PREVIEW_TARGET");
    return this.store.run(false, db => {
      const entry = draftId ? this.pending(db, scope, draftId)[0] : this.revision(db, revisionId!);
      check(entry && usable(entry, scope), "WORKSHOP_PREVIEW_UNAVAILABLE", 404);
      if (revisionId) {
        check(!db.prepare("SELECT 1 FROM revision WHERE parent=?").get(revisionId), "WORKSHOP_PREVIEW_UNAVAILABLE", 404);
        AssetWorkshop.checkSuspension(db, revisionId, view);
      }
      const picture = entry.views.find(v => v.view === view);
      check(picture, "WORKSHOP_VIEW_UNKNOWN", 404);
      return this.store.bytes(db, picture.sha256);
    });
  }

  /** Append only missing angles to a fresh candidate. Never mutate a reviewed draft. */
  supplement(input: Pick<WorkshopDraft, "draftId"> & Pick<WorkshopDraftInput, "views">) {
    const additions = parse(z.strictObject({ draftId: hash, views: draftSchema.shape.views.min(1) }), input);
    const candidate = this.candidate({ draftId: additions.draftId });
    check(additions.views.every(row => candidate.gaps.includes(row.view)), "WORKSHOP_NOT_MISSING");
    return this.updateViews(candidate, additions.views);
  }

  replaceView(input: { draftId: string; view: WorkshopDraftInput["views"][number] }) {
    const change = parse(z.strictObject({ draftId: hash, view: draftSchema.shape.views.element }), input);
    const candidate = this.candidate({ draftId: change.draftId });
    const previous = candidate.views.find(row => row.view === change.view.view);
    check(previous && previous.sha256 !== sceneHash(change.view.data), "WORKSHOP_NOT_REPLACEABLE");
    return this.updateViews(candidate, [], change.view);
  }

  private updateViews(candidate: WorkshopDraft, additions: WorkshopDraftInput["views"],
    replacement?: WorkshopDraftInput["views"][number]) {
    const { draftId, gaps: _gaps, parentDraftId: _parent, views, ...base } = candidate;
    const originals = this.store.run(false, db => views.map(row => replacement?.view === row.view ? replacement : ({
      view: row.view, data: this.store.bytes(db, row.sha256), origin: row.origin, evidence: row.evidence,
      parentSha256: row.parentSha256, recipe: row.recipe,
    })));
    return this.createDraft({ ...base, views: [...originals, ...additions] }, draftId);
  }

  /** Keep the review and all prior revisions. The previous pointer is a compare-and-swap, not a suggestion. */
  publish(input: z.input<typeof publication>): WorkshopRevision {
    const { draftId, reviewer, note } = parse(publication, input);
    return this.store.run(true, db => {
      const draft = this.store.read<Omit<WorkshopDraft, "draftId">>(db, "draft", draftId);
      check(!db.prepare("SELECT 1 FROM supplement WHERE previous=?").get(draftId), "WORKSHOP_REPLACED", 409);
      check(!draft.gaps.length, "WORKSHOP_VIEWS_MISSING");
      check(!draft.views.some(picture => picture.inspection.quality.issues.includes("EMPTY_OR_FLAT")), "WORKSHOP_EMPTY_MEDIA");
      check(!draft.expiresAt || Date.parse(draft.expiresAt) > Date.now(), "WORKSHOP_EXPIRED", 403);
      for (const picture of draft.views) this.store.bytes(db, picture.sha256);
      const existing = db.prepare("SELECT id FROM revision WHERE draft=?").get(draftId);
      if (existing) {
        const revision = this.revision(db, String(existing.id));
        check(reviewer === revision.reviewer && note === revision.note, "WORKSHOP_REVIEW_CONFLICT", 409);
        return revision;
      }
      check(this.canPublish(db, draft), "WORKSHOP_VERSION_CONFLICT", 412);
      // A different process can bind the same team image after local intake.
      this.checkLocalSources(db, draft);
      const body = { ...draft, draftId, reviewer, note, publishedAt: new Date().toISOString() };
      const revisionId = this.store.key("revision", body);
      db.prepare("INSERT INTO revision VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        revisionId, draftId, draft.kind, draft.assetId, draft.purpose, draft.projectId ?? null,
        draft.previousRevisionId ?? null, JSON.stringify(body),
      );
      return { ...body, revisionId };
    });
  }

  private revision(db: DatabaseSync, revisionId: string): WorkshopRevision {
    return { ...this.store.read<Omit<WorkshopRevision, "revisionId">>(db, "revision", revisionId), revisionId };
  }

  /** Suspending a view never silently reactivates an older version. Corrections publish a new revision. */
  suspend(input: z.input<typeof suspension>) {
    const request = parse(suspension, input);
    return this.store.run(true, db => {
      const entry = this.revision(db, request.revisionId);
      check(!request.view || entry.views.some(v => v.view === request.view), "WORKSHOP_VIEW_UNKNOWN");
      const body = JSON.stringify(request);
      db.prepare("INSERT OR IGNORE INTO suspension VALUES (?, ?, ?)").run(entry.revisionId, request.view ?? "", body);
      const row = db.prepare("SELECT body FROM suspension WHERE revision=? AND view=?").get(entry.revisionId, request.view ?? "");
      check(row?.body === body, "WORKSHOP_SUSPENSION_CONFLICT", 409);
      return request;
    });
  }

  private find(db: DatabaseSync, query: WorkshopSearchInput): WorkshopRevision[] {
    // Pick current first, then filter by scope and attributes. A missing current version
    // must never fall back to a historical package or an expired permission.
    const rows = db.prepare(`
      SELECT r.id FROM revision r
      WHERE r.kind=? AND r.purpose=? AND (r.project IS NULL OR r.project=?)
        AND (? IS NULL OR r.asset=?)
        AND ((? IS NOT NULL AND r.id=?) OR (? IS NULL AND NOT EXISTS
          (SELECT 1 FROM revision next WHERE next.parent=r.id)))
        AND NOT EXISTS (SELECT 1 FROM suspension s WHERE s.revision=r.id AND s.view='')
      ORDER BY r.rowid DESC
    `).all(query.kind, query.purpose, query.projectId, query.assetId ?? null, query.assetId ?? null,
      query.revisionId ?? null, query.revisionId ?? null, query.revisionId ?? null);
    return rows.map(row => this.revision(db, String(row.id))).filter(entry => matches(entry, query)).map(entry => {
      const suspended = new Set(db.prepare("SELECT view FROM suspension WHERE revision=?").all(entry.revisionId).map(v => v.view));
      return { ...entry, views: entry.views.filter(item => !suspended.has(item.view)) };
    });
  }

  search(input: WorkshopSearchInput) {
    const query = parse(searchSchema, input);
    return this.store.run(false, db => this.find(db, query));
  }

  similar(input: WorkshopSearchInput & { data: Buffer; limit?: number }) {
    const { data, limit = 20, ...query } = parse(searchSchema.extend({
      data: media, limit: z.number().int().min(1).max(100).optional(),
    }), input);
    const sample = inspectAssetMedia(data);
    return this.store.run(false, db => {
      const thumbnail = db.prepare("SELECT thumbnail FROM blob WHERE sha=?");
      return this.find(db, query).flatMap(entry => entry.views.map(item => {
        const thumbnailRGBA = thumbnail.get(item.sha256)?.thumbnail;
        check(typeof thumbnailRGBA === "string", "WORKSHOP_MEDIA_MISSING");
        return {
          revisionId: entry.revisionId, assetId: entry.assetId, view: item.view,
          ...compareAssetMedia(sample, { ...item.inspection, thumbnailRGBA }),
        };
      })).sort((a, b) => b.score - a.score).slice(0, limit);
    });
  }

  private remote(request: WorkshopRemoteRequest) {
    check(this.resolver, "WORKSHOP_REMOTE_UNAVAILABLE", 503);
    let response: WorkshopRemoteResult;
    try { response = parse(remoteSchema, this.resolver(structuredClone(request))); }
    catch { throw new WorkshopError("WORKSHOP_REMOTE_UNVERIFIED", 403); }
    check((!response.expiresAt || Date.parse(response.expiresAt) > Date.now()) &&
      sceneHash(response.data) === response.sha256, "WORKSHOP_REMOTE_UNVERIFIED", 403);
    return response;
  }

  private resolve(db: DatabaseSync, request: WorkshopPlanInput, preview?: WorkshopOptions["previewRemote"]): WorkshopPlan {
    const { projectId, purpose } = request;
    check(new Set(request.shots.map(s => s.shotId)).size === request.shots.length, "WORKSHOP_DUPLICATE_SHOT");
    const demands = request.shots.flatMap(s => s.items);
    check(demands.length && demands.reduce((n, d) => n + d.views.length, 0) <= 8000, "WORKSHOP_PLAN_SIZE");
    const gaps = new Map<string, WorkshopGap>();
    const checked = new Set<string>();
    const shots = request.shots.map(shot => {
      const items: WorkshopItem[] = [];
      for (const { views, ...demand } of shot.items) {
        const { source = "local", ...query } = demand;
        const report = (view: string, code: string) => {
          const key = digest({ demand, view, code });
          const gap = gaps.get(key) ?? { demand, view, code, shotIds: [] as string[] };
          if (!gap.shotIds.includes(shot.shotId)) gap.shotIds.push(shot.shotId);
          gaps.set(key, gap);
        };
        if (source === "assets") {
          const { assetId, revisionId, kind, truth, fields = {} } = query;
          check(assetId && revisionId && !query.name, "WORKSHOP_REMOTE_NEEDS_EXACT_ID");
          for (const view of views) {
            const target = { kind, assetId, revisionId, fields, view, truth };
            const remote = { ...this.scope, projectId, purpose, ...target };
            if (preview) {
              try {
                const { sha256 } = parse(remotePreview, preview(structuredClone(remote)));
                items.push({ source, ordinal: items.length, ...target, sha256 });
              } catch {
                report(view, "WORKSHOP_REMOTE_UNVERIFIED");
              }
              continue;
            }
            try {
              const { sha256, decisionId } = this.remote(remote);
              items.push({ source, ordinal: items.length, ...target, sha256, decisionId });
            } catch (error) {
              if (!(error instanceof WorkshopError)) throw error;
              report(view, error.code);
            }
          }
          continue;
        }
        check(query.assetId || query.revisionId || query.name || Object.keys(query.fields ?? {}).length,
          "WORKSHOP_SELECTOR_MISSING");
        const found = this.find(db, { ...query, projectId, purpose });
        for (const view of views) {
          const entry = found[0];
          if (!entry || found.length !== 1) {
            report(view, entry ? "WORKSHOP_AMBIGUOUS" : "WORKSHOP_NO_MATCH");
            continue;
          }
          const picture = entry.views.find(v => v.view === view);
          if (!picture) {
            report(view, "WORKSHOP_VIEW_MISSING");
            continue;
          }
          if (!checked.has(picture.sha256)) {
            this.store.bytes(db, picture.sha256);
            checked.add(picture.sha256);
          }
          const { kind, assetId, revisionId, fields, truth } = entry;
          items.push({ source, ordinal: items.length, kind, assetId, revisionId, fields, truth, view, sha256: picture.sha256 });
        }
      }
      check(new Set(items.map(i => digest([i.source, i.kind, i.assetId, i.revisionId, i.view]))).size === items.length,
        "WORKSHOP_DUPLICATE_INPUT");
      return { shotId: shot.shotId, items };
    });
    // A renewed grant may change decisionId. Its pinned bytes, revision and order must not change.
    const selected = shots.map(s => s.items.map(({ decisionId: _decision, ...fixed }) => fixed));
    const unresolved = [...gaps.values()];
    return { projectId, purpose, shots, gaps: unresolved, ready: !gaps.size,
      planHash: this.store.key("plan", { request, selected, unresolved }) };
  }

  plan(input: WorkshopPlanInput): WorkshopPlan {
    const request = parse(planSchema, input);
    return this.store.run(false, db => this.resolve(db, request, this.previewResolver));
  }

  bind(input: WorkshopBindInput): WorkshopBinding {
    const { round, planHash, ...request } = parse(bindingSchema, input);
    return this.store.run(true, db => {
      const existing = db.prepare("SELECT id FROM binding WHERE project=? AND round=?").get(request.projectId, round);
      if (existing) {
        const prior = this.pinned(db, request.projectId, String(existing.id));
        check(prior.planHash === planHash && prior.requestHash === digest(request), "WORKSHOP_LOCKED", 409);
        for (const shot of prior.shots) for (const item of shot.items) this.readInput(db, prior, item);
        return prior;
      }
      const plan = this.resolve(db, request);
      const firstGap = plan.gaps[0]?.code;
      if (firstGap) throw new WorkshopError(firstGap, firstGap === "WORKSHOP_AMBIGUOUS" ? 409 :
        firstGap === "WORKSHOP_REMOTE_UNAVAILABLE" ? 503 : firstGap === "WORKSHOP_REMOTE_UNVERIFIED" ? 403 : 422);
      check(plan.planHash === planHash, "WORKSHOP_PLAN_CHANGED", 409);
      const body = { ...plan, round, requestHash: digest(request) };
      const bindingId = this.store.key("binding", body);
      db.prepare("INSERT INTO binding VALUES (?, ?, ?, ?)").run(bindingId, request.projectId, round, JSON.stringify(body));
      const save = db.prepare("INSERT INTO selection VALUES (?, ?, ?, ?, ?, ?)");
      for (const { shotId, items } of plan.shots) for (const item of items)
        save.run(bindingId, shotId, item.ordinal, item.source, item.revisionId, item.view);
      return { ...body, bindingId };
    });
  }

  private pinned(db: DatabaseSync, projectId: string, bindingId: string): WorkshopBinding {
    const body = this.store.read<Omit<WorkshopBinding, "bindingId">>(db, "binding", bindingId);
    check(body.projectId === projectId, "WORKSHOP_PROJECT_MISMATCH", 403);
    return { ...body, bindingId };
  }

  /** Metadata for audits and remote prefetch only. This is not a grant to read or use any bytes. */
  binding(input: z.input<typeof bindingKey>): WorkshopBinding {
    const { bindingId, projectId } = parse(bindingKey, input);
    return this.store.run(false, db => this.pinned(db, projectId, bindingId));
  }

  private locate(db: DatabaseSync, key: Selection, prior?: WorkshopBinding) {
    const binding = prior?.bindingId === key.bindingId && prior.projectId === key.projectId ? prior :
      this.pinned(db, key.projectId, key.bindingId);
    const item = binding.shots.find(shot => shot.shotId === key.shotId)?.items[key.ordinal];
    check(item && item.ordinal === key.ordinal, "WORKSHOP_INPUT_UNKNOWN", 404);
    return { binding, item };
  }

  private readInput(db: DatabaseSync, scope: Scope, item: WorkshopItem, onDownload?: (grant: WorkshopRemoteResult) => void): Buffer {
    const { projectId, purpose } = scope;
    const { kind, assetId, fields, revisionId, truth, view, sha256 } = item;
    if (item.source === "assets") {
      const result = this.remote({ ...this.scope, projectId, purpose, kind, assetId, fields, revisionId, view, truth });
      check(result.sha256 === sha256, "WORKSHOP_REMOTE_CHANGED", 409);
      onDownload?.(result);
      return result.data;
    }
    const current = this.revision(db, revisionId);
    check(matches(current, { projectId, purpose, kind, assetId, fields, revisionId, truth }) &&
      current.views.some(v => v.view === view && v.sha256 === sha256), "WORKSHOP_USE_DENIED", 403);
    AssetWorkshop.checkSuspension(db, revisionId, view);
    return this.store.bytes(db, sha256);
  }

  private static checkSuspension(db: DatabaseSync, revisionId: string, view: string) {
    check(!db.prepare("SELECT 1 FROM suspension WHERE revision=? AND (view='' OR view=?)").get(revisionId, view),
      "WORKSHOP_SUSPENDED", 403);
  }

  read(input: Selection): Buffer {
    const key = parse(selectionKey, input);
    const id = selectionId(key);
    this.downloads.delete(id);
    let received: WorkshopDeliveryInput | undefined;
    const bytes = this.store.run(false, db => {
      const { binding, item } = this.locate(db, key);
      return this.readInput(db, binding, item, ({ useId, decisionId, sha256 }) => {
        if (useId) received = { ...key, useId, decisionId, sha256 };
      });
    });
    if (received) this.downloads.set(id, received);
    return bytes;
  }

  private delivered(db: DatabaseSync, key: Selection) {
    const row = db.prepare("SELECT id FROM delivery WHERE binding=? AND shot=? AND ordinal=?")
      .get(key.bindingId, key.shotId, key.ordinal);
    if (!row) return undefined;
    const receipt = this.store.read<WorkshopDeliveryInput>(db, "delivery", String(row.id));
    check(selectionId(receipt) === selectionId(key), "WORKSHOP_RECORD_CHANGED", 409);
    return receipt;
  }

  /** Audit metadata only. It never grants a second download or a new use. */
  delivery(input: Selection): WorkshopDeliveryInput | undefined {
    const key = parse(selectionKey, input);
    return this.store.run(false, db => {
      this.locate(db, key);
      return this.delivered(db, key);
    });
  }

  /** Bind an actual read to its platform grant, independently of planning and binding grants. */
  recordDelivery(input: WorkshopDeliveryInput, publish?: () => void): WorkshopDeliveryInput {
    const receipt = parse(deliverySchema, input);
    const ref = selectionId(receipt);
    const saved = this.store.run(true, db => {
      const { item } = this.locate(db, receipt);
      check(item.source === "assets" && item.sha256 === receipt.sha256, "WORKSHOP_WRONG_INPUT");
      const current = this.delivered(db, receipt);
      if (current && digest(current) === digest(receipt)) {
        check(!publish, "WORKSHOP_DELIVERY_ALREADY_RECORDED", 409);
        return current;
      }
      check(!this.events(db, receipt).some(event => event.stage !== "feedback"), "WORKSHOP_DELIVERY_CONFLICT", 409);
      const actual = this.downloads.get(ref);
      check(actual && digest(actual) === digest(receipt), "WORKSHOP_DELIVERY_UNVERIFIED", 403);
      const id = this.store.key("delivery", receipt);
      db.prepare(`
        INSERT INTO delivery VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(binding, shot, ordinal) DO UPDATE SET id=excluded.id, body=excluded.body
      `).run(id, receipt.bindingId, receipt.shotId, receipt.ordinal, JSON.stringify(receipt));
      // Publish under the write lock, after every grant check. A failed exclusive create rolls back the receipt.
      publish?.();
      return receipt;
    });
    if (this.downloads.get(ref)?.decisionId === saved.decisionId) this.downloads.delete(ref);
    return saved;
  }

  impacts(input: z.input<typeof impactSchema>) {
    const { revisionId, view, source = "local" } = parse(impactSchema, input);
    return this.store.run(false, db => db.prepare(`
      SELECT b.id AS bindingId, b.project AS projectId, b.round, s.shot AS shotId, s.ordinal, s.view
      FROM selection s JOIN binding b ON b.id=s.binding
      WHERE s.source=? AND s.revision=? AND (? IS NULL OR s.view=?) ORDER BY b.rowid, s.rowid
    `).all(source, revisionId, view ?? null, view ?? null).map(row => ({
      bindingId: String(row.bindingId), projectId: String(row.projectId), round: Number(row.round),
      shotId: String(row.shotId), ordinal: Number(row.ordinal), view: String(row.view),
    })));
  }

  /** Historical metadata only. Neither a download nor a grant. All targets
   * and event histories are read from the same workspace snapshot. */
  impactReport(input: WorkshopImpactReportInput) {
    const { targets, projectId } = parse(impactReportSchema, input);
    const key = (source: string, revision: string, angle?: string) => JSON.stringify([source, revision, angle]);
    const groups = new Map<string, Map<string, WorkshopImpactShot>>();
    const reports = targets.map(target => {
      const id = key(target.source, target.revisionId, target.view);
      check(!groups.has(id), "WORKSHOP_DUPLICATE_TARGET");
      const shots = new Map<string, WorkshopImpactShot>();
      groups.set(id, shots);
      return { target, shots };
    });
    return this.store.run(false, db => {
      // Only placeholder groups vary. OR also collapses overlapping whole-version
      // and single-view targets before reading the binding or any event.
      const filters = targets.map(() => "(s.source=? AND s.revision=? AND (? IS NULL OR s.view=?))").join(" OR ");
      const params = targets.flatMap(t => [t.source, t.revisionId, t.view ?? null, t.view ?? null]);
      const rows = db.prepare(`
        SELECT b.id, b.project, b.round, s.shot, s.ordinal, s.source, s.revision, s.view
        FROM selection s JOIN binding b ON b.id=s.binding
        WHERE (? IS NULL OR b.project=?) AND (${filters})
        ORDER BY b.rowid, s.rowid
      `).all(projectId ?? null, projectId ?? null, ...params);
      let prior: WorkshopBinding | undefined;
      const inputs = new Map<string, WorkshopItem[]>();
      for (const row of rows) {
        const bindingId = String(row.id), project = String(row.project), shotId = String(row.shot), ordinal = Number(row.ordinal);
        if (prior?.bindingId !== bindingId) {
          prior = this.pinned(db, project, bindingId);
          inputs.clear();
          for (const shot of prior.shots) inputs.set(shot.shotId, shot.items);
        }
        const item = inputs.get(shotId)?.[ordinal];
        check(item && prior.round === row.round && item.ordinal === ordinal && item.source === row.source
          && item.revisionId === row.revision && item.view === row.view, "WORKSHOP_RECORD_CHANGED", 409);
        const events = this.events(db, { bindingId, projectId: project, shotId, ordinal });
        check(events.every(e => e.bindingId === bindingId && e.projectId === project && e.shotId === shotId
          && e.ordinal === ordinal), "WORKSHOP_RECORD_CHANGED", 409);
        const stages = new Set(events.map(e => e.stage));
        const occurrence = { bindingId, round: prior.round, ordinal, kind: item.kind, assetId: item.assetId, view: item.view,
          received: stages.has("received"), reviewed: stages.has("reviewed"), adopted: stages.has("adopted"),
          feedbackCauses: [...new Set(events.flatMap(e => e.stage === "feedback" ? [e.cause] : []))] };
        const shotKey = JSON.stringify([project, shotId]);
        for (const angle of [undefined, item.view]) {
          const shots = groups.get(key(item.source, item.revisionId, angle));
          if (!shots) continue;
          const shot = shots.get(shotKey) ?? { projectId: project, shotId, views: [] };
          shot.views.push(occurrence);
          shots.set(shotKey, shot);
        }
      }
      const items = reports.map(({ target, shots }) => ({
        ...target, counts: impactCounts(shots.values()), shots: [...shots.values()],
      }));
      return { projectId: projectId ?? null, totals: impactCounts(items.flatMap(item => item.shots)), items };
    });
  }

  private events(db: DatabaseSync, key: z.input<typeof selectionKey>) {
    return db.prepare("SELECT id FROM event WHERE binding=? AND shot=? AND ordinal=? ORDER BY rowid")
      .all(key.bindingId, key.shotId, key.ordinal).map(row => {
        const eventId = String(row.id);
        return { ...this.store.read<EventBody>(db, "event", eventId), eventId };
      });
  }

  history(input: z.input<typeof selectionKey>) {
    const key = parse(selectionKey, input);
    return this.store.run(false, db => {
      this.locate(db, key);
      return this.events(db, key);
    });
  }

  private append<T extends EventBody>(db: DatabaseSync, event: T) {
    const eventId = this.store.key("event", event);
    db.prepare("INSERT INTO event VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .run(eventId, event.bindingId, event.shotId, event.ordinal, event.stage, JSON.stringify(event));
    return { ...event, eventId };
  }

  /** Attach receipts from the host. Recording an existing order does not authorize another use. */
  usage(input: WorkshopUsageInput) {
    return this.usageBatch([input])[0]!;
  }

  /** Receipt imports commit as a unit. A wrong hash or conflict on any shot rolls back earlier rows. */
  usageBatch(input: WorkshopUsageInput[]) {
    const events = parse(z.array(usageSchema).min(1).max(8000), input);
    return this.store.run(true, db => {
      let priorBinding: WorkshopBinding | undefined;
      return events.map(event => {
        const { item, binding } = this.locate(db, event, priorBinding);
        priorBinding = binding;
        if (item.source === "assets") {
          // The Assets consumer grant is scoped to internal, local-layered compositing.
          check(event.stage !== "submitted", "WORKSHOP_REMOTE_SUBMISSION_DENIED", 403);
          check(this.delivered(db, event)?.sha256 === item.sha256, "WORKSHOP_DELIVERY_MISSING", 409);
        }
        const prior = this.events(db, event);
        const has = (stage: WorkshopUsageInput["stage"]) => prior.some(row => row.stage === stage);
        if (event.stage === "submitted" || event.stage === "composited") {
          check(item.sha256 === event.sha256, "WORKSHOP_WRONG_INPUT");
          check(!has(event.stage === "submitted" ? "composited" : "submitted"), "WORKSHOP_USE_CONFLICT", 409);
        } else {
          if (event.stage === "received") check(has("submitted") || has("composited"), "WORKSHOP_INPUT_MISSING");
          if (event.stage === "reviewed") check(prior.some(row => row.stage === "received" && row.sha256 === event.sha256),
            "WORKSHOP_UNREVIEWED_OUTPUT");
          if (event.stage === "adopted") check(has("reviewed"), "WORKSHOP_REVIEW_MISSING");
        }
        return this.append(db, event);
      });
    });
  }

  feedback(input: WorkshopFeedbackInput) {
    const issue = parse(feedbackSchema, input);
    return this.store.run(true, db => {
      const { item } = this.locate(db, issue);
      const actual = this.events(db, issue).find(row => row.stage === "submitted" || row.stage === "composited");
      const cause = diagnose(issue, item, actual && "sha256" in actual ? actual.sha256 : undefined);
      const event = this.append(db, { ...issue, stage: "feedback" as const, cause });
      return { ...event, kind: item.kind, revisionId: item.revisionId, view: item.view };
    });
  }
}
