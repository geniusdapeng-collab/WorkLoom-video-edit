import { describe, expect, it } from "vitest";
import { fieldSpec } from "@hyperreality/video-studio";
import { G6_FINAL_PROMPT_OVERFLOW_LIMIT, g6FinalPromptMaxChars } from "./g6-prompt-length.js";

describe("G6 final prompt length allowance", () => {
  it("adds a bounded G6-only allowance on top of the unchanged vendor hard limit", () => {
    expect(fieldSpec().lengths.hardMax).toBeGreaterThan(0);
    expect(G6_FINAL_PROMPT_OVERFLOW_LIMIT).toBe(1000);
    expect(g6FinalPromptMaxChars()).toBe(fieldSpec().lengths.hardMax + G6_FINAL_PROMPT_OVERFLOW_LIMIT);
  });
});
