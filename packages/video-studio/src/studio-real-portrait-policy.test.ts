import { describe, expect, it } from "vitest";
import { realPortraitRouteAllowed } from "./studio.js";

const allowed = {
  isMarketing: true,
  videoModelId: "happywan",
  noPeople: false,
  deferRender: true,
  portraitsEnabled: true,
  archivedCharactersOnly: true,
  rawIntentMatches: true,
};

describe("real-person HappyWan route policy", () => {
  it("allows the same consented archive in marketing as in narrative", () => {
    expect(realPortraitRouteAllowed(allowed)).toBe(true);
    expect(realPortraitRouteAllowed({ ...allowed, isMarketing: false })).toBe(true);
  });

  it.each([
    ["empty", { noPeople: true }],
    ["inline render", { deferRender: false }],
    ["portrait generation disabled", { portraitsEnabled: false }],
    ["not archive-only", { archivedCharactersOnly: false }],
    ["different customer intent", { rawIntentMatches: false }],
    ["other video model", { videoModelId: "doubao-seedance-2-5" }],
  ] as const)("still rejects %s", (_label, change) => {
    expect(realPortraitRouteAllowed({ ...allowed, ...change })).toBe(false);
  });
});
