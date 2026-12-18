/** A clean master is useful even when its opening has not been made. Never
 * promote it based solely on the decoder's verdict or a cached complete flag. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateCoverCopyDeck } from "./cover-delivery-policy.mjs";

const SCHEMA = "workloom.film-cover/v1";
const valid = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const check = (ok, code) => { if (!ok) throw new Error("FILM_COVER_" + code); };

export function verifyLabelPlan(plan) {
  check(plan && typeof plan === "object" && !Array.isArray(plan), "PRODUCT_LABEL_PLAN");
  const label = plan.productLabel;
  if (!Object.hasOwn(plan, "productLabel")) return undefined;
  const { shotId, text, bindingSha256 } = label ?? {};
  const compact = value => value.normalize("NFKC").replace(/\s+/gu, "");
  check(isDeepStrictEqual(label, { shotId, text, bindingSha256 }) && valid(bindingSha256)
    && typeof shotId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(shotId) && !shotId.includes("..")
    && typeof text === "string" && /^[\u4e00-\u9fffA-Za-z0-9 .-]{1,24}$/u.test(text)
    && /[\u4e00-\u9fffA-Za-z0-9]/u.test(text) && text === text.trim()
    && typeof plan.headline === "string" && compact(plan.headline).includes(compact(text))
    && plan.background?.shotId === shotId && plan.background.atSec === 0 && !plan.person?.enabled
    && valid(plan.titleLayerSha256), "PRODUCT_LABEL_PLAN");
  return { shotId, text, bindingSha256 };
}

// This proof binds the actual execution to the original design and authored
// cut. It does not turn an arbitrary label into an approved product binding.
function verifyLabelBurn(root, quality, master, intro, design, burn) {
  const label = design.plan.productLabel;
  if (label === undefined && burn.productLabel === undefined) return undefined;
  check(label && burn.mode === "overlay" && burn.fadeFrames === 0 && quality.scope === "master"
    && Array.isArray(quality.variantIds) && !quality.variantIds.length
    && !quality.artifacts.some(row => row.role === "variant" || row.id.startsWith("variant:")), "PRODUCT_LABEL_MODE");
  const { frameContract: clock, sources } = quality;
  check(Array.isArray(sources) && sources[0]?.id === label.shotId
    && Array.isArray(clock?.shots) && clock.shots.length === sources.length
    && (design.background === undefined || design.background?.shotId === label.shotId && design.background.atSec === 0),
  "PRODUCT_LABEL_SOURCE");
  const first = clock.shots[0], endFrame = first.endFrame;
  check(clock.schemaVersion === "workloom.film-clock/v1" && clock.fps === master.fps
    && clock.programmeFrames === burn.outputFrames && first.startFrame === 0 && first.overlapFrames === 0
    && Number.isSafeInteger(endFrame) && first.frames === endFrame && endFrame > burn.coverFrames && endFrame <= burn.outputFrames
    && Number.isFinite(first.duration) && Math.round(first.duration * clock.fps + 1e-9) === endFrame
    && [master, intro].every(row => row.expectedFrames === burn.outputFrames && row.fps === clock.fps
      && row.durationSeconds === burn.outputFrames / clock.fps), "PRODUCT_LABEL_CLOCK");
  const expected = { ...label, startFrame: burn.coverFrames, endFrame };
  check(isDeepStrictEqual(burn.productLabel, expected), "PRODUCT_LABEL_BURN");
  readAsset(root, intro);
  return expected;
}

export function verifyDesign({ plan, coverKb, designVia, designSha256 }) {
  // Historical proofs used the preset name for all files. They attest to a
  // design deliverable, never to the identity of the person who supplied it.
  check((designVia === "cover-designer" || (designVia === "provided-plan" && plan?.source === "provided-plan")) && valid(designSha256), "PLAN_REQUIRED");
  check(coverKb?.applied === true && coverKb.trace?.length > 0 && coverKb.trace.length <= 3
    && coverKb.trace.length === coverKb.hints?.length && coverKb.trace.every(row => row.kbId && row.section)
    && coverKb.trace.some(row => /^PLAT-/u.test(row.kbId)), "KB_REQUIRED");
  check(plan?.background?.shotId && Number.isFinite(plan.background.atSec) && plan.background.atSec >= 0
    && plan.typography?.fontId && plan.rationale?.trim(), "DESIGN_INVALID");
  validateCoverCopyDeck({ variants: { master: {
    chosen: plan.headline, candidates: plan.copyCandidates, copySelfCheck: plan.copySelfCheck,
  } } }, ["master"]);
  check(new Set(plan.copyCandidates.map(row => row.text.trim().replace(/\s+/gu, ""))).size >= 5, "DUPLICATE_COPY");
  verifyLabelPlan(plan);
}

function readAsset(root, item, json = false) {
  check(item && valid(item.sha256) && typeof item.path === "string", "ASSET_REQUIRED");
  const file = resolve(root, item.path), rel = relative(root, file);
  check(rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
    && realpathSync(file) === resolve(realpathSync(root), rel), "ASSET_SCOPE");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && (!json || stat.size <= 8388608), "ASSET_INVALID");
    const sum = createHash("sha256");
    let bytes;
    if (json) { bytes = readFileSync(fd); sum.update(bytes); }
    else {
      const chunk = Buffer.allocUnsafe(1024 * 1024);
      let n;
      while ((n = readSync(fd, chunk, 0, chunk.length, null)) > 0) sum.update(chunk.subarray(0, n));
    }
    check(sum.digest("hex") === item.sha256, "ASSET_CHANGED");
    return json ? JSON.parse(bytes.toString("utf8")) : rel;
  } finally { closeSync(fd); }
}

function proofFor({ root, quality, profile, shotlistSha256 }) {
  check(valid(shotlistSha256), "SOURCE_REQUIRED");
  check(Array.isArray(quality.artifacts) && new Set(quality.artifacts.map(row => row.id)).size === quality.artifacts.length,
    "AMBIGUOUS_ARTIFACT");
  check((profile?.openWithCover !== false || !profile.coverIntroSeconds)
    && (profile?.coverDelivery !== "none" || profile.openWithCover === false), "PROFILE_CONFLICT");
  const asset = id => quality.artifacts.find(row => row.id === id);
  const master = asset("master"), cover = asset("cover:master"), intro = asset("cover-intro");
  check(valid(master?.sha256), "MASTER_REQUIRED");
  const base = { schemaVersion: SCHEMA, shotlistSha256, videoSha256: master.sha256, introSeconds: 0 };
  if (profile?.openWithCover === false && profile.coverDelivery === "none") {
    check(!cover && !intro, "UNREQUESTED");
    return { ...base, mode: "none" };
  }
  const stage = (id, output) => {
    const matches = quality.processing.filter(row => row.stage === "cover" && row.id === id);
    check(matches.length === 1 && valid(output?.sha256), "STAGE_REQUIRED");
    const doc = readAsset(root, matches[0], true);
    check(doc.stage === "cover" && doc.id === id && doc.status === "completed" && doc.execution?.exitCode === 0
      && doc.outputs.some(row => row.sha256 === output.sha256), "STAGE_MISMATCH");
    return doc;
  };
  const design = stage("cover", cover);
  verifyDesign(design.execution);
  const planAsset = design.inputs.find(row => row.sha256 === design.execution.designSha256);
  check(planAsset, "PLAN_INPUT");
  const sourcePlan = readAsset(root, planAsset, true);
  check(isDeepStrictEqual(sourcePlan.productLabel, design.execution.plan.productLabel)
    && (sourcePlan.productLabel === undefined || sourcePlan.background?.shotId === sourcePlan.productLabel.shotId),
  "PRODUCT_LABEL_PLAN_MISMATCH");
  check(sourcePlan.headline === design.execution.plan.headline
    && JSON.stringify(sourcePlan.copyCandidates) === JSON.stringify(design.execution.plan.copyCandidates)
    && JSON.stringify(sourcePlan.copySelfCheck) === JSON.stringify(design.execution.plan.copySelfCheck)
    && sourcePlan.titleLayerSha256 === design.execution.plan.titleLayerSha256, "PLAN_MISMATCH");
  const signed = { ...base, designSha256: design.execution.designSha256, coverSha256: cover.sha256 };
  if (profile?.openWithCover === false) {
    check(!intro && sourcePlan.titleLayerSha256 === undefined, "UNREQUESTED_INTRO");
    return { ...signed, mode: "standalone" };
  }
  const burn = stage("cover-intro", intro);
  const { mode, sourceFrames, outputFrames, coverFrames, introSeconds, titleLayerSha256 } = burn.execution;
  const fps = master.fps;
  check(["prepend", "overlay"].includes(mode) && intro.sha256 === master.sha256
    && burn.inputs.some(row => row.sha256 === cover.sha256), "BURN_MISMATCH");
  check(Number.isFinite(fps) && fps > 0 && [sourceFrames, outputFrames, coverFrames].every(n => Number.isSafeInteger(n) && n > 0)
    && coverFrames <= fps * 5 + 0.5 && coverFrames <= outputFrames
    && outputFrames === sourceFrames + (mode === "overlay" ? 0 : coverFrames)
    && introSeconds === (mode === "overlay" ? 0 : coverFrames / fps), "CLOCK_MISMATCH");
  if (profile?.coverIntroSeconds !== undefined) {
    check(profile.coverIntroSeconds > 0 && Math.abs(coverFrames - profile.coverIntroSeconds * fps) <= 0.501, "DURATION_MISMATCH");
  }
  if (mode === "overlay") {
    check(sourcePlan.background?.atSec === 0 && !sourcePlan.person?.enabled && valid(titleLayerSha256) && design.execution.plan.titleLayerSha256 === titleLayerSha256
      && design.inputs.some(row => row.sha256 === titleLayerSha256)
      && burn.inputs.some(row => row.sha256 === titleLayerSha256), "LAYER_MISMATCH");
    readAsset(root, design.inputs.find(row => row.sha256 === titleLayerSha256));
  } else check(sourcePlan.titleLayerSha256 === undefined && titleLayerSha256 === undefined, "LAYER_NOT_BURNED");
  const productLabel = verifyLabelBurn(root, quality, master, intro, design.execution, burn.execution);
  return { ...signed, mode, introSeconds, coverFrames, outputFrames, fps, ...(productLabel && { productLabel }) };
}

// A partial job may produce a working MP4. Its incomplete status survives
// publication and remains distinct from delivery of an approved clean master.
export function filmCoverProof(input) {
  try { return proofFor(input); }
  catch (error) {
    return { schemaVersion: SCHEMA, mode: "draft", reason: /^FILM_COVER_[A-Z_]+$/u.test(error.message)
      ? error.message : "FILM_COVER_DESIGN_UNVERIFIED" };
  }
}

export function assertFilmCoverProof({ manifest, profile, root }) {
  const proof = manifest.coverProof;
  check(proof?.schemaVersion === SCHEMA && proof.mode !== "draft", "DRAFT");
  const expected = proofFor({ root, profile, quality: manifest.generationQuality, shotlistSha256: manifest.sourceShotlistSha256 });
  check(Object.keys(expected).every(key => isDeepStrictEqual(expected[key], proof[key]))
    && Object.hasOwn(proof, "productLabel") === Object.hasOwn(expected, "productLabel"), "PROOF_MISMATCH");
  check(manifest.publish?.completeVideo === true && expected.videoSha256 === manifest.deliverable?.sha256, "NOT_RELEASED");
  const asset = id => manifest.generationQuality.artifacts.find(row => row.id === id);
  check(readAsset(root, manifest.deliverable) === asset("master").path, "MASTER_PATH");
  if (expected.mode !== "none") readAsset(root, asset("cover:master"));
  const variants = manifest.variants ?? [];
  if (expected.productLabel) check(manifest.scope === "master" && manifest.masterOnly === true
    && manifest.deliveryPolicy === "single-master" && Array.isArray(variants) && !variants.length, "PRODUCT_LABEL_MODE");
  const recommendations = manifest.publish.recommended;
  if (!variants.length) {
    check(recommendations?.length === 1 && recommendations[0]?.completeVideo === true
      && recommendations[0].sha256 === proof.videoSha256 && recommendations[0].file === asset("master").path, "MASTER_RECOMMENDATION");
  } else {
    check(recommendations?.length === variants.length && new Set(variants.map(row => row.id)).size === variants.length, "VARIANT_COUNT");
    for (const variant of variants) {
      const hit = recommendations.find(row => row.variantId === variant.id);
      const complete = variant.complete;
      if (profile?.openWithCover === false && !profile.coveredVariants) {
        check(!complete && hit?.completeVideo === true && hit.sha256 === variant.sha256
          && hit.file === readAsset(root, variant), "VARIANT_UNREQUESTED_INTRO");
        if (expected.mode === "none") check(!variant.cover && !hit.coverSha256, "UNREQUESTED");
        else {
          check(variant.cover && hit.coverSha256 === variant.cover.sha256, "VARIANT_COVER");
          readAsset(root, variant.cover);
        }
        continue;
      }
      check(hit?.completeVideo === true && valid(complete?.sha256) && hit.sha256 === complete.sha256
        && hit.file === readAsset(root, complete) && complete.coverSha256 === variant.cover?.sha256
        && hit.coverSha256 === complete.coverSha256 && complete.sourceSha256 === variant.sha256
        && complete.sha256 !== variant.sha256 && complete.mode === (expected.mode === "standalone" ? "prepend" : expected.mode)
        && Number.isSafeInteger(complete.coverFrames) && complete.coverFrames > 0
        && Number.isSafeInteger(complete.sourceFrames) && complete.sourceFrames > 0
        && complete.outputFrames === complete.sourceFrames + (complete.mode === "overlay" ? 0 : complete.coverFrames)
        && (complete.mode === "overlay" ? complete.introSeconds === 0 && valid(complete.titleLayerSha256)
          : complete.introSeconds > 0 && complete.introSeconds <= 5.05), "VARIANT_RECOMMENDATION");
      readAsset(root, variant);
      readAsset(root, variant.cover);
    }
  }
  return expected;
}
