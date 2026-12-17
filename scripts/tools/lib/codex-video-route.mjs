/** Only the explicit brief selector enables HappyWan. Legacy hints can veto Ark, never authorize a provider. */
export const HAPPY_WAN_REQUIRED = "RENDER_PROJECT_MODEL_HAPPYWAN_REQUIRED";
export const HAPPY_WAN_NEXT = Object.freeze([
  "video.production.shots",
  "核对原项目、当前轮次、G6 提示词、G7 终审、逐镜规格及原账本剩余额度。HappyWan 仅走正式服务，禁止交给 Ark Film。",
  "查 video.production.g8Status 和 video.gen.jobs。仅在明确未提交时，按 docs/video-task-authorization.md 核验 G8 授权。有效任务配置由服务逐镜核销。",
  "node --import tsx scripts/tools/render-project.mts --model happywan --project <原项目ID> --resolution 480p --aspect <已审画幅> --only <未提交的获批镜号> --max-estimated-cny <本批获批金额> --summary-out <新的私有汇总>",
  "保留原生音频约定，明确禁用时加 --no-audio。用 --status --receipt <原回执> 回读，未知结果只查原单。等 service_post_ready 且 postAllowed=true 后按回执执行本机后期。",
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
