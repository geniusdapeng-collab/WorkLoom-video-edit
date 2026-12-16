import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { vi } from "vitest";
import { createPortraitRuntime, loadCharacterEntry, readPortraitArtifact } from "@hyperreality/video-studio";
import { applyBuiltinCharacters, resolveBuiltinCharacters } from "./builtin-character-selection.js";
import { acceptPortraitArchiveReuse, bindRealPortraitProject, loadPortraitReuseManifest, portraitReuseEvidence,
  readCurrentPortraitArchiveCopies } from "./portrait-reuse-acceptance.js";

/** Real catalog files and private test-only receipts. No credentials or network. */
export async function realPortraitReuseFixture(workDir: string, projectId: string, scope: { tenantId: string; workspaceId: string }) {
  mkdirSync(workDir, { recursive: true });
  const root = realpathSync(workDir);
  const dir = mkdtempSync(path.join(root, ".test-portrait-"));
  const rawIntent = "李大鹏出镜，测试 HappyWan 十图参考绑定";
  const selected = resolveBuiltinCharacters(rawIntent, { character: "li-dapeng" });
  const profile = readPortraitArtifact(selected.decision.characters[0]!.profilePath!);
  const actor = loadCharacterEntry(path.dirname(profile.path), { pinnedVersion: 2 })!;
  const selectedAngles = ["front", "threeQuarter", "closeup", "side", "threeQuarterLeft", "sideLeft", "sideRight", "smile", "speaking", "laughing"];
  const files = Object.fromEntries(selectedAngles.map(angle => [angle, actor.verification.assets[angle]!]));
  const manifest = {
    schemaVersion: "workloom.portrait-reuse-manifest/v1",
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", tenantId: scope.tenantId, workspaceId: scope.workspaceId,
      taskId: "unit-test", modelId: "happywan", purpose: "video-reference-only", ownerStatement: "仅用于离线软件测试的授权夹具，禁止实际调用供应商" },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent, selectedVersion: 2,
      expectedPortraits: 10, selectedAt: "2026-12-16T12:00:00Z" },
    characters: [{ id: actor.id, name: actor.name, version: 2, authorization: { status: "real-authorized" },
      profile, files, wardrobe: actor.activeSet!.wardrobe }],
  };
  const manifestPath = path.join(dir, "manifest.json");
  const seal = () => {
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const sha256 = createHash("sha256").update(readFileSync(manifestPath)).digest("hex");
    vi.stubEnv("HR_PORTRAIT_REUSE_MANIFEST", manifestPath);
    vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", sha256);
    vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "unit-test");
    return sha256;
  };
  const sha256 = seal();
  const archive = loadPortraitReuseManifest(manifestPath, sha256);
  const brief = { character: actor.id, videoModelId: "happywan", constraints: { portraitReuseSha256: sha256 } };
  const metadata = applyBuiltinCharacters({ brief, customerOriginalIntent: rawIntent }, selected);
  const project = { tenantId: scope.tenantId, workspaceId: scope.workspaceId, workDir: root, projectId };
  bindRealPortraitProject(archive, project);
  const fetchImpl = vi.fn(async () => { throw new Error("真人复用绝不调用外部图像接口"); });
  const options = { workDir: root, projectId, archivedCharacters: archive, archivedCharactersOnly: true, apiKey: "", model: "", fetchImpl };
  const runtime = createPortraitRuntime(options);
  const plan = runtime.preparePlan!({ characterTasks: [{ characterId: actor.name, characterName: actor.name }] });
  const tasks = plan.characterTasks[0]!.portraits as Record<string, unknown>[];
  await Promise.all(tasks.map(task => runtime.apiRender(task)));
  const stage = { status: "completed", characters: 1, products: 0, completedPortraits: 10, pendingPortraits: 0, reusedPortraits: 10, generatedPortraits: 0 };
  const input = { workDir: root, projectId, stage, manifest: { path: manifestPath, sha256 } };
  const proof = acceptPortraitArchiveReuse(input);
  const evidence = portraitReuseEvidence(proof);
  const copies = readCurrentPortraitArchiveCopies(input);
  return { proof, evidence, copies, archive, manifest, manifestPath, metadata, brief, stage, rawIntent, runtime, input, options, seal, project, tasks };
}
