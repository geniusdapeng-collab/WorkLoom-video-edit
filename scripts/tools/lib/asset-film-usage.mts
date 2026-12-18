import { AssetWorkshop, WorkshopError, type WorkshopOptions } from "../../../packages/video-studio/src/asset-workshop.js";
import { verifyServiceSignature } from "./service-film-receipt.mts";

import { isProductReference, sha256Json, type ProductReference } from "../../../packages/video-studio/src/prompt-contract.js";

type Product = ProductReference & { ordinal:number; bindingSha256:string; visualReview:"unverified" };
function requireFact(ok:unknown): asserts ok {
  if (!ok) throw new WorkshopError("WORKSHOP_SERVICE_RECEIPT_INVALID",409);
}

/** Import the service's signed input and resulting clip receipts. No inferred visual pass or final adoption. */
export function receiveProductShots(options: WorkshopOptions, projectId:string, bytes:Buffer, publicKey:string) {
  const payload = verifyServiceSignature(bytes,publicKey);
  requireFact(payload.projectId === projectId && options.tenantId === payload.tenantId && options.workspaceId === payload.workspaceId
    && Array.isArray(payload.shots) && payload.shots.length > 0 && payload.shots.length <= 256);
  const workshop = new AssetWorkshop(options);
  const seen = new Set<string>();
  let expected: string | undefined;
  const targets = payload.shots.flatMap(shot=>{
    requireFact(!seen.has(shot.shotId));
    seen.add(shot.shotId);
    const product = (shot as typeof shot & {productReference?:Product}).productReference;
    if (!product) return [];
    const {ordinal, bindingSha256, visualReview, ...reference} = product;
    requireFact(isProductReference(reference) && bindingSha256 === sha256Json(reference) && visualReview === "unverified"
      && typeof shot.taskId === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(shot.taskId)
      && (!expected || expected === product.bindingId));
    expected = product.bindingId;
    requireFact(shot.provider === "happywan" && shot.shotId === product.shotId && Number.isInteger(ordinal)
      && product.ordinal >= 1 && product.ordinal <= 50 && [shot.sha256,shot.payloadHash,shot.requestHash].every(
        value=>typeof value === "string" && /^[a-f0-9]{64}$/.test(value)));
    const binding = workshop.binding({projectId,bindingId:product.bindingId});
    const items = binding.shots.find(s=>s.shotId===shot.shotId)?.items;
    const item = items?.[0];
    requireFact(binding.purpose === "edit.reference" && items?.length === 1 && item?.source==="local" && item.kind==="product"
      && item.ordinal===0 && item.assetId===product.assetId && item.revisionId===product.revisionId && item.view===product.view
      && item.fields.skuId===product.skuId && item.fields.packId===product.packId && item.sha256===product.sha256);
    return [{shot,product}];
  });
  requireFact(targets.length>0);
  const locked = workshop.binding({projectId,bindingId:expected!});
  requireFact(locked.shots.length===payload.shots.length && locked.shots.every((shot,i)=>
    shot.shotId===payload.shots[i]?.shotId && shot.items.length===Number(targets.some(t=>t.shot.shotId===shot.shotId))));
  const events = workshop.usageBatch(targets.flatMap(({shot,product})=>{
    const selection = {projectId,bindingId:product.bindingId,shotId:shot.shotId,ordinal:0};
    return [
      {...selection,stage:"submitted" as const,sha256:product.sha256,
        evidence:"payload="+shot.payloadHash+" image="+product.ordinal+" request="+shot.requestHash},
      {...selection,stage:"received" as const,sha256:shot.sha256,evidence:"task="+shot.taskId},
    ];
  }));
  return targets.map(({shot,product},index)=>({
    projectId,bindingId:product.bindingId,shotId:shot.shotId,ordinal:0,
    submitted:events[2*index]!.eventId,received:events[2*index+1]!.eventId,visualReview:"unverified",
  }));
}
