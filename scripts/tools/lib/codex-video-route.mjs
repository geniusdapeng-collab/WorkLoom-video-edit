/** Only the explicit brief selector enables HappyWan. Legacy hints can veto Ark, never authorize a provider. */
export const HAPPY_WAN_REQUIRED = "RENDER_PROJECT_MODEL_HAPPYWAN_REQUIRED";
export const HAPPY_WAN_NEXT = Object.freeze([
  "video.production.shots",
  "核对当前项目、已审分镜、付费授权和剩余预算。HappyWan 仅走正式服务，禁止交给 Ark Film。",
  "node --import tsx scripts/tools/render-project.mts --model happywan --project <原项目ID> --resolution 480p --aspect <已审画幅> --max-estimated-cny <本批获批金额>",
]);

function mentionsHappyWan(value) {
  return typeof value === "string" && /(?<![a-z0-9])happy[\s_-]*wan(?![a-z])/iu.test(value.normalize("NFKC"));
}

export function requiresHappyWanService(record) {
  return [record, record?.metadata, record?.brief, record?.metadata?.brief].some(source =>
    source && ([source.videoModelId, source.modelId, source.intent, source.rawIntent, source.customerOriginalIntent,
      source.requirements, source.specialRequirements].some(mentionsHappyWan)
      || [source.resolution, source.productionRequirements?.resolution].some(value =>
        typeof value === "string" && value.trim().toLowerCase() === "480p")));
}
