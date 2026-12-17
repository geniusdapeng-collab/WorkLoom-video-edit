import { expect, it, vi } from "vitest";
import type { TrpcContext } from "../../trpc/context.js";
import { exportAuthorizedSceneMedia } from "./scene-export.js";

const { createCaller } = vi.hoisted(() => ({ createCaller: vi.fn() }));
vi.mock("./index.js", () => ({ mediaRouter: { createCaller } }));
vi.mock("../gen/ingest.js", () => ({ mediaRoot: () => "private" }));

it("rejects an unauthenticated or cross-workspace scene export before constructing a media caller", () => {
  const input = { authorizedScope: { tenantId: "T", workspaceId: "W", projectId: "P" },
    assetIds: ["VA-1"], requiredTags: [], outputDir: "not-accessed" };
  for (const identity of [null, { tenantId: "other", workspaceId: "W" }, { tenantId: "T", workspaceId: "other" }]) {
    expect(() => exportAuthorizedSceneMedia({ identity } as TrpcContext, input)).toThrow("SCENE_MEDIA_SCOPE_MISMATCH");
  }
  expect(createCaller).not.toHaveBeenCalled();
});
