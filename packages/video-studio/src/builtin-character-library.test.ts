import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadCharacterEntry, loadCharacterLibrary, REQUIRED_PORTRAIT_ANGLES, resolveShotCast, resolveShotCharacters, selectPortraitWardrobe } from "./character-archive.js";

/**
 * 随仓内置角色库的门禁（T-2026-0928-0002）：
 *   ① 1 号李大鹏是唯一默认；2 号陈卓、3 号林予安保留独立身份和原路径；
 *   ② 原创虚构 AI 角色档案可装载、8 角度齐备、按名字可解析；
 *   ③ 清单里每个内置模特都要有可解析档案，李大鹏按本人提供的十四张定妆照核验。
 */
const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const CHARACTERS_ROOT = resolve(REPO_ROOT, "bundles/ai-video/library/characters");
const CORE_VIEWS = ["front", "threeQuarter", "closeup", "side", "back"];
const STANDARD_VIEWS = [...CORE_VIEWS, "actionPose", "emotionCloseup", "handDetail"];
const LI_DAPENG_VIEWS = ["front", "threeQuarter", "closeup", "side", "threeQuarterLeft", "sideLeft", "sideRight",
  "smile", "speaking", "laughing", "thinking", "seated", "presenting", "laptop"];

describe("随仓内置角色库", () => {
  const registry = JSON.parse(readFileSync(resolve(CHARACTERS_ROOT, "registry.json"), "utf8")) as {
    defaultModel: string;
    models: Array<{ ordinal: number; id: string; name: string; archive: string }>;
  };

  it("李大鹏为默认1号，陈卓、林予安、李英子分别为2、3、4号", () => {
    expect(registry.defaultModel).toBe("li-dapeng");
    expect(registry.models.slice(0, 4).map((model) => [model.ordinal, model.id]))
      .toEqual([[1, "li-dapeng"], [2, "chen-zhuo"], [3, "lin-yu-an"], [4, "young-rider-01"]]);
    expect(new Set(registry.models.map(model => model.id)).size).toBe(registry.models.length);
    expect(new Set(registry.models.map(model => model.ordinal)).size).toBe(registry.models.length);
  });

  it("在册角色具有可装载档案，按各自约定核对完整角度", () => {
    const root = resolve(REPO_ROOT, "bundles/ai-video");
    const manifest = JSON.parse(readFileSync(resolve(root, "bundle.json"), "utf8")) as {
      workloom: { provides: { library: string[] } }; integrity: { assets: Record<string, string> };
    };
    const indexed = (file: string) => {
      const key = relative(root, file).split(sep).join("/");
      expect(manifest.workloom.provides.library).toContain(key);
      expect(manifest.integrity.assets[key]).toBe(createHash("sha256").update(readFileSync(file)).digest("hex"));
    };
    indexed(resolve(CHARACTERS_ROOT, "registry.json"));
    for (const model of registry.models) {
      const entry = loadCharacterEntry(resolve(REPO_ROOT, model.archive));
      expect(entry, model.id).not.toBeNull();
      expect(entry!.id).toBe(model.id);
      expect((entry as unknown as { ordinal: number }).ordinal).toBe(model.ordinal);
      expect(entry!.verification.status, `${model.id}: ${entry!.verification.issues.join("；")}`).toBe("passed");
      const views = model.id === "li-dapeng" ? LI_DAPENG_VIEWS
        : ["chen-zhuo", "lin-yu-an", "young-rider-01"].includes(model.id) ? STANDARD_VIEWS : entry!.activeSet!.angles;
      expect(views).toEqual(expect.arrayContaining([...REQUIRED_PORTRAIT_ANGLES]));
      expect(Object.keys(entry!.files).sort(), model.id).toEqual([...views].sort());
      indexed(resolve(entry!.dir, "profile.json"));
      for (const file of Object.values(entry!.files)) indexed(file);
    }
  });

  it("李大鹏的来源、版本、服装和十四张不同定妆图逐项对应", () => {
    const entry = loadCharacterEntry(resolve(CHARACTERS_ROOT, "model-04-li-dapeng"), { pinnedVersion: 2, wardrobeId: "w2" })!;
    expect(entry).toMatchObject({
      id: "li-dapeng", name: "李大鹏", kind: "authorized-real", authorization: { status: "real-authorized" },
      activeSet: { active: true, version: 2, source: "real-authorized", provenanceFile: "provenance/v2.json" },
      verification: { status: "passed", scope: "legacy-current-bytes-only" },
    });
    expect(entry.activeSet).toEqual(JSON.parse(readFileSync(resolve(entry.dir, "portrait-sets/v2.json"), "utf8")));
    expect(entry.portraitSets.map(set => set.version)).toEqual([2]);
    expect(entry.activeSet).toMatchObject({ happyWanAngles: LI_DAPENG_VIEWS.slice(0, 10) });
    expect(() => loadCharacterEntry(entry.dir, { wardrobeId: "w1" })).toThrow("PORTRAIT_WARDROBE_INVALID");
    for (const name of ["portraits/v1", "portrait-sets/v1.json", "provenance/v1.json"]) {
      expect(() => readFileSync(resolve(entry.dir, name))).toThrow(/ENOENT/);
    }
    expect(entry.activeSet!.wardrobe).toEqual(selectPortraitWardrobe(entry));
    const source = JSON.parse(readFileSync(resolve(entry.dir, "provenance/v2.json"), "utf8")) as {
      angles: Array<{ angle: string; file: string; sha256: string; bytes: number }>;
    };
    expect(source).toMatchObject({ characterId: entry.id, portraitVersion: 2, source: "owner-supplied" });
    expect(source.angles.map(item => item.angle).sort()).toEqual([...LI_DAPENG_VIEWS].sort());
    expect(new Set(source.angles.map(item => item.sha256)).size).toBe(LI_DAPENG_VIEWS.length);
    for (const { angle, file, sha256, bytes } of source.angles) {
      expect(file).toBe(`portraits/v2/li-dapeng-${angle}.jpg`);
      expect(bytes).toBeGreaterThan(50_000);
      expect(entry.verification.assets[angle]).toMatchObject({ path: resolve(entry.dir, file), sha256, bytes });
    }
    expect(loadCharacterEntry(entry.dir, { pinnedVersion: 1 })?.verification.status).toBe("unverified");
  });

  it("显式点名李大鹏只绑定本人，空镜与未封存版本不会回退到其他人物", () => {
    const library = loadCharacterLibrary(CHARACTERS_ROOT);
    for (const character of ["李大鹏", "li-dapeng", "1号模特", "一号模特", "Genius"]) {
      const cast = resolveShotCharacters({ shotId: "S1", character, portraitVersion: 2, wardrobeId: "w2" }, library);
      expect(cast).toMatchObject({ status: "passed", characters: [{ id: "li-dapeng", activeSet: { version: 2 } }] });
    }
    expect(resolveShotCharacters({ shotId: "S2", scene: "群山空镜" }, library).characters).toEqual([]);
    expect(resolveShotCharacters({ shotId: "S3", character: "李大鹏", portraitVersion: 1 }, library))
      .toMatchObject({ status: "unverified", characters: [] });
  });

  it("3号林予安按姓名可解析，且是原创虚构AI角色", () => {
    const library = loadCharacterLibrary(CHARACTERS_ROOT);
    expect([...library.keys()]).toEqual(expect.arrayContaining(["chen-zhuo", "lin-yu-an"]));
    const profile = JSON.parse(readFileSync(resolve(CHARACTERS_ROOT, "model-02-lin-yu-an/profile.json"), "utf8")) as { kind: string; id: string };
    expect(profile.kind).toBe("generated");
    const cast = resolveShotCast({ shotId: "S1", character: "林予安" }, [...library.values()].map((entry) => ({
      id: entry.id, name: entry.name, aliases: entry.aliases
    })));
    expect(cast.characters.map((character) => character.id)).toEqual(["lin-yu-an"]);
  });

  it("李英子的赛道服仅描述服装，V2 定妆仍绑定 w1", () => {
    const entry = loadCharacterEntry(resolve(CHARACTERS_ROOT, "model-01-young-rider"), { pinnedVersion: 2 })!;
    const raceWardrobe = selectPortraitWardrobe(entry, { wardrobeId: "w2" });
    expect(raceWardrobe.detail).toMatch(/纯色.*赛车服/);
    expect(raceWardrobe.detail).not.toMatch(/820RR|车色|涂装/);
    expect(entry.activeSet?.wardrobe?.id).toBe("w1");
    expect(loadCharacterEntry(entry.dir, { pinnedVersion: 2, wardrobeId: "w2" })?.verification.status).toBe("unverified");
  });

  it("4号李英子是虚构AI人物，按姓名绑定而不冒充真人授权", () => {
    const entry = loadCharacterEntry(resolve(CHARACTERS_ROOT, "model-01-young-rider"))!;
    expect(entry.kind).toBe("generated");
    expect(entry.subjectType).toBe("synthetic-digital-human");
    expect(entry.authorization?.status).toBe("synthetic-no-real-person");
    const wardrobeBound = loadCharacterEntry(entry.dir, { wardrobeId: "w1" })!;
    expect(wardrobeBound.verification.status).toBe("passed");
    expect(Object.keys(wardrobeBound.files)).toHaveLength(8);
    const wrongWardrobe = loadCharacterEntry(entry.dir, { wardrobe: { id: "other", name: "红色短裙" } })!;
    expect(wrongWardrobe.verification.status).toBe("unverified");
    expect(wrongWardrobe.files).toEqual({});
    const cast = resolveShotCast({ shotId: "S1", character: "李英子" }, [entry]);
    expect(cast.characters.map((character) => character.id)).toEqual(["young-rider-01"]);
    expect(entry.activeSet?.version).toBe(2);
    expect(entry.activeSet?.source).toBe("pure-t2i");
    expect(entry.verification.scope).toBe("legacy-current-bytes-only");
    const currentSet = entry.activeSet as unknown as { provenanceFile: string };
    expect(currentSet.provenanceFile).toBe("provenance/v2.json");
    const provenance = JSON.parse(readFileSync(resolve(entry.dir, currentSet.provenanceFile), "utf8"));
    expect(provenance.portraitVersion).toBe(2);
    expect(provenance.generationMode).toBe("eight-independent-pure-text-to-image");
    expect(provenance.commissioning.selectedOutputs).toBe(8);
    expect(provenance.commissioning.totalProviderCalls).toBe(8 + provenance.commissioning.excludedOutputs.length);
    expect(provenance.externalRealPersonReferences).toEqual([]);
    expect(provenance.existingCharacterReferences).toEqual([]);
    expect(provenance.angles).toHaveLength(8);
    for (const asset of provenance.angles) {
      expect(asset.output.sha256).toBe(entry.verification.assets[asset.angle]!.sha256);
      expect(asset.output.bytes).toBe(entry.verification.assets[asset.angle]!.bytes);
      expect(asset.request.referenceImages).toEqual([]);
      expect(asset.request.referenceImageCount).toBe(0);
      expect(asset.request.externalRealPersonReferenceCount).toBe(0);
      expect(asset.request.image).toBeUndefined();
      expect(asset.response.model).toBe(entry.activeSet!.model);
      expect(Number.isInteger(asset.response.created)).toBe(true);
      expect(asset.response.providerTaskId).toBeNull();
      const receiptBytes = readFileSync(resolve(entry.dir, asset.originalReceipt.file));
      expect(createHash("sha256").update(receiptBytes).digest("hex")).toBe(asset.originalReceipt.sha256);
      const dispatchBytes = readFileSync(resolve(entry.dir, asset.dispatchRecord.file));
      expect(createHash("sha256").update(dispatchBytes).digest("hex")).toBe(asset.dispatchRecord.sha256);
      const dispatch = JSON.parse(dispatchBytes.toString("utf8"));
      expect(dispatch.imageInputPresent).toBe(false);
      expect(dispatch.attempt).toBe(1);
      expect(createHash("sha256").update(JSON.stringify(dispatch.request)).digest("hex")).toBe(dispatch.requestSha256);
    }
    expect(entry.portraitSets.map((set) => set.version)).toEqual([2]);
    const removedV1 = loadCharacterEntry(entry.dir, { pinnedVersion: 1 })!;
    expect(removedV1.activeSet).toBeNull();
    expect(removedV1.files).toEqual({});
    expect(removedV1.verification.status).toBe("unverified");
    expect(removedV1.verification.issues).toContain("指定版本 v1 不存在");
    expect(() => readFileSync(resolve(entry.dir, "provenance.json"))).toThrow();
  });
});
