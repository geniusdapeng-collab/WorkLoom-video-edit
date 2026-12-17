import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { compileFunction } from "node:vm";
import { describe, expect, it } from "vitest";

// Execute the native methods without constructing a production system, loading
// its process hooks or starting any services.
const load = createRequire(import.meta.url);
const entry = load.resolve("../../../vendor/supermickey/hyperreality-system/index.js");
const fromEntry = createRequire(entry);
const { ScriptBlueprint } = fromEntry("./engines/script-engine/core/script-blueprint.js");
const methods = { exports: {} as { HyperrealitySystem: { prototype: {
  _generatePreproductionReport: (...args: unknown[]) => string;
  _generateFinalReport: (...args: unknown[]) => string;
} } } };
const source = readFileSync(entry, "utf8");
const restore = compileFunction(source + "\nreturn scriptWithNativeBlueprint;", ["module", "require", "process"], { filename: entry })(
  methods,
  (specifier: string) => {
    if (specifier === "./engines/script-engine") return { ScriptBlueprint };
    if (specifier === "./config/error-codes") return fromEntry(specifier);
    return {};
  },
  { env: {} },
);
const reports = methods.exports.HyperrealitySystem.prototype;

function fixture(hasCast: boolean) {
  const characters = hasCast ? [{ character_id: "A", name: "合成演员" }] : [];
  const script = {
    blueprint: new ScriptBlueprint({ blueprint_id: "original", intent_ref: "brief",
      meta: { title: "晨雾 · The “Blue” Hour", narrative_mode: "narration", target_duration: 30 },
      character_system: { characters } }),
    validation: { passed: hasCast, overall_score: 82 },
    report: { scenes_count: 1, characters_count: characters.length, dialogues_count: 1 },
    adapted: { scenes: [{ scene_id: "S1" }] },
  };
  const production = {
    shots: [{ shotId: "S1", duration: 5, sceneType: "opening", scene: "晨雾" }],
    prompts: [{ shotId: "S1", prompt: "【动作】晨雾散去" }],
  };
  const confirmations = { prompts: { approved: true }, preproduction: { approved: true } };
  const final = (input: unknown) => reports._generateFinalReport(input, production, { skipped: true },
    { skipped: true }, 100, confirmations);
  return { script, production, confirmations, final };
}

describe("native reports for restored marketing scripts", () => {
  it("recreates the native class only for the local view and retains the approved production input by identity", () => {
    const { script } = fixture(true);
    const bytes = JSON.stringify(script);
    const archived = Object.freeze(JSON.parse(bytes));
    const restored = restore(archived);
    expect(restored).not.toBe(archived);
    expect(restored.blueprint).toBeInstanceOf(ScriptBlueprint);
    expect(restored.blueprint.getCharacter("A")?.name).toBe("合成演员");
    expect(restored.adapted).toBe(archived.adapted);
    expect(restored.validation).toBe(archived.validation);
    expect(JSON.stringify(restored)).toBe(bytes);
    expect(restore(restored)).toBe(restored);
    expect(restore(script)).toBe(script);
  });

  it.each([false, true])("preserves the native metadata, prompts and validation with cast=%s", hasCast => {
    const { script, production, confirmations, final } = fixture(hasCast);
    // The archive writer calls JSON.stringify on the complete result. The
    // blueprint's own toJSON returns a string, even after the outer parse.
    const bytes = JSON.stringify(script);
    const archived = Object.freeze(JSON.parse(bytes));
    expect(typeof archived.blueprint).toBe("string");
    const before = structuredClone({ production, confirmations });
    const report = final(archived);
    expect(report.split("*生成时间:")[0]).toBe(final(script).split("*生成时间:")[0]);
    expect(report).toContain("| 标题 | 晨雾 · The “Blue” Hour |");
    expect(report).toContain("| 叙事模式 | narration |");
    expect(report).toContain("| 目标时长 | 30s |");
    expect(report).toContain(hasCast ? "**状态**: 通过 ✓" : "**状态**: 未通过 ✗");
    expect(report).toContain(production.prompts[0]!.prompt);
    expect(JSON.stringify(archived)).toBe(bytes);
    expect({ production, confirmations }).toEqual(before);
  });

  it("retains the original cast count in preproduction review", () => {
    const { script, production, confirmations } = fixture(true);
    const archived = JSON.parse(JSON.stringify(script));
    const report = reports._generatePreproductionReport(production, archived, {}, confirmations);
    expect(report).toBe(reports._generatePreproductionReport(production, script, {}, confirmations));
    expect(report).toContain("**角色数**: 1");
  });

  it.each(["{invalid", "null", "{}", "[]", '{"meta":{"title":"non-native"}}'])(
    "rejects malformed or lossy serialized blueprints without exposing input (%#)", blueprint => {
      const { script, final } = fixture(false);
      expect(() => final({ ...script, blueprint })).toThrow(/^SCRIPT_BLUEPRINT_ARCHIVE_INVALID$/);
    },
  );
});
