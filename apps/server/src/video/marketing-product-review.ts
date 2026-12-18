/** Only the worker supplies G6 references. Keep the actual images, locators,
 * revision keys and grants out of review text, prompt fields and archives. */
import { isDeepStrictEqual } from "node:util";
import { productFieldProjection, type PromptCompileOptions, type ProductReference, type PrdMarketingAuthority } from "@hyperreality/video-studio";
import { checkProductSelection, productMediaReader, productPin } from "./product-binding.js";
import type { MarketingScope } from "./marketing-authority.js";

type Shot = { shotId: string; fields?: unknown };
type Binding = { bindingId: string | undefined; contracts: ReadonlyArray<{ shotId: string; productReference?: ProductReference }> };
const checkId = "marketing-workshop-reference-v1";

function check(value: unknown): asserts value {
  if (!value) throw new Error("MARKETING_PRODUCT_REFERENCE_UNVERIFIED");
}

function usage(origin: ProductReference["origin"]) {
  return "本镜已绑定工坊发布的商品" + (origin === "catalog" ? "目录图" : "照片")
    + "，仅供本次生成参考。研究图及候选图仍禁用。绑定不授予商用或发布权，不证明商品属性、实拍、体验或人物背书。不得将审核说明写入镜头。";
}

/** Reopen the exact existing binding, including its empty shots. Never bind a
 * second plan, even for a revised or previously reviewed prompt package. */
function readSelection(env: NodeJS.ProcessEnv, scope: MarketingScope, g1: string, shots: Shot[], binding: Binding, final: boolean) {
  const original = JSON.parse(g1), pin = productPin(env);
  check(pin && original?.requestedMetadata?._requiredProductSelection === pin.digest && isDeepStrictEqual(original?.facts?.scope, scope)
    && binding.contracts.length === shots.length && new Set(shots.map(s => s.shotId)).size === shots.length);
  checkProductSelection(pin, scope);
  const media = productMediaReader(env, scope, shots, scope.attempt, binding.bindingId);
  const notes = new Map<string, string>();
  for (const [index, shot] of shots.entries()) {
    const contract = binding.contracts[index], current = media(shot.shotId)?.ref;
    check(contract?.shotId === shot.shotId && isDeepStrictEqual(contract.productReference, current));
    const field = (shot.fields as Record<string, unknown> | undefined)?.productReferences;
    if (final || field !== undefined) check(isDeepStrictEqual(field, current && productFieldProjection(current)));
    if (current) notes.set(shot.shotId, usage(current.origin));
  }
  check(notes.size && new Set(notes.values()).size === 1);
  return notes;
}

// The semantic proof binds both the explicit upstream context and the
// authority appended by the model adapter. Replay the same version of both.
function legacyG6(prior?: Record<string, unknown>) {
  if (!prior) return false;
  const checks = (prior.autoApproval as Record<string, unknown> | undefined)?.checks;
  check(Array.isArray(checks));
  const markers = checks.filter(item => item?.id === checkId);
  if (!markers.length) return true;
  check(markers.length === 1 && markers[0].category === "deterministic" && markers[0].status === "passed");
  return false;
}

export function productAuthorInput(current: PrdMarketingAuthority, prior?: Record<string, unknown>): PrdMarketingAuthority {
  if (!current.productReview || !legacyG6(prior)) return current;
  const { productReview: _new, ...original } = current;
  return original;
}

export function g6ProductUse(env: NodeJS.ProcessEnv, scope: MarketingScope, g1: string, bindingId: string | undefined,
  input: { source: Shot; compile: PromptCompileOptions }[], prior?: Record<string, unknown>) {
  const shots = input.map(item => item.source);
  const contracts = input.map(({ source, compile }) => ({ shotId: source.shotId, productReference: compile.productReference }));
  const notes = readSelection(env, scope, g1, shots, { bindingId, contracts }, false);
  if (prior) check(prior.productBindingId === bindingId);
  if (legacyG6(prior)) return undefined;
  const note = notes.values().next().value!;
  return {
    check: { id: checkId, pass: true, hard: true, detail: "已逐镜核对商品引用与本次工坊选图" },
    context: { productReferenceUse: "以下仅适用于含 productReferences 字段的镜头，其余镜头无商品图。" + note },
  };
}

export type MarketingProductBinding = Binding;
export function reviewedProductUse(env: NodeJS.ProcessEnv, scope: MarketingScope, g1: string, shots: Shot[], binding: Binding) {
  const read = () => readSelection(env, scope, g1, shots, binding, true);
  const initial = read();
  return {
    verify: () => check(isDeepStrictEqual(initial, read())),
    context: (shotId: string) => initial.has(shotId) ? { productReferenceUse: initial.get(shotId)! } : {},
  };
}
