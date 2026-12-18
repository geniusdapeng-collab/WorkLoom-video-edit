import { isDeepStrictEqual } from "node:util";
import { filmClock } from "../../../bundles/ai-video/connectors/post-bridge/film-clock.mjs";
import { isProductReference, productFieldProjection } from "../../../packages/video-studio/src/prompt-contract.ts";
import { verifyLabelPlan } from "./film-cover-proof.mjs";

function check(value, code) {
  if (!value) throw new Error("FILM_COVER_PRODUCT_LABEL_" + code);
}

/** serviceSources must be the verified batch for these exact handoff bytes.
 * This checks a bound reference, never a claim about what the pixels show. */
export function verifyProductLabelSource({ label, serviceSources, shotlist }) {
  const clips = serviceSources?.shots;
  const first = shotlist?.shots?.[0];
  check(label && first && Array.isArray(shotlist.shots) && clips instanceof Map
    && isDeepStrictEqual([...clips.keys()], shotlist.shots.map(shot => shot?.shotId))
    && first.shotId === label.shotId, "SOURCE");
  const clip = clips.get(first.shotId);
  check(clip?.provider === "happywan" && clip.shotId === first.shotId && clip.durationSec === first.duration
    && clip.productReference, "SOURCE");
  const { bindingSha256, ordinal, visualReview, ...product } = clip.productReference;
  check(Number.isSafeInteger(ordinal) && ordinal > 0 && visualReview === "unverified"
    && isProductReference(product) && product.shotId === first.shotId && product.name === label.text
    && bindingSha256 === label.bindingSha256, "SOURCE");
  const projection = productFieldProjection(product);
  check(projection.bindingSha256 === bindingSha256
    && isDeepStrictEqual(projection, first.fields?.productReferences), "SOURCE");
}

/** The caller cannot choose the label interval. Use only a continuous first
 * shot, with the opening fully visible right up to the first label frame. */
export function resolveFilmProductLabel({ plan, serviceSources, shotlist, shotIds, stages, overlay,
  orderPolicy, composeOrder, cutTransition, xfade, clock, fps, seconds }) {
  const label = verifyLabelPlan(plan);
  if (!label) return undefined;
  verifyProductLabelSource({ label, serviceSources, shotlist });
  check(overlay && stages.has("master") && stages.has("cover")
    && !["deliver", "revise", "danmaku", "subtitle", "mux"].some(stage => stages.has(stage))
    && orderPolicy === "storyboard" && !composeOrder && !cutTransition && xfade === 0
    && shotlist.rhythmPlan === undefined && isDeepStrictEqual(shotIds, [...serviceSources.shots.keys()]), "MODE");
  check(Number.isFinite(seconds) && seconds > 0 && seconds <= 5 && Number.isSafeInteger(fps) && fps > 0
    && isDeepStrictEqual(clock, filmClock(shotlist.shots.map(shot => shot.duration), fps)), "CLOCK");
  const startFrame = Math.max(1, Math.round(seconds * fps));
  const endFrame = clock.shots[0].endFrame;
  check(Number.isSafeInteger(endFrame) && endFrame > startFrame && endFrame <= clock.programmeFrames, "CLOCK");
  return { ...label, startFrame, endFrame };
}
