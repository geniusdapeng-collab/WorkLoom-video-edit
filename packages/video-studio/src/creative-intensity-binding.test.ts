import { describe, expect, it } from "vitest";
import { normalizeCreativeThemeContract } from "./creative-theme-contract.js";

describe("Studio theme creative intensity", () => {
  it.each([0, 0.2, 0.95, 1])("binds the project value %s before creative review", (creativeIntensity) => {
    const input = { tasks: [{ creative_style: 0.6 }, { creative_style: 0.3 }] };
    const normalized = normalizeCreativeThemeContract(input, { creativeIntensity });
    expect(normalized.result.tasks).toMatchObject([{ creative_style: creativeIntensity }, { creative_style: creativeIntensity }]);
    expect(normalized.changes).toContain("explicit-creative-intensity-bound");
    expect(input.tasks[0]?.creative_style).toBe(0.6);
    expect(normalizeCreativeThemeContract(normalized.result, { creativeIntensity }).changes).not.toContain("explicit-creative-intensity-bound");
  });

  it.each([undefined, null, NaN, Infinity, -1, 1.5, {}, ""])("does not copy an absent or invalid value %j into the theme", creativeIntensity => {
    const normalized = normalizeCreativeThemeContract({ tasks: [{ creative_style: 0.6 }] }, { creativeIntensity });
    expect(normalized.result.tasks).toMatchObject([{ creative_style: 0.6 }]);
  });
});
