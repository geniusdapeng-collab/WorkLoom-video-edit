import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { AssetWorkshop, sha256Text } from "@hyperreality/video-studio";
import { renderSha256 } from "./gen/compiled-request.js";

export function productFixture(dir: string, scope: { tenantId: string; workspaceId: string }, projectId: string,
  origin: "photo" | "catalog" | "generated" = "catalog", codec = "mjpeg") {
  const root = join(dir, "workshop");
  const shop = new AssetWorkshop({ root, tenantId: scope.tenantId, workspaceId: scope.workspaceId });
  const data = execFileSync(process.env.WL_FFMPEG ?? "ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i",
    "testsrc=size=480x360:rate=1", "-threads", "1", "-frames:v", "1", "-f", "image2pipe", "-c:v", codec, "pipe:1"],
  { env: { PATH: process.env.PATH } });
  const sha256 = renderSha256(data);
  const draft = shop.draft({ projectId, assetId: "display-item", purpose: "edit.reference", kind: "product",
    name: "雪耳兔摆件", fields: { skuId: "A-6", packId: "Pack-blue", model: "P2 Pro", aliases: "雪耳兔、Kit+2 (a)" },
    requiredViews: ["side"], views: [{ view: "side", origin, data,
      parentSha256: sha256Text("synthetic-source"), evidence: "https://catalog.example.test/source.jpg", recipe: "synthetic fixture" }] });
  const revision = shop.publish({ draftId: draft.draftId, reviewer: "offline-test", note: "synthetic only" });
  const settings = { EDIT_ASSET_WORKSHOP_ROOT: root, EDIT_PRODUCT_ASSET_ID: revision.assetId,
    EDIT_PRODUCT_REVISION_ID: revision.revisionId, EDIT_PRODUCT_VIEW: "side" };
  return { shop, settings, revision, sha256, data };
}
