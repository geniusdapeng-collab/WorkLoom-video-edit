/** Host-only adapter. Project authorization is an input from the producer; the media router
 * additionally rechecks member and navigation authority at every list/get. No new RPC. */
import { exportSceneMedia, SceneArchiveError } from "@hyperreality/video-studio";
import type { TrpcContext } from "../../trpc/context.js";
import { mediaRouter } from "./index.js";
import { mediaRoot } from "../gen/ingest.js";

export function exportAuthorizedSceneMedia(ctx: TrpcContext, input: {
  authorizedScope: { tenantId: string; workspaceId: string; projectId: string };
  assetIds: string[]; requiredTags: string[]; outputDir: string;
}) {
  if (!ctx.identity || input.authorizedScope.tenantId !== ctx.identity.tenantId
    || input.authorizedScope.workspaceId !== ctx.identity.workspaceId) {
    throw new SceneArchiveError("SCENE_MEDIA_SCOPE_MISMATCH");
  }
  return exportSceneMedia({ ...input, media: mediaRouter.createCaller(ctx), mediaRoot: mediaRoot() });
}
