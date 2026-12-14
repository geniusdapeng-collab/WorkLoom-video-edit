import { describe, expect, it } from "vitest";
import { resolveTextScenePolicy, textScenePolicyReceipt } from "./deepseek-policy.js";
import { OpenAiCompatibleProvider } from "./providers.js";
import { TEXT_PRIMARY_REGISTRY, TEXT_PRIMARY_REGISTRY_VERSION } from "./token-budget.js";

describe("Edit Flash release and transport identity", () => {
  it("keeps the documented release separate from the provider ID for creation and review", () => {
    expect(Object.isFrozen(TEXT_PRIMARY_REGISTRY)).toBe(true);
    expect(TEXT_PRIMARY_REGISTRY_VERSION).toBe("2026-12-14.1");
    for (const scene of [
      "video.prompt.synthesis", "video.quality.producer-review", "video.quality.final-review",
      "edit-ideate", "edit-story-review", "edit-script", "edit-cutcheck",
    ]) {
      const policy = resolveTextScenePolicy(scene);
      expect(textScenePolicyReceipt(policy)).toMatchObject({
        modelKey: "text.primary", modelId: "deepseek-flash",
        documentedRelease: "DeepSeek-V4.1-Flash-1214", registryVersion: "2026-12-14.1",
        fallback: "same-model-only",
      });
      if (policy.sameModelAs) expect(resolveTextScenePolicy(policy.sameModelAs).modelId).toBe(policy.modelId);
    }
  });

  it.each(["deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1214", "DeepSeek-V4.1-Flash-1214"])(
    "rejects a dated request ID before dispatch (%s)", model => {
      expect(() => new OpenAiCompatibleProvider(model, { baseUrl: "https://model.invalid" }))
        .toThrow("MODEL_ID_NOT_ALLOWED");
    },
  );

  it.each(["chat", "responses"] as const)("sends only the official alias over %s", async protocol => {
    const structured = protocol === "responses";
    let sent: Record<string, unknown> | undefined;
    const provider = new OpenAiCompatibleProvider(TEXT_PRIMARY_REGISTRY.modelId, {
      baseUrl: "https://model.invalid",
      fetchImpl: async (_url, init) => {
        sent = JSON.parse(String(init?.body));
        return Response.json(structured ? {
          id: "fixture", model: "deepseek-flash", object: "response", status: "completed",
          output: [{ type: "message", status: "completed", role: "assistant",
            content: [{ type: "output_text", text: "{}" }] }],
          usage: { input_tokens: 17, output_tokens: 3, total_tokens: 20 },
        } : {
          id: "fixture", model: "deepseek-flash",
          choices: [{ finish_reason: "stop", message: { content: "{}" } }],
          usage: { prompt_tokens: 17, completion_tokens: 3, total_tokens: 20 },
        });
      },
    });
    const result = await provider.chat([
      { role: "system", content: "Return JSON" }, { role: "user", content: "Review scene" },
    ], structured ? {
      scene: "video.preproduction.plan", responsesJsonSchema: { name: "example", schema: { type: "object" } },
    } : { scene: "video.quality.final-review" });
    expect(sent).toMatchObject(structured
      ? { model: "deepseek-flash", max_output_tokens: 393216, reasoning: { effort: "high" } }
      : { model: "deepseek-flash", max_tokens: 393216, reasoning_effort: "max" });
    expect(JSON.stringify(sent)).not.toMatch(/1214|1017|documentedRelease|registryVersion/);
    expect(result).toMatchObject({ modelId: "deepseek-flash", registryVersion: "2026-12-14.1" });
  });
});
