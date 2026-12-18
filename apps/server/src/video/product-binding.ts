/** Product images use their own signed field. Never append them to a G5 portrait set.
 * The operator supplies an exact revision and view, never a path in a prompt or a client URL. */
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  AssetWorkshop, isProductReference, productAssetBinding, productFieldProjection, productMentionMatcher, sha256Json,
  type ProductReference, type PromptCompileOptions, type WorkshopPlanInput,
} from "@hyperreality/video-studio";
import { happyWanReferences } from "./gen/happywan-reference.js";

type Scope = { tenantId: string; workspaceId: string; projectId: string };
type Shot = { shotId?: unknown; fields?: unknown; [key: string]: unknown };
const purpose = "edit.reference";
const keys = ["props", "character", "scene", "action", "costume", "composition", "timeline", "director_instruction"];

function check(value: unknown, code: string): asserts value {
  if (!value) throw new Error(code);
}

export function productPin(env: NodeJS.ProcessEnv) {
  const { EDIT_ASSET_WORKSHOP_ROOT: root, EDIT_PRODUCT_ASSET_ID: assetId,
    EDIT_PRODUCT_REVISION_ID: revisionId, EDIT_PRODUCT_VIEW: view } = env;
  if ([assetId, revisionId, view].every(v => v === undefined)) return undefined;
  check(root && isAbsolute(root) && assetId && assetId === assetId.trim() && revisionId && /^[a-f0-9]{64}$/u.test(revisionId) && view && view === view.trim(),
    "PRODUCT_CONFIG_INVALID: 请同时指定资产库绝对路径、商品编号、版本摘要和视图");
  const selector = { kind: "product" as const, assetId, revisionId, truth: "factual" as const };
  return { root, selector, view, digest: sha256Json({ selector, view, purpose }) };
}
type Pin = NonNullable<ReturnType<typeof productPin>>;

export type ProductReviewEvidence = {
  schemaVersion: "workloom.product-review-evidence/v1"; selectionSha256: string;
  assetId: string; revisionId: string; name: string; model: string | null; skuId: string; packId: string;
  view: string; viewOrdinal: number; origin: "catalog" | "photo"; sourceHost: string | null;
  sha256: string; bytes: number; parentSha256: string | null; purpose: typeof purpose;
  researchComparison: {
    candidates: number; highRisk: number; differentLocations: number; unknownLocations: number; sameHost: number;
    sameLocations: number; matchingHashes: number;
  };
  restrictions: string[];
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// Compare locations conservatively. Transport, CDN query parameters and
// fragments cannot turn a restricted image into an independent source.
function location(value: unknown) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || !["http:", "https:"].includes(url.protocol)) return undefined;
  const host = url.hostname.replace(/\.$/u, "");
  try { return { host, path: decodeURIComponent(url.pathname) }; }
  catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

function compareResearch(images: unknown, picture: { evidence: string; sha256: string; parentSha256?: string }) {
  const source = location(picture.evidence);
  const candidates = Array.isArray(images) ? images : [];
  const result = { candidates: candidates.length, highRisk: 0, differentLocations: 0, unknownLocations: 0,
    sameHost: 0, sameLocations: 0, matchingHashes: 0 };
  for (const value of candidates) {
    const row = record(value), target = location(row.url);
    if (row.license_risk === "high") result.highRisk++;
    // Search results are provenance, never an authorization decision or a
    // replacement for the media approved in the local workshop.
    if ([row.sha256, row.parentSha256, row.parent_sha256].some(hash => typeof hash === "string"
      && [picture.sha256, picture.parentSha256].includes(hash.trim().toLowerCase()))) result.matchingHashes++;
    if (!source || !target) { result.unknownLocations++; continue; }
    if (source.host === target.host) {
      result.sameHost++;
      if (source.path === target.path) { result.sameLocations++; continue; }
    }
    result.differentLocations++;
  }
  return result;
}

/** Input must be the exact accepted G1 re-read by the host guard. No supplied
 * summary, reviewer note, URL, raw image or grant is forwarded to the model. */
export function productReviewEvidence(env: NodeJS.ProcessEnv, scope: Scope, g1Content: string): ProductReviewEvidence | undefined {
  const pin = productPin(env);
  let g1: Record<string, unknown>;
  try { g1 = record(JSON.parse(g1Content)); }
  catch { throw new Error("PRODUCT_G1_INVALID"); }
  const metadata = record(g1.requestedMetadata), facts = record(g1.facts), owner = record(facts.scope);
  check(metadata._requiredProductSelection === pin?.digest, "PRODUCT_RESUME_CONFIG_CHANGED");
  if (!pin) return undefined;
  const { tenantId, workspaceId, projectId } = scope;
  check(owner.tenantId === tenantId && owner.workspaceId === workspaceId && owner.projectId === projectId, "PRODUCT_SCOPE_MISMATCH");
  const { revision, picture, data, viewOrdinal } = AssetWorkshop.readPublishedView({
    root: pin.root, tenantId, workspaceId, projectId, purpose, ...pin.selector, view: pin.view,
  });
  const { assetId, revisionId, fields, name } = revision;
  const { skuId, packId, model, aliases } = fields;
  check(skuId && packId && [name, skuId, packId, model].every(v => !v || !/(?:[?=\\]|:\/\/|(?:^|\s)\/|\.\.\/)/u.test(v)),
    "PRODUCT_IDENTITY_INVALID");
  const key = (value: unknown) => typeof value === "string" ? value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "") : "";
  const names = new Set([name, model, skuId, ...(aliases ?? "").split(/[,，、|]/u)].map(key).filter(Boolean));
  if (model && !key(name).endsWith(key(model))) names.add(key(name) + key(model));
  const request = record(facts.productQuery), briefName = record(metadata.brief).product;
  check(names.has(key(request.name)) && (briefName === undefined || names.has(key(briefName)))
    && (request.model === undefined || Boolean(model) && key(request.model) === key(model)), "PRODUCT_IDENTITY_MISMATCH");
  const { origin, sha256, parentSha256, view } = picture;
  check((origin === "catalog" || origin === "photo") && view === pin.view, "PRODUCT_VIEW_UNAVAILABLE");
  check(happyWanReferences(["data:image/jpeg;base64," + data.toString("base64")])[0]?.sha256 === sha256, "PRODUCT_BYTES_CHANGED");
  const sourceHost = origin === "catalog" ? location(picture.evidence)?.host ?? null : null;
  const researchComparison = compareResearch(record(record(facts.dossier).visual_assets).images, picture);
  return {
    schemaVersion: "workloom.product-review-evidence/v1", selectionSha256: pin.digest,
    assetId, revisionId, name, model: model ?? null, skuId, packId, view, viewOrdinal, origin, sourceHost,
    sha256, bytes: data.length, parentSha256: parentSha256 ?? null, purpose, researchComparison,
    restrictions: [
      "工坊已审版本和所选 JPEG 摘要已核对。图序从 1 开始，按发布档案排列。仅拟用于本项目商品出镜镜头的外观参考，逐镜绑定与提交须另行核验。",
      "catalog 与 photo 是档案来源标记，原图摘要取自档案。不能据此断言实拍、厂商背书或新增商品事实，不授予商业发布许可。",
      "G1 研究候选图及其限制保持原样。地址或摘要重合时不能视为独立来源。地址不同不证明图像独立，地址不明不能当作来源已核实。",
    ],
  };
}

/** G1 and the archived resume request must share exactly this selection.
 * A new start ignores client metadata under this key. Resuming an existing
 * snapshot must never silently add, remove or replace a pinned product. */
export function productSelectionMetadata(input: Record<string, unknown>, pin: Pin | undefined, resume: boolean) {
  const metadata = structuredClone(input);
  if (resume) check(metadata._requiredProductSelection === pin?.digest, "PRODUCT_RESUME_CONFIG_CHANGED");
  delete metadata._requiredProductSelection;
  if (pin) metadata._requiredProductSelection = pin.digest;
  return metadata;
}

function lookup(pin: Pin, scope: Scope) {
  const shop = new AssetWorkshop({ root: pin.root, tenantId: scope.tenantId, workspaceId: scope.workspaceId });
  const rows = shop.search({ ...pin.selector, projectId: scope.projectId, purpose });
  const product = rows[0];
  check(rows.length === 1 && product && product.fields.skuId && product.fields.packId, "PRODUCT_REVISION_UNAVAILABLE");
  const image = product.views.find(p => p.view === pin.view);
  check(image?.origin === "photo" || image?.origin === "catalog", "PRODUCT_VIEW_UNAVAILABLE");
  return { shop, product, image, origin: image.origin };
}

export function checkProductSelection(pin: Pin, scope: Scope) {
  // Reject incompatible original bytes before starting any preproduction model call.
  const { shop, image } = lookup(pin, scope);
  const data = shop.preview({ projectId: scope.projectId, purpose, revisionId: pin.selector.revisionId, view: pin.view });
  check(happyWanReferences(["data:image/jpeg;base64," + data.toString("base64")])[0]?.sha256 === image.sha256,
    "PRODUCT_BYTES_CHANGED");
}

// Match literal names only in visible content. Never search the whole JSON:
// ids, dialogue, negative clauses and the previous projection could all cause false matches.
function visualMatch(product: ReturnType<typeof lookup>["product"]) {
  const { fields, name } = product;
  const aliases = [name, fields.skuId, fields.model, ...(fields.aliases ?? "").split(/[,，、|]/u)];
  const mentions = productMentionMatcher(aliases);
  const matches = (value: unknown, depth = 0): boolean => {
    if (depth > 4) return false;
    if (typeof value === "string") return mentions(value);
    if (Array.isArray(value)) return value.some(item => matches(item, depth + 1));
    if (!value || typeof value !== "object") return false;
    const object = value as Record<string, unknown>;
    if (typeof object.string === "string") return matches(object.string, depth + 1);
    return Object.entries(object).some(([k, item]) => !k.startsWith("_") && !["negative", "dialogue", "audio"].includes(k)
      && matches(item, depth + 1));
  };
  return (shot: Shot) => {
    const fields = shot.fields as Record<string, unknown> | undefined;
    return keys.some(key => matches(fields?.[key] ?? shot[key]));
  };
}

function demand(pin: Pin, projectId: string, shots: Shot[], product: ReturnType<typeof lookup>["product"]): WorkshopPlanInput {
  const matches = visualMatch(product);
  const planned = shots.map(source => {
    check(typeof source.shotId === "string", "PRODUCT_SHOT_INVALID");
    return { shotId: source.shotId, items: matches(source) ? [{ ...pin.selector, views: [pin.view] }] : [] };
  });
  check(planned.some(s => s.items.length), "PRODUCT_SHOT_MISSING: 镜头的画面字段未写出已选商品名称、别名或型号");
  return { purpose, projectId, shots: planned };
}

/** Do not re-bind at G7, when issuing a grant or when authorizing a submission.
 * Even a shot with no product must occupy its original place in the locked plan. */
function locked(pin: Pin, scope: Scope, shots: Shot[], round: number, bindingId?: string) {
  const { shop, product, image, origin } = lookup(pin, scope);
  const request = demand(pin, scope.projectId, shots, product);
  const plan = shop.plan(request);
  check(plan.ready, "PRODUCT_PLAN_UNAVAILABLE");
  const binding = bindingId === undefined ? shop.bind({ ...request, round, planHash: plan.planHash })
    : shop.binding({ projectId: scope.projectId, bindingId });
  check(binding.purpose === purpose && binding.planHash === plan.planHash && binding.round === round
    && isDeepStrictEqual(binding.shots, plan.shots), "PRODUCT_BINDING_CHANGED");
  const media = (shotId: string) => {
    const shot = binding.shots.find(s => s.shotId === shotId);
    check(shot, "PRODUCT_SHOT_MISSING");
    if (!shot.items.length) return undefined;
    const item = shot.items[0]!;
    check(shot.items.length === 1 && item.ordinal === 0 && item.source === "local" && item.kind === "product"
      && item.truth === "factual" && item.assetId === product.assetId && item.revisionId === product.revisionId
      && item.view === pin.view && item.sha256 === image.sha256, "PRODUCT_INPUT_CHANGED");
    const bytes = shop.read({ bindingId: binding.bindingId, projectId: scope.projectId, shotId, ordinal: 0 });
    const url = "data:image/jpeg;base64," + bytes.toString("base64");
    check(happyWanReferences([url])[0]?.sha256 === item.sha256, "PRODUCT_BYTES_CHANGED");
    const ref: ProductReference = { bindingId: binding.bindingId, shotId, assetId: product.assetId,
      revisionId: product.revisionId, name: product.name, view: item.view, origin,
      skuId: product.fields.skuId!, packId: product.fields.packId!, sha256: item.sha256, bytes: bytes.length };
    check(isProductReference(ref), "PRODUCT_REFERENCE_INVALID");
    return { ref, url, purpose: { sha256: ref.sha256, bindingSha256: sha256Json(ref) } };
  };
  return { bindingId: binding.bindingId, media };
}

export function attachProductBindings(pin: Pin | undefined, scope: Scope, round: number,
  shots: { source: Shot; compile: PromptCompileOptions }[], prior?: string) {
  if (!pin) {
    check(!prior, "PRODUCT_CONFIG_MISSING");
    return undefined;
  }
  const plan = locked(pin, scope, shots.map(s => s.source), round, prior);
  for (const { source, compile } of shots) {
    check(compile.model.modelId === "happywan" && !compile.productReference
      && !compile.assets?.some(a => a.field === "productReferences"), "PRODUCT_COMPILE_CONFLICT");
    const image = plan.media(String(source.shotId));
    if (!image) continue;
    compile.productReference = image.ref;
    const assets = compile.assets ??= [];
    assets.splice(assets.length - Number(!!compile.sceneReference), 0,
      { field: "productReferences", ...productAssetBinding(image.ref) });
  }
  return plan.bindingId;
}

export function productMediaReader(env: NodeJS.ProcessEnv, scope: Scope, shots: Shot[], round: number, bindingId: unknown) {
  const pin = productPin(env);
  check(pin && typeof bindingId === "string" && /^[a-f0-9]{64}$/u.test(bindingId), "PRODUCT_CONFIG_MISSING");
  return locked(pin, scope, shots, round, bindingId).media;
}

export function verifiedProduct(input: {
  env: NodeJS.ProcessEnv; scope: Scope; shots: Shot[]; shotId: string; round: number;
  bindingId: unknown; product?: ProductReference; field: unknown;
}) {
  const { bindingId, product, field } = input;
  if (bindingId === undefined && product === undefined && field === undefined) return undefined;
  const current = productMediaReader(input.env, input.scope, input.shots, input.round, bindingId)(input.shotId);
  check(isDeepStrictEqual(current?.ref, product)
    && isDeepStrictEqual(field, current && productFieldProjection(current.ref)), "PRODUCT_REFERENCE_CHANGED");
  return current;
}
