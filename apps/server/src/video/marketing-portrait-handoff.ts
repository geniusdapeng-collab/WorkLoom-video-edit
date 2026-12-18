/** A G4 source witness can justify preparing an already-authorized role.
 * Only the current project copies and a new G5 verdict can justify handoff. */
import { isDeepStrictEqual as equal } from "node:util";
import { preparePrdPortraitReferenceSelection, preparePrdPortraitSources, sha256Json,
  validatePromptContract, verifyRealPortraitProject, type PromptContract } from "@hyperreality/video-studio";
import type { PreproductionResumeRequest } from "./archive-resume.js";
import { applyBuiltinCharacters, resolveBuiltinCharacters } from "./builtin-character-selection.js";
import { loadPortraitReuseManifest, readCurrentPortraitArchiveCopies, verifyPortraitArchiveReuseAcceptance,
  verifyRealPortraitPromptShots } from "./portrait-reuse-acceptance.js";

type Project = { projectId: string; workDir: string; tenantId: string; workspaceId: string };
type Row = Record<string, unknown>;
function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new Error("G3_RESUME_PORTRAITS");
}
function row(value: unknown): Row {
  requireProof(value && typeof value === "object" && !Array.isArray(value));
  return value as Row;
}
function rows(value: unknown): Row[] {
  requireProof(Array.isArray(value) && value.length);
  return value.map(row);
}

/** The stage input may name a digest, never a path or a new consent. */
export function marketingPortraitBinding(request: PreproductionResumeRequest, project: Project) {
  const { metadata, rawIntent } = request;
  const brief = row(metadata.brief ?? {}), pin = row(brief.constraints ?? {}).portraitReuseSha256;
  if (pin === undefined) return;
  const path = process.env.HR_PORTRAIT_REUSE_MANIFEST?.trim();
  requireProof(request.isMarketing && brief.videoModelId === "happywan" && brief.segmentContract === undefined
    && typeof pin === "string" && /^[a-f0-9]{64}$/u.test(pin) && path
    && pin === process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim());
  const archive = loadPortraitReuseManifest(path, pin);
  const consent = archive.realPersonConsent;
  requireProof(consent && consent.tenantId === project.tenantId && consent.workspaceId === project.workspaceId
    && archive.approvedSelection.rawIntent === rawIntent);
  const projectBinding = verifyRealPortraitProject(archive, project);
  const selected = resolveBuiltinCharacters(rawIntent, metadata);
  const current = applyBuiltinCharacters({ ...metadata, customerOriginalIntent: rawIntent }, selected);
  const sources = preparePrdPortraitSources(archive, current);
  const source = sources[0];
  requireProof(source && sources.length === 1 && source.ownerAuthorization.basis === "task-bound-real-person-consent");
  const choice = preparePrdPortraitReferenceSelection(brief.portraitReferenceSelection, sources);
  const selection = choice && { ...choice, originalSha256InOrder: choice.angles.map(angle => source.originals[angle]!.sha256) };
  // The worker archives JSON. Compare its serialized shape, including the
  // registry and profile pins, without adding absent optional properties.
  const characters: Row[] = JSON.parse(JSON.stringify(selected.characters));
  return { project, archive, projectBinding, sources, selection, choice, characters, decision: selected.decision,
    manifest: { path, sha256: pin } };
}
export type MarketingPortraitBinding = NonNullable<ReturnType<typeof marketingPortraitBinding>>;

/** Parse only the two host appendices from the hash-verified G4 text. */
export function marketingPortraitScenes(binding: MarketingPortraitBinding, markdown: string) {
  const appendix = (heading: string) => {
    const sections = markdown.split("\n## " + heading + "\n\n");
    requireProof(sections.length === 2);
    const blocks = sections[1]!.split("\n## ", 1)[0]!.split("```json\n");
    requireProof(blocks.length === 2);
    const body = blocks[1]!.split("\n```");
    requireProof(body.length === 2);
    return row(JSON.parse(body[0]!));
  };
  const authority = appendix("宿主本次权威生产与交付要求");
  const plan = appendix("本次 G4 执行与核验计划原文");
  const contract = row(authority.approvedRequirementContract), cast = row(contract.cast);
  requireProof(plan.status === "plan-only-not-executed" && equal(plan.verifiedPortraitSourcesAwaitingG5, binding.sources)
    && equal(plan.portraitReferenceSelection, binding.selection) && cast.mode === "builtin"
    && equal(cast.selection, binding.decision) && equal(cast.characters, binding.characters));
  const id = binding.characters[0]!.id;
  const scenes = rows(contract.scenes).map(scene => {
    const actions = rows(scene.actions);
    requireProof(typeof scene.id === "string" && scene.id.trim()
      && actions.every(a => a.actorId === id || a.actorId === "$scene" || a.actorId === "$product"));
    return { sceneId: scene.id, visible: actions.some(a => a.actorId === id) };
  });
  requireProof(new Set(scenes.map(s => s.sceneId)).size === scenes.length && scenes.some(s => s.visible));
  return scenes;
}

export function verifyMarketingPortraitGate(binding: MarketingPortraitBinding, gate: Row) {
  const proof = row(gate.archiveReuse);
  requireProof(gate.gate === "G5_PORTRAIT" && gate.approved === true && gate.status === "passed"
    && gate.degraded === false && gate.via === "archive-reuse-acceptance" && gate.model === null
    && equal(proof.manifest, binding.manifest) && equal(proof.projectBinding, binding.projectBinding)
    && equal(proof.realPersonConsent, binding.archive.realPersonConsent));
  verifyPortraitArchiveReuseAcceptance({ ...binding.project, proof, evidence: gate.evidence });
}

/** Cross-check the native shotlist and prompt package against the independently
 * verified G6 contract bytes, G4 appearances and current G5 image receipts. */
export function verifyMarketingPortraitHandoff(binding: MarketingPortraitBinding,
  scenes: ReturnType<typeof marketingPortraitScenes>, gates: Row[], shotlist: Row, promptPack: Row) {
  const gate = (key: string) => row(gates.find(g => g.gate === key));
  const g5 = gate("G5_PORTRAIT"), g6 = gate("G6_PROMPT"), g7 = gate("G7_FINAL");
  const primary = row(shotlist.character), actor = binding.characters[0]!;
  const metadata = row(shotlist.metadata), brief = row(metadata.brief);
  const quality = row(promptPack.promptQuality);
  const stage = row(row(row(shotlist.preproduction).stages).portraitStudio);
  const contractList = rows(row(row(g6.promptQuality).evidence).contracts);
  const cards = rows(shotlist.shots), prompts = rows(promptPack.shots);
  requireProof(equal(shotlist.characters, binding.characters) && primary.id === actor.id && primary.name === actor.name
    && row(primary.source).kind === "host-selected-character" && equal(row(primary.source).selection, binding.decision)
    && equal(metadata.builtinCharacterSelection, binding.decision) && equal(metadata.characters, binding.characters)
    && brief.videoModelId === "happywan" && row(brief.constraints).portraitReuseSha256 === binding.manifest.sha256
    && equal(brief.portraitReferenceSelection, binding.choice)
    && quality.mode === "enforce" && quality.status === "passed" && quality.g6Eligible === true && quality.decisionId === g6.decisionId
    && Object.entries(row(row(g5.archiveReuse).stage)).every(([key, value]) => stage[key] === value)
    && equal(g6.promptContract, g7.promptContract) && equal(g6.promptContract, row(promptPack.promptContract).contracts)
    && cards.length === prompts.length && cards.length === contractList.length);
  const { workDir, projectId } = binding.project;
  const copies = readCurrentPortraitArchiveCopies({ workDir, projectId, manifest: binding.manifest });
  let previous = -1;
  const checked = cards.map((card, i) => {
    const prompt = prompts[i]!, marker = row(card._workloomNarrativePortrait);
    const index = scenes.findIndex(s => s.sceneId === marker.sceneId);
    const scene = scenes[index];
    requireProof(scene && index >= previous && index <= previous + 1 && scene.visible === marker.visible
      && card.degraded !== true && card.status !== "degraded" && prompt.degraded !== true
      && (card.source_scene_id === undefined || card.source_scene_id === scene.sceneId)
      && (card.characters == null || equal(card.characters, scene.visible ? [actor.id] : []))
      && equal(marker, prompt._workloomNarrativePortrait) && equal(card.portraits, prompt.portraits));
    previous = index;
    const contract = row(contractList[i]!.contract) as unknown as PromptContract;
    const fields = row(card.fields);
    requireProof(validatePromptContract(contract).valid && contract.shotId === prompt.shotId
      && contract.prompt === prompt.prompt && card.duration === prompt.durationSec && card.duration === contract.request.parameters.duration_sec
      && contract.request.shotId === contract.shotId && contract.request.modelId === "happywan"
      && contract.request.provider === "happywan" && contract.request.providerModel === "happywan"
      && contract.request.inputMode === (scene.visible || contract.sceneReference || contract.productReference ? "reference-image" : "text")
      && contract.bindings.every(b => b.assets === undefined || b.field === "portraits" || b.field === "productReferences" || b.field === "sceneReferences")
      && contract.bindings.every(b => Object.hasOwn(fields, b.field) && sha256Json(fields[b.field]) === b.valueSha256));
    const bindingAssets = contract.bindings.find(b => b.field === "portraits")?.assets ?? [];
    const assets = bindingAssets.map(asset => ({ ...asset, field: "portraits" as const }));
    if (scene.visible) {
      const bindings = rows(card.portraitBindings), person = bindings[0]!;
      const images = rows(person.portraits);
      requireProof(card.noPeople !== true && bindings.length === 1 && person.mode === "studio" && person.character === actor.name
        && (person.source === "portrait-set://" + actor.name || person.source === "portrait-set://" + actor.id)
        && (person.file === undefined || person.file === copies.outputs[0]!.path)
        && images.length === copies.outputs.length && images.every((image, j) => image.angle === copies.character.angles[j]
          && image.outputFile === copies.outputs[j]!.path));
    } else requireProof(!card.portraitBindings && (card.characterRef == null || card.characterRef === "NONE"));
    const p = contract.request.parameters;
    return { source: card, compile: { model: contract.modelCapabilities, assets, delivery: { format: "mp4" as const,
      fps: Number(p.fps), aspectRatio: String(p.aspect_ratio), resolution: String(p.resolution), generateAudio: p.generate_audio === true } } };
  });
  requireProof(previous === scenes.length - 1);
  verifyRealPortraitPromptShots(copies, checked, workDir);
}
