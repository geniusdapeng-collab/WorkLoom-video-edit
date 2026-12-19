import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runWorkshop } from "./asset-workshop.mts";

const hasEngine = existsSync(fileURLToPath(new URL(
  "../../vendor/workloom-asset-core/.venv/bin/python", import.meta.url)));
const rankIt = hasEngine ? it : it.skip;
let temp: string;
const scope = { projectId: "A", purpose: "edit.reference" };

beforeEach(() => {
  temp = mkdtempSync(join(realpathSync(tmpdir()), "edit-rank-"));
  vi.stubEnv("EDIT_ASSET_TENANT_ID", "test").stubEnv("EDIT_ASSET_WORKSPACE_ID", "work")
    .stubEnv("EDIT_ASSET_INBOX", temp).stubEnv("EDIT_ASSET_WORKSHOP_ROOT", join(temp, "workshop"));
  for (const [file, filter] of [["apple.png", "testsrc"], ["cliff.png", "testsrc2"]] as const)
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", filter + "=size=360x320",
      "-threads", "1", "-frames:v", "1", join(temp, file)]);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(temp, { recursive: true, force: true }); });

async function publish(assetId: string, name: string, file: string) {
  const draft = await runWorkshop("draft", {
    ...scope, kind: "product", assetId, name, fields: { skuId: assetId, packId: "A" },
    requiredViews: ["front"], views: [{ view: "front", origin: "photo", file, evidence: "fixture" }],
  }) as { draftId: string };
  return await runWorkshop("publish", { draftId: draft.draftId, reviewer: "test", note: "fixture" });
}

rankIt("ranks local asset metadata by Chinese text and applies exact filters", async () => {
  await publish("apple", "红富士 苹果 丰收", "apple.png");
  await publish("cliff", "山峰 日出 云海", "cliff.png");
  const text = await runWorkshop("rank-search", { ...scope, text: "田园采收" }) as
    { candidates: number; results: Array<{ assetId: string; scores: unknown }> };
  expect(text.candidates).toBe(2);
  expect(text.results[0]?.assetId).toBe("apple");
  const exact = await runWorkshop("rank-search", {
    ...scope, text: "苹果", must: { skuId: "apple", packId: "A", view: "front", origin: "photo", truth: "factual" },
  }) as { results: Array<{ assetId: string; ranks: Record<string, number> }> };
  expect(exact.results.map(row => row.assetId)).toEqual(["apple"]);
  expect(exact.results[0]?.ranks.must).toBe(1);
  await expect(runWorkshop("rank-search", { ...scope })).rejects.toThrow("WORKSHOP_INVALID");
});

rankIt("accepts a reference image from the inbox and returns visual signals", async () => {
  await publish("apple", "红富士 苹果", "apple.png");
  await publish("cliff", "山峰日出", "cliff.png");
  const result = await runWorkshop("rank-search", {
    ...scope, reference: { file: "apple.png", regionNormalized: [0.05, 0.05, 0.9, 0.9] },
  }) as { results: Array<{ assetId: string; signals: Record<string, number> }> };
  expect(result.results.length).toBeGreaterThan(0);
  expect(result.results.some(row => "visual" in row.signals)).toBe(true);
});
