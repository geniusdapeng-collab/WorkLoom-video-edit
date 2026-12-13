import { describe, expect, it } from "vitest";
import { normalizePrdProductionProfile } from "./prd-authority.js";

describe("HappyWan preview delivery profile", () => {
  const profile = { resolution: "480p", frameRate: 24, subtitleMode: "none", nativeAudio: true,
    openWithCover: false, titleCard: false, durationToleranceFrames: 1 };
  const brief = { videoModelId: "happywan", duration: 30, aspectRatio: "16:9", productionRequirements: profile };
  it("preserves the native rate and native resolution on the explicit standard route", () => {
    expect(normalizePrdProductionProfile({ brief })).toEqual({ targetDuration: 30, aspectRatio: "16:9", ...profile });
  });
  it.each([{aspectRatio: undefined}, {videoModelId: undefined}, {videoModelId: "other"}, {modelId: "secondary"},
    {productionRequirements: undefined}, { productionRequirements: {...profile, resolution: "1080p"} },
    { productionRequirements: {...profile, frameRate: 30} }])("rejects ambiguous or inconsistent selection %j", patch => {
    expect(() => normalizePrdProductionProfile({ brief: { ...brief, ...patch } })).toThrow("PRD_PROFILE_INVALID");
  });
});
