/** Product images use their own signed field. Never append them to a G5 portrait set.
 * The operator supplies an exact revision and view, never a path in a prompt or a client URL. */
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  AssetWorkshop, isProductReference, productAssetBinding, productFieldProjection, sha256Json,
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
  const patterns = aliases.flatMap(alias => {
    const normalized = alias?.normalize("NFKC").replace(/\s+/gu, "");
    if (!normalized) return [];
    const text = Array.from(normalized).map(ch => ch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("\\s*");
    const before = /^[a-z0-9]/iu.test(normalized) ? "(?<![a-z0-9])" : "";
    const after = /[a-z0-9]$/iu.test(normalized) ? "(?![a-z0-9])" : "";
    return [new RegExp(before + text + after, "iu")];
  });
  const matches = (value: unknown, depth = 0): boolean => {
    if (depth > 4) return false;
    if (typeof value === "string") {
      const text = value.normalize("NFKC");
      return patterns.some(pattern => {
        const match = pattern.exec(text);
        return match && !/(?:无|不含|没有|不出现|不得出现|禁止出现|不展示|不显示|不拍摄|不包括|排除|\bwithout|\bno)\s*$/iu.test(text.slice(0, match.index));
      });
    }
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
