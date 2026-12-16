import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readPortraitArtifact } from "./character-archive.js";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { createPortraitRuntime, REQUIRED_ANGLES, type ArchivedPortraitCharacters, type PortraitTask } from "./portrait-runtime.js";
import { preparePrdPortraitReferenceSelection, preparePrdPortraitSources, verifyPrdPortraitSources } from "./prd-portrait-source.js";
import { happyWanPortraitAngles, realPortraitProjectClaim, verifyRealPortraitSource } from "./real-portrait-reuse.js";
import { shotIntentHash } from "./shot-intent.js";

const vendor = createRequire(import.meta.url);
const { PortraitResolver } = vendor("../../../vendor/supermickey/hyperreality-system/engines/portrait-resolver.js");
const { PromptFusionAgent } = vendor("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
type Row = Record<string, unknown>;
const actor = { id: "fixture", name: "示例甲" };
const anglesFor = (count: number) => [...REQUIRED_ANGLES, ...Array.from({ length: count - 4 }, (_, i) => "pose" + (70 - i))];

function fixture(count = 10, legacy = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ordered-real-portraits-")));
  roots.push(root);
  const workDir = join(root, "workspaces", "test"), dir = join(root, "catalog");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(join(dir, "portraits", "v2"), { recursive: true });
  const angles = anglesFor(count);
  // Four extra catalog views are intentionally absent from the signed selection.
  const catalog = [...angles, "prop1", "prop2", "prop3", "prop4"];
  const files = Object.fromEntries(catalog.map((angle, i) => {
    // Distinct local JPEG marker fixtures. No customer files, model calls or image service.
    const path = "portraits/v2/" + angle + ".jpg";
    const bytes = Buffer.alloc(2048, i + 1);
    Buffer.from("ffd8ffc0000b080200020001011100ffda0008010100003f00", "hex").copy(bytes);
    bytes.writeUInt16BE(0xffd9, bytes.length - 2);
    writeFileSync(join(dir, path), bytes);
    return [angle, path];
  }));
  const wardrobe = { id: "w2", name: "测试服装" };
  const set = { version: 2, active: true, status: "ready" as const, source: "real-authorized" as const,
    dir: "portraits/v2", angles: catalog, files, wardrobe, wardrobeHash: shotIntentHash(wardrobe),
    ...(!legacy ? { happyWanAngles: [...angles] } : {}) };
  const profile = { ...actor, schemaVersion: "workloom.character-profile/v1", kind: "authorized-real",
    authorization: { status: "real-authorized", evidence: "仅离线软件验证的虚构示例" },
    portraitSets: [set], wardrobe: [wardrobe], activeWardrobeId: "w2", note: "x".repeat(1024) };
  const profilePath = join(dir, "profile.json");
  writeFileSync(profilePath, JSON.stringify(profile));
  const archive: ArchivedPortraitCharacters = {
    manifestPath: join(root, "manifest.json"), manifestSha256: "",
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", tenantId: "tenant", workspaceId: "test",
      taskId: "offline", modelId: "happywan", purpose: "video-reference-only", ownerStatement: "仅虚构测试" },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent: "离线选图验证",
      selectedVersion: 2, expectedPortraits: count, selectedAt: "2026-12-16T00:00:00Z" },
    characters: [{ ...actor, version: 2, wardrobe, authorization: { status: "real-authorized" },
      profile: readPortraitArtifact(profilePath),
      files: Object.fromEntries(angles.map(angle => [angle, readPortraitArtifact(join(dir, files[angle]!))])) }],
  };
  const item = archive.characters[0]!;
  function seal() {
    writeFileSync(profilePath, JSON.stringify(profile));
    item.profile = readPortraitArtifact(profilePath);
    const { manifestPath, manifestSha256: _previous, ...selection } = archive;
    const bytes = JSON.stringify({ schemaVersion: "workloom.portrait-reuse-manifest/v1", ...selection });
    writeFileSync(manifestPath, bytes);
    archive.manifestSha256 = createHash("sha256").update(bytes).digest("hex");
    vi.stubEnv("HR_PORTRAIT_REUSE_MANIFEST", manifestPath);
    vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", archive.manifestSha256);
    vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "offline");
  }
  seal();
  const project = { workDir, projectId: "project" };
  const fetchImpl = vi.fn(async () => { throw new Error("offline fixture"); });
  const open = () => {
    const claim = realPortraitProjectClaim(archive, project);
    writeFileSync(claim.file, JSON.stringify(claim.value), { flag: "wx" });
    return createPortraitRuntime({ ...project, archivedCharacters: archive, archivedCharactersOnly: true,
      model: "", apiKey: "", fetchImpl });
  };
  const source = { profilePath, profileSha256: item.profile.sha256, registrySha256: "1".repeat(64) };
  const characters = [{ ...actor, role: "protagonist", kind: profile.kind, portraitVersion: 2, builtinCharacterSource: source }];
  const metadata = { customerOriginalIntent: archive.approvedSelection.rawIntent, characters,
    brief: { videoModelId: "happywan", aspectRatio: "16:9", productionRequirements: { resolution: "480p", frameRate: 24 },
      constraints: { portraitReuseSha256: archive.manifestSha256 } },
    builtinCharacterSelection: { schemaVersion: "workloom.video-character-selection/v1", mode: "builtin",
      registrySha256: source.registrySha256, characters: [{ ...actor, ...source, source: "builtin" }] } };
  return { angles, item, archive, metadata, set, open, seal, fetchImpl };
}

async function copies(count: number, legacy = false) {
  const f = fixture(count, legacy);
  const runtime = f.open();
  const plan = runtime.preparePlan!({ characterTasks: [{ characterId: actor.name, characterName: actor.name }] });
  const tasks = plan.characterTasks[0]!.portraits as PortraitTask[];
  expect(plan.characterTasks[0]!.angleCount).toBe(count);
  expect(tasks.map(task => task.angle)).toEqual(f.angles);
  await Promise.all([...tasks].reverse().map(task => runtime.apiRender(task)));
  const index = runtime.snapshot(), entry = index.characters.fixture!;
  expect(Object.keys(entry.files)).toEqual(f.angles);
  expect(Object.keys(entry.artifacts!)).toEqual(f.angles);
  expect(Object.keys(entry.reuseReceipts!)).toEqual(f.angles);
  for (const angle of f.angles) {
    expect(readFileSync(entry.files[angle]!)).toEqual(readFileSync(f.item.files[angle]!.path));
    expect(entry.reuseReceipts![angle]).toMatchObject({ angle, version: 2, generationCount: 0, source: f.item.files[angle] });
  }
  await expect(runtime.apiRender({ characterId: actor.id, angle: "prop1" })).rejects.toThrow("ANGLE_MISSING");
  expect(f.fetchImpl).not.toHaveBeenCalled();
  const bind = (limit: number) => {
    const scenes = [
      { id: "opening", duration: 4, purpose: "空镜", actions: [{ actorId: "$scene", description: "一滴水落下" }] },
      { id: "ending", duration: 4, purpose: "出镜", actions: [{ actorId: actor.id, description: "示例甲拿起杯子" }] },
    ];
    const timing = new NarrativePortraitTiming(() => ({ cast: { characters: f.metadata.characters }, scenes }), f.archive);
    timing.link(scenes.map((scene, i) => ({ scene_id: "S" + i, source_scene_id: scene.id })), ["S0", "S1"]);
    const prompts: Row[] = scenes.map((_, i) => {
      const character = i ? "示例甲拿起杯子" : "无人物出场，水滴落下";
      return { shotId: "S" + i, duration: 4, character, fields: { character }, prompt: character };
    });
    const shots = structuredClone(prompts);
    const portraits = f.angles.slice(0, limit).map(angle => ({
      angle, angleName: angle, status: "completed", outputFile: entry.files[angle],
    }));
    new PortraitResolver({ charactersDir: "/fixture/no-files" }).resolve(prompts, [actor], {
      characters: [{ characterId: actor.id, characterName: actor.name, portraits }],
    });
    return { prompts, shots, timing };
  };
  return { ...f, index, entry, bind };
}

describe("ordered HappyWan portrait approval", () => {
  it.each([4, 10, 50])("verifies and transfers %i selected JPEGs, excluding unselected catalog views", async count => {
    const f = await copies(count, count === 4);
    const sources = preparePrdPortraitSources(f.archive, f.metadata);
    verifyPrdPortraitSources(sources);
    expect(Object.keys(sources[0]!.originals)).toEqual(f.angles);
    const selection = { characterId: actor.id, portraitVersion: 2, angles: f.angles };
    expect(preparePrdPortraitReferenceSelection(selection, sources)).toEqual(selection);
    for (const angles of [f.angles.slice(0, -1), [...f.angles].reverse()]) {
      expect(() => preparePrdPortraitReferenceSelection({ ...selection, angles }, sources)).toThrow("完整选图顺序");
    }
    for (const limit of new Set([4, count])) {
      const { timing, prompts, shots } = f.bind(limit);
      const agent = Object.create(new PromptFusionAgent());
      timing.bindFusion(agent, f.metadata);
      const prompt = agent._buildBatchPrompt([shots[1]], "16:9", [], {});
      expect(prompt).toContain(f.angles.map((_, i) => "图" + (i + 1)).join("、"));
      const placements = timing.bind(prompts, f.index);
      timing.handoff(shots, prompts);
      const references = f.angles.map(angle => "portrait-set://fixture/v2/" + angle);
      expect(placements[0]!.references).toEqual([]);
      expect(placements[1]!.references).toEqual(references);
      expect(shots[0]).toMatchObject({ portraits: "NONE", _workloomNarrativePortrait: { angles: [] } });
      expect(shots[0]!.portraitBindings).toBeUndefined();
      expect(shots[1]).toMatchObject({ portraits: references, fields: { portraits: references },
        _workloomNarrativePortrait: { angles: f.angles }, portraitBindings: [{ mode: "studio",
          portraits: f.angles.map(angle => ({ angle, outputFile: f.entry.files[angle] })) }] });
      expect(shots[1]!.portraitBindings).not.toBe(prompts[1]!.portraitBindings);
    }
    sources[0]!.originals = Object.fromEntries(Object.entries(sources[0]!.originals).reverse());
    expect(() => verifyPrdPortraitSources(sources)).toThrow("审核前不一致");
  });

  it.each(["short", "overflow", "duplicate", "order", "missing", "unknown", "path", "prototype", "nonArray"])(
    "rejects an invalid profile selection (%s)", kind => {
      const { set } = fixture();
      const angles = set.happyWanAngles!;
      if (kind === "short") angles.length = 3;
      if (kind === "overflow") set.happyWanAngles = anglesFor(51);
      if (kind === "duplicate") angles[9] = angles[8]!;
      if (kind === "order") [angles[0], angles[1]] = [angles[1]!, angles[0]!];
      if (kind === "missing") delete set.files[angles[9]!];
      if (kind === "unknown") angles[9] = "absent";
      if (kind === "path" || kind === "prototype") {
        const key = kind === "path" ? "../pose" : kind;
        angles[9] = key;
        set.angles.push(key);
        set.files[key] = "portraits/v2/x.jpg";
      }
      if (kind === "nonArray") Reflect.set(set, "happyWanAngles", "front");
      expect(() => happyWanPortraitAngles(set)).toThrow("REAL_PORTRAIT_UNVERIFIED");
    });

  it.each(["count", "version", "unsigned", "manifestOrder", "liveOrder", "profileOrder", "source", "duplicate",
    "byteChange", "notJpeg", "symlink", "notSelected", "missingPath", "inactive"])("rejects invalid source %s", change => {
    const f = fixture();
    const last = f.angles.at(-1)!, file = f.item.files[last]!.path;
    if (change === "count") f.archive.approvedSelection.expectedPortraits = 4;
    if (change === "version") f.item.version = 1;
    if (change === "unsigned") delete f.set.happyWanAngles;
    if (change === "manifestOrder") f.item.files = Object.fromEntries(Object.entries(f.item.files).reverse());
    if (change === "profileOrder") [f.set.happyWanAngles![8], f.set.happyWanAngles![9]] = [last, f.angles[8]!];
    if (change === "source") f.item.files[last] = f.item.files.front!;
    if (change === "duplicate") {
      writeFileSync(file, readFileSync(f.item.files.front!.path));
      f.item.files[last] = readPortraitArtifact(file);
    }
    if (change === "byteChange" || change === "notJpeg") writeFileSync(file, Buffer.alloc(2048));
    if (change === "notJpeg") f.item.files[last] = readPortraitArtifact(file);
    if (change === "symlink") { unlinkSync(file); symlinkSync(f.item.files.front!.path, file); }
    if (change === "notSelected") f.item.files.prop1 = f.item.files[last]!;
    if (change === "missingPath") delete f.set.files[last];
    if (change === "inactive") f.set.active = false;
    f.seal();
    if (change === "liveOrder" || change === "manifestOrder") f.item.files = Object.fromEntries(Object.entries(f.item.files).reverse());
    expect(() => verifyRealPortraitSource(f.archive)).toThrow();
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a partial, reordered or changed native binding and a missing or changed supplemental G5 receipt", async () => {
    const f = await copies(10);
    for (const change of ["partial", "reordered", "file", "manifest", "output", "missing", "approval", "hash"]) {
      const { timing, prompts } = f.bind(change === "partial" ? 8 : 10);
      const binding = (prompts[1]!.portraitBindings as { portraits: Row[] }[])[0]!;
      const altered = structuredClone(f.index);
      const last = f.angles.at(-1)!;
      const receipts = altered.characters.fixture!.reuseReceipts!;
      if (change === "reordered") binding.portraits.reverse();
      if (change === "file") binding.portraits.at(-1)!.outputFile = f.entry.files.front;
      if (change === "manifest") receipts[last]!.manifest.sha256 = "a".repeat(64);
      if (change === "output") receipts[last]!.output.path = f.entry.files.front!;
      if (change === "missing") delete receipts[last];
      if (change === "approval") receipts[last]!.selectionReceipt.expectedPortraits = 4;
      if (change === "hash") receipts[last]!.output.sha256 = "b".repeat(64);
      expect(() => timing.bind(prompts, altered)).toThrow("NARRATIVE_PORTRAIT_UNVERIFIED");
      expect(prompts[0]!._workloomNarrativePortrait).toBeUndefined();
    }
  });
});
