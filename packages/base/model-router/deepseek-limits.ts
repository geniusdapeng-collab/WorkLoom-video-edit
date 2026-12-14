/** Dependency-free limits for the canonical text model and its request planner. */
// The vendor updates this alias in place. documentedRelease is the routing
// baseline from https://api-docs.deepseek.com/zh-cn/updates/ (2026-12-14).
// Only modelId may be sent to the provider or compared with a response.
export const TEXT_PRIMARY_REGISTRY = Object.freeze({
  version: "2026-12-14.1",
  modelId: "deepseek-flash",
  documentedRelease: "DeepSeek-V4.1-Flash-1214",
} as const);
export const DEEPSEEK_FLASH_MODEL_ID = TEXT_PRIMARY_REGISTRY.modelId;
export const DEEPSEEK_FLASH_CONTEXT_TOKENS = 1_048_576 as const;
export const DEEPSEEK_FLASH_MAX_OUTPUT_TOKENS = 393_216 as const;

export function maxDeepSeekOutputForInput(
  inputTokens: number,
  contextTokens: number = DEEPSEEK_FLASH_CONTEXT_TOKENS,
  maxOutputTokens: number = DEEPSEEK_FLASH_MAX_OUTPUT_TOKENS,
): number {
  const remaining = contextTokens - inputTokens;
  if (remaining < 1) throw new Error("DEEPSEEK_CONTEXT_EXCEEDED");
  return Math.min(maxOutputTokens, remaining);
}
