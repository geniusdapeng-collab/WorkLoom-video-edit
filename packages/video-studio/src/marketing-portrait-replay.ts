import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import type { ArchivedPortraitCharacters, PortraitIndex, PortraitInputReceipt } from "./portrait-runtime.js";
import type { PrdAuthority } from "./prd-authority.js";
import { verifyPrdPortraitSources } from "./prd-portrait-source.js";
import { verifyRealPortraitProject } from "./real-portrait-reuse.js";
import { requirementCast, requirementHash, requirementRecord, type RequirementRecord } from "./requirement-contract.js";

/** Count current, project-bound archive copies, never a self-reported reuse total. */
export function verifiedReusedPortraitCount(index: PortraitIndex, projectId: string): number {
  const seen = new Set<string>();
  const verifyFile = (receipt: PortraitInputReceipt): void => {
    if (!receipt || typeof receipt.path !== "string" || typeof receipt.realPath !== "string"
      || !/^[a-f0-9]{64}$/i.test(receipt.sha256) || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0) {
      throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 文件回执不完整");
    }
    const realPath = realpathSync(receipt.path);
    const stat = statSync(realPath);
    const bytes = readFileSync(realPath);
    if (!stat.isFile() || realPath !== receipt.realPath || stat.size !== receipt.bytes || bytes.length !== receipt.bytes
      || createHash("sha256").update(bytes).digest("hex") !== receipt.sha256 || realpathSync(receipt.path) !== realPath) {
      throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 当前文件与复用回执不一致");
    }
  };
  for (const entry of Object.values(index.characters)) {
    for (const [angle, receipt] of Object.entries(entry.reuseReceipts ?? {})) {
      const identity = JSON.stringify([entry.id, angle]);
      if (seen.has(identity) || index.projectId !== projectId || receipt.projectId !== projectId
        || receipt.schemaVersion !== "workloom.portrait-reuse/v1" || receipt.kind !== "character"
        || receipt.id !== entry.id || receipt.angle !== angle || receipt.generationCount !== 0
        || !Number.isSafeInteger(receipt.version) || receipt.version <= 0
        || entry.pinnedVersion !== receipt.version || entry.portraitVersion !== receipt.version
        || entry.files[angle] !== receipt.output?.path || !entry.artifacts?.[angle]
        || entry.artifacts[angle]?.path !== receipt.output?.path
        || entry.artifacts[angle]?.realPath !== receipt.output?.realPath
        || entry.artifacts[angle]?.sha256 !== receipt.output?.sha256
        || entry.artifacts[angle]?.bytes !== receipt.output?.bytes) {
        throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 角色、版本、角度或项目绑定不匹配");
      }
      verifyFile(receipt.output);
      verifyFile(receipt.source);
      verifyFile(receipt.profile);
      if (receipt.source.sha256 !== receipt.output.sha256 || receipt.source.bytes !== receipt.output.bytes
        || !receipt.manifest || typeof receipt.manifest.path !== "string"
        || createHash("sha256").update(readFileSync(receipt.manifest.path)).digest("hex") !== receipt.manifest.sha256) {
        throw new Error("PORTRAIT_REUSE_COUNT_INVALID: 归档来源或清单字节不匹配");
      }
      seen.add(identity);
    }
  }
  return seen.size;
}

/** Bind the actual native plan before restoring a draft which already has
 * markers. Verify that draft against the newly frozen identities in full. */
export function bindCurrentPortraits(timing: NarrativePortraitTiming, prompts: RequirementRecord[], index: PortraitIndex,
  restore?: (prompts: RequirementRecord[]) => void) {
  const placed = timing.bind(prompts, index);
  if (restore) {
    restore(prompts);
    timing.verify(prompts);
  }
  return placed;
}

export interface PortraitReplayContext {
  archive: ArchivedPortraitCharacters;
  workDir: string;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("MARKETING_G3_RESUME_INVALID: 原 G4 分场、本人授权、项目复制件或逐镜人物绑定不一致");
}

function appendix(markdown: string, heading: string) {
  const sections = markdown.split("\n## " + heading + "\n\n");
  check(sections.length === 2);
  const blocks = sections[1]!.split("\n## ", 1)[0]!.split("```json\n");
  check(blocks.length === 2);
  const body = blocks[1]!.split("\n```");
  check(body.length === 2);
  return requirementRecord(JSON.parse(body[0]!), heading);
}

/** G7 can be refused repeatedly. The latest directory then contains only
 * production and the G6-reviewed package. Use the original signed G4 text
 * already pinned by gateOriginal, never an inferred cast or a new selection. */
export function preparePortraitReplay(context: PortraitReplayContext, authority: PrdAuthority, markdown: string) {
  const archive = structuredClone(context.archive);
  const { scope, g1Artifact } = authority.marketing;
  const { workDir } = context;
  const original = appendix(markdown, "宿主本次权威生产与交付要求");
  const plan = appendix(markdown, "本次 G4 执行与核验计划原文");
  const provenance = requirementRecord(original.source, "G4 来源");
  const contract = requirementRecord(original.approvedRequirementContract, "G4 合同");
  const cast = requirementCast(authority.metadata);
  const selected = authority.portraitReferenceSelection;
  const source = authority.portraitSources?.[0];
  check(archive.realPersonConsent?.tenantId === scope.tenantId && archive.realPersonConsent.workspaceId === scope.workspaceId
    && source && authority.portraitSources?.length === 1 && source.ownerAuthorization.basis === "task-bound-real-person-consent"
    && source.manifest.path === archive.manifestPath && source.manifest.sha256 === archive.manifestSha256
    && plan.status === "plan-only-not-executed" && equal(plan.verifiedPortraitSourcesAwaitingG5, authority.portraitSources)
    && equal(plan.portraitReferenceSelection, selected && { ...selected,
      originalSha256InOrder: selected.angles.map(angle => source.originals[angle]?.sha256) })
    && equal(provenance.scope, scope) && equal(provenance.g1, { path: g1Artifact.path, sha256: g1Artifact.sha256 })
    && provenance.requirementContractHash === contract.hash && provenance.castHash === cast.hash
    && requirementHash(contract.cast) === requirementHash(cast) && cast.mode === "builtin");

  const root = resolve(workDir, "characters", scope.projectId), file = join(root, "portrait-index.json");
  const readIndex = () => {
    verifyRealPortraitProject(archive, { workDir, projectId: scope.projectId });
    verifyPrdPortraitSources(authority.portraitSources);
    check(realpathSync(file) === file);
    const stat = statSync(file);
    check(stat.isFile() && stat.size > 0 && stat.size <= 8_000_000 && stat.nlink === 1);
    const bytes = readFileSync(file);
    check(bytes.length === stat.size && realpathSync(file) === file && statSync(file).ino === stat.ino);
    const index = JSON.parse(bytes.toString("utf8")) as PortraitIndex;
    check(index.schemaVersion === "workloom.portrait-index/v1" && index.projectId === scope.projectId
      && Object.keys(index.characters).length === 1 && !Object.keys(index.products).length && !Object.keys(index.baseImages ?? {}).length);
    const entry = Object.values(index.characters)[0]!;
    const actor = archive.characters[0]!;
    check(equal(entry.wardrobe, actor.wardrobe) && equal(Object.keys(entry.artifacts ?? {}), Object.keys(actor.files))
      && Object.values(entry.files).every(path => path.startsWith(root + sep) && realpathSync(path) === path));
    return index;
  };

  /** Derive the bindings again on a private copy. A stale marker, missing
   * field or reordered view must fail, even when the original card is signed. */
  const verify = (shots: unknown, prompts: RequirementRecord[]) => {
    const index = readIndex();
    const timing = new NarrativePortraitTiming(() => contract, archive);
    check(Array.isArray(shots) && shots.length === prompts.length && prompts.length);
    const copy = structuredClone(prompts);
    for (const [i, p] of copy.entries()) {
      const raw = requirementRecord(shots[i], "原生制作镜头");
      check(Object.hasOwn(p, "_workloomNarrativePortrait") && typeof p.shotId === "string"
        && (raw.shotId ?? raw.shot_id) === p.shotId && raw.duration === p.duration
        && Number.isSafeInteger(p.duration) && Number(p.duration) > 0
        && (raw.source_scene_id === undefined || raw.source_scene_id === p.source_scene_id)
        && (raw.characters == null || equal(raw.characters, p.characters)));
      delete p._workloomNarrativePortrait;
    }
    timing.linkMarketingShots(copy);
    timing.bind(copy, index);
    check(equal(copy, prompts));
    const count = verifiedReusedPortraitCount(index, scope.projectId);
    check(count === archive.approvedSelection.expectedPortraits);
    return { timing, count };
  };
  return { archive, verify };
}
export type PortraitReplay = ReturnType<typeof preparePortraitReplay>;
