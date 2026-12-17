/** A failed query, an unusable image and an empty set have different next actions. */
import { SceneArchiveError, sceneCheck, sceneHash } from "../../../packages/video-studio/src/scene-image.js";
import { isLikelyNonPhoto, downloadCandidate, searchImages, type IpeSource } from "./ipe-search.mjs";
import { reuseIpeCandidate } from "./ipe-intake.mjs";
import { generateFor, type Make } from "./ipe-generate.mjs";
import { keepCandidate, publicText, targetFor } from "./ipe-store.mjs";

type Options = { query?:string; sources?:string[]; limit:number; proxy?:string; searchOnly?:boolean };
export async function acquire(t: Make, o: Options) {
  const { demand } = targetFor(t);
  sceneCheck(Number.isInteger(o.limit) && o.limit >= 1 && o.limit <= 10, "IPE_SEARCH_LIMIT_INVALID");
  sceneCheck(!t.confirm, "IPE_USE_GENERATE_TO_CONFIRM");
  if (demand.reusableViewIds.length) return {status:"reused", ...reuseIpeCandidate(t)};
  // Never send project identifiers, the brief, or the full storyboard to public search engines.
  sceneCheck(o.query, "IPE_PUBLIC_QUERY_REQUIRED");
  const query = publicText(o.query,200);
  const pool = await searchImages(query, { sources:o.sources as IpeSource[] | undefined,
    limit:Math.min(20,o.limit+3), proxy:o.proxy });
  const seen = new Set<string>();
  const candidates:ReturnType<typeof keepCandidate>[] = [];
  const rejected:{id:string; code:string}[] = [];
  for (const item of pool.candidates) {
    if (demand.truth === "verified-location" && isLikelyNonPhoto(item)) {
      rejected.push({id:item.id, code:"IPE_UNSUITABLE_FOR_LOCATION"});
      continue;
    }
    try {
      const bytes = await downloadCandidate(item, {proxy:o.proxy});
      const hash = sceneHash(bytes);
      if (seen.has(hash)) { rejected.push({id:item.id,code:"IPE_DUPLICATE_IMAGE"}); continue; }
      const result = keepCandidate(t,"search",bytes,{query,hit:item});
      candidates.push(result);
      seen.add(hash);
      if (candidates.length >= o.limit) break;
    } catch (e) {
      if (!(e instanceof SceneArchiveError) ||
        !/^(?:IPE_SEARCH_|IPE_CURL_|IPE_IMAGE_TOO_SMALL$|IPE_STILL_REQUIRED$|SCENE_(?:OUTPUT|IMAGE|DECODE|CODEC|DIMENSIONS|FFMPEG|FORMAT|MIME))/.test(e.code)) throw e;
      rejected.push({ id:item.id, code:e.code });
    }
  }
  const details = {query,reports:pool.reports,candidates,rejected};
  if (candidates.length) return {status:"review-required",...details};
  if (pool.reports.some(r=>r.status==="failed")) return {status:"search-unavailable",...details};
  if (rejected.length || pool.reports.some(r=>"filteredOnly" in r && r.filteredOnly)) return {status:"no-usable-image",...details};
  if (demand.truth!=="fictional") return {status:"real-photo-required",...details};
  if (o.searchOnly) return {status:"no-results",...details};
  return {...details,...await generateFor(t)};
}
