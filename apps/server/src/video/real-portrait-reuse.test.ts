import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPortraitRuntime, preparePrdPortraitSources, verifyPrdPortraitSources,
  type PromptCompileOptions } from "@hyperreality/video-studio";
import { bindRealPortraitProject, loadPortraitReuseManifest, verifyPortraitArchiveReuseAcceptance, verifyRealPortraitPromptShots } from "./portrait-reuse-acceptance.js";
import { resolvePromptAssets } from "./prompt-quality-gate.js";
import { realPortraitReuseFixture } from "./real-portrait-reuse.test-support.js";

const scope = { tenantId: "tenant-portrait", workspaceId: "workspace-portrait" };
let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), "real-portrait-"))); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
function fixture() {
  return realPortraitReuseFixture(path.join(root, "workspaces", scope.workspaceId), "P1", scope);
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function shot({ copies, project }: Fixture, visible: boolean) {
  const angles = visible ? [...copies.character.angles] : [];
  const portraits = visible ? angles.map(angle => `portrait-set://li-dapeng/v2/${angle}`) : "NONE";
  const source = {
    _workloomNarrativePortrait: { visible, characterId: "li-dapeng", portraitVersion: 2, sceneId: "opening", angles },
    portraits, fields: { portraits, character: visible ? "李大鹏" : "无人物" },
    ...(visible ? { portraitBindings: [{ mode: "studio", character: "李大鹏", source: "portrait-set://李大鹏",
      portraits: angles.map((angle, index) => ({ angle, outputFile: copies.outputs[index]!.path })) }] } : {}),
  };
  const assets = resolvePromptAssets({ source, archiveCopies: copies, workDir: project.workDir,
    charactersDir: path.join(project.workDir, "characters", project.projectId) });
  const compile: PromptCompileOptions = {
    assets, delivery: { format: "mp4", aspectRatio: "16:9", resolution: "480p", fps: 24, generateAudio: true },
    model: { provider: "happywan", providerModel: "happywan", modelId: "happywan", version: "v1", modes: ["t2v", "r2v"],
      durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"], resolutions: ["480p"], maxReferenceImages: 50, maxPromptChars: 25000 },
  };
  return { source, compile };
}

describe("本人的 HappyWan 十图参考只对指定项目生效", () => {
  it("无出图密钥，并发复制十张真人图，G4、G5、G6、G7 的原图顺序和哈希一致", async () => {
    const f = await fixture();
    const sources = preparePrdPortraitSources(f.archive, f.metadata);
    expect(sources[0]?.ownerAuthorization).toMatchObject({ basis: "task-bound-real-person-consent", decisionOwnerRole: "depicted-person" });
    verifyPrdPortraitSources(sources);
    verifyPortraitArchiveReuseAcceptance({ ...f.input, proof: f.proof, evidence: f.evidence });
    expect(f.proof.stage).toMatchObject({ reusedPortraits: 10, generatedPortraits: 0 });
    expect(f.runtime.snapshot().characters["li-dapeng"]?.name).toBe("李大鹏");
    expect(f.runtime.snapshot().characters["li-dapeng"]?.receipts).toBeUndefined();
    const appearance = shot(f, true), landscape = shot(f, false);
    verifyRealPortraitPromptShots(f.copies, [appearance, landscape], f.project.workDir);
    expect(appearance.compile.assets).toHaveLength(10);
    expect(f.proof.selectedCharacter?.angles).toEqual(f.copies.character.angles);
    expect(landscape.compile.assets).toEqual([]);
    expect(appearance.compile.assets?.map(a => a.sha256)).toEqual(f.proof.sources.map(s => s.sha256));
    for (const [index, file] of f.proof.outputs.entries()) {
      expect(file.path).toMatch(/\.jpg$/);
      expect(readFileSync(file.path).equals(readFileSync(f.proof.sources[index]!.path))).toBe(true);
    }
    bindRealPortraitProject(f.archive, f.project);
    expect(await createPortraitRuntime(f.options).apiRender(f.tasks[0]!)).toBe(f.proof.outputs[0]!.path);
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });

  it("拒绝换任务、租户、工作区、项目、模型或启用图像生成，不能隐式取消严格复用模式", async () => {
    const f = await fixture();
    for (const change of [{ tenantId: "T2" }, { workspaceId: "W2" }, { projectId: "P2" }]) {
      expect(() => bindRealPortraitProject(f.archive, { ...f.project, ...change })).toThrow();
    }
    for (const change of [{ projectId: "P2" }, { archivedCharactersOnly: false }, { model: "another-model" }, { characterAnchorImages: ["external"] }]) {
      expect(() => createPortraitRuntime({ ...f.options, ...change })).toThrow();
    }
    f.options.archivedCharactersOnly = false;
    await expect(f.runtime.apiRender({ productId: "product", view: "front" })).rejects.toThrow("ARCHIVE_ONLY");
    await expect(f.runtime.apiRender({ characterId: "fake", characterName: "李大鹏", angle: "front" })).rejects.toThrow("IDENTITY_MISMATCH");
    await expect(f.runtime.apiRender({ characterId: "li-dapeng", angle: "back" })).rejects.toThrow("ANGLE_MISSING");
    await expect(f.runtime.processImage({}, [f.proof.sources[0]!.path])).rejects.toThrow("ARCHIVE_ONLY");
    expect(() => f.runtime.preparePlan!({ characterTasks: [], productTasks: [{}] })).toThrow("ARCHIVE_ONLY");
    vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "other-task");
    await expect(f.runtime.apiRender(f.tasks[0]!)).rejects.toThrow("服务端未绑定");
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["approval", "scope", "model", "duplicate", "swap", "pin", "extra", "synthetic", "wardrobe"])("拒绝 %s 失配", async kind => {
    const f = await fixture();
    const item = f.manifest.characters[0]!;
    if (kind === "approval") f.manifest.realPersonConsent.ownerStatement = " ";
    if (kind === "scope") f.manifest.realPersonConsent.purpose = "other";
    if (kind === "model") f.manifest.realPersonConsent.modelId = "seedance";
    if (kind === "duplicate") item.files.side = item.files.front!;
    if (kind === "swap") [item.files.front, item.files.closeup] = [item.files.closeup!, item.files.front!];
    if (kind === "extra") item.files.back = item.files.front!;
    if (kind === "synthetic") item.authorization.status = "synthetic-no-real-person";
    if (kind === "wardrobe") item.wardrobe = { id: "other" };
    f.seal();
    if (kind === "pin") vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", "");
    expect(() => loadPortraitReuseManifest(f.manifestPath)).toThrow();
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["first-four", "omit-last", "reorder", "swap-last", "duplicate-last"])("重新签摘要也不能改变档案选图 %s", async kind => {
    const f = await fixture();
    const item = f.manifest.characters[0]!;
    const entries = Object.entries(item.files);
    if (kind === "first-four") item.files = Object.fromEntries(entries.slice(0, 4));
    if (kind === "omit-last") delete item.files.laughing;
    if (kind === "reorder") item.files = Object.fromEntries([...entries.slice(0, 4), ...entries.slice(4).reverse()]);
    if (kind === "swap-last") [item.files.laughing, item.files.smile] = [item.files.smile!, item.files.laughing!];
    if (kind === "duplicate-last") item.files.laughing = item.files.closeup!;
    f.manifest.approvedSelection.expectedPortraits = Object.keys(item.files).length;
    f.seal();
    expect(() => loadPortraitReuseManifest(f.manifestPath)).toThrow();
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });

  it("项目授权、角度、顺序、路径、哈希、张数、无人物镜错误均阻断", async () => {
    const f = await fixture();
    const actor = shot(f, true), empty = shot(f, false);
    const check = (candidate: typeof actor) => verifyRealPortraitPromptShots(f.copies, [candidate], f.project.workDir);
    expect(() => check(empty)).toThrow("未发现实际出镜");
    for (const change of ["missing", "swapped", "path", "hash", "angles", "visible", "model"]) {
      const candidate = structuredClone(actor);
      const assets = candidate.compile.assets!;
      if (change === "missing") assets.pop();
      if (change === "swapped") assets.reverse();
      if (change === "path") assets[0]!.sourceRef = "another/path.jpg";
      if (change === "hash") assets[0]!.sha256 = "9".repeat(64);
      if (change === "angles") candidate.source._workloomNarrativePortrait.angles.reverse();
      if (change === "visible") candidate.source._workloomNarrativePortrait.visible = false;
      if (change === "model") candidate.compile.model.provider = "another";
      expect(() => check(candidate)).toThrow("PORTRAIT_REUSE_UNVERIFIED");
    }
    empty.compile.assets = actor.compile.assets;
    expect(() => verifyRealPortraitPromptShots(f.copies, [actor, empty], f.project.workDir)).toThrow();
    const sources = preparePrdPortraitSources(f.archive, f.metadata);
    writeFileSync(f.proof.projectBinding!.path, "{}");
    expect(() => verifyPrdPortraitSources(sources)).toThrow();
    expect(() => verifyPortraitArchiveReuseAcceptance({ ...f.input, proof: f.proof, evidence: f.evidence })).toThrow();
  });
});
