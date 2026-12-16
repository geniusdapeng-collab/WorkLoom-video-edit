import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { appendBuiltinCharacterGuidance, applyBuiltinCharacters, resolveBuiltinCharacters } from "./builtin-character-selection.js";

const bundleRoot = fileURLToPath(new URL("../../../../bundles", import.meta.url));
const profileBytes = readFileSync(new URL("../../../../bundles/ai-video/library/characters/model-04-li-dapeng/profile.json", import.meta.url));
const profile = JSON.parse(profileBytes.toString("utf8"));
const intent = "《我的家乡沂蒙山》";

describe("李大鹏人设随真实内置档案传入 Studio", () => {
  it.each(["li-dapeng", "李大鹏", "4号模特", "四号模特"])("按 %s 显式选择时保持原题、人物、造型和表达边界", character => {
    const selection = resolveBuiltinCharacters(intent, { brief: { character } }, { bundleRoot });
    expect(selection.builtinIds).toEqual(["li-dapeng"]);
    expect(selection.decision.characters[0]?.profileSha256).toBe(createHash("sha256").update(profileBytes).digest("hex"));
    const actor = selection.characters[0]!;
    expect(actor).toMatchObject({
      id: "li-dapeng", role: "protagonist", wardrobeId: "w1", kind: "authorized-real",
      identity: { origin: "沂蒙山", occupation: "用 AI 搞经营的产品经理" },
      biography: expect.arrayContaining([expect.stringContaining("2017")]),
      persona: { name: "李大鹏人设", sceneBehavior: { personal: expect.stringContaining("生活场景") } },
      speakingStyle: profile.persona.speakingStyle, behavioralRules: profile.persona.behavioralRules,
    });
    expect(actor.behavioralRules).toEqual(expect.arrayContaining([...profile.persona.continuityRules, expect.stringContaining("不虚构")]));
    expect(JSON.parse(String(actor.description)).persona).toEqual(profile.persona);
    expect(applyBuiltinCharacters({ customerOriginalIntent: intent }, selection))
      .toMatchObject({ customerOriginalIntent: intent, characters: [actor] });
    const text = appendBuiltinCharacterGuidance(intent, selection);
    expect(text.split("\n", 1)).toEqual([intent]);
    expect(text).toContain(JSON.stringify(profile.persona));
  });

  it("不向默认人物、无人场景传播真人档案，也不接受冲突选角", () => {
    for (const brief of [{}, { character: "none" }]) {
      const result = resolveBuiltinCharacters(intent, { brief }, { bundleRoot });
      expect(appendBuiltinCharacterGuidance(intent, result)).not.toContain("李大鹏人设");
      expect(result.builtinIds).toEqual("character" in brief ? [] : ["young-rider-01"]);
    }
    expect(() => resolveBuiltinCharacters("全片无人", { brief: { character: "li-dapeng" } }, { bundleRoot })).toThrow(/冲突/);
  });
});
