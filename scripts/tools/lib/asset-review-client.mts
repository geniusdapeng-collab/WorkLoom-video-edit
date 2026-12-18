/** Restricted, draft-only Assets protocol. No arbitrary path, body, query or credential from an input file. */
import { isDeepStrictEqual } from "node:util";
import { digest, check, WorkshopError } from "../../../packages/video-studio/src/asset-workshop-store.js";
import { sceneHash } from "../../../packages/video-studio/src/scene-image.js";
import type { WorkshopKind } from "../../../packages/video-studio/src/asset-workshop.js";

export type ReviewTarget = {
  endpoint: string; publicKey: string; actor: string; consumer: string;
  tenant: string; workspace: string; purpose: "edit.reference";
};
export type ReviewCopy = {
  view: string; sha256: string; bytes: number; origin: "photo" | "illustration"; data: Buffer;
};
type Upload = { view: string; sha256: string; uploadId: string; renditionId: string };
type Row = Record<string, unknown>;

function identifier(value: unknown, type: "upload" | "media" | "asset" | "draft" | "etag") {
  check(typeof value === "string" && new RegExp("^" + type + "_[0-9a-f]{24}$").test(value), "REVIEW_BAD_IDENTIFIER");
  return value;
}

export function reviewDraftName(kind: WorkshopKind, previewHash: string) {
  return "Edit " + kind + " " + previewHash.slice(0, 16);
}

/** This is the only outbound content constructor. Platform defaults retain all mandatory gaps. */
function draft(kind: WorkshopKind, previewHash: string, uploads: Upload[]) {
  const media = uploads.map(({ view, renditionId }) => ({ role: view, renditionId }));
  return { kind, name: reviewDraftName(kind, previewHash),
    content: { truth: "pending", fields: { reviewPurpose: "edit.reference" }, media } };
}

function verifyDraft(row: Row, sent: ReturnType<typeof draft>, target: ReviewTarget) {
  const assetId = identifier(row.assetId, "asset"), draftId = identifier(row.draftId, "draft");
  const etag = identifier(row.etag, "etag");
  const hash = digest([sent.name, sent.kind, sent.content, etag]);
  check(row.kind === sent.kind && row.name === sent.name && row.hash === hash && row.status === "draft"
    && row.owner === target.actor && row.editor === target.actor && row.seq === 0 && row.revisionId === null
    && !("reviewId" in row) && isDeepStrictEqual(row.content, sent.content)
    && Array.isArray(row.gaps) && row.gaps.some(gap => gap?.code === "UNVERIFIED" && gap.key === "truth"),
  "REVIEW_DRAFT_MISMATCH", 409);
  return { assetId, draftId, etag, hash, status: "draft" as const, revisionId: null };
}

export type ReviewMapping = ReturnType<typeof verifyDraft> & { uploads: Upload[] };

export async function sendReview(target: ReviewTarget, kind: WorkshopKind, copies: ReviewCopy[], previewHash: string,
  authorize: () => string, prior?: ReviewMapping): Promise<ReviewMapping> {
  // Every operation re-checks the local rights record and live revision. Never generate a replacement key on timeout.
  const call = async (path: string, post?: { step: string; body: object }, image?: ReviewCopy) => {
    const token = authorize();
    const limit = image?.bytes ?? 4 * 1024 * 1024;
    try {
      const response = await fetch(target.endpoint + "/v1/" + path, {
        method: post ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(path === "me" ? 5000 : 30000),
        headers: { authorization: "Bearer " + token, ...(post ? {
          "content-type": "application/json", "idempotency-key": "edit.review." + previewHash + "." + post.step,
        } : {}) },
        body: post ? JSON.stringify(post.body) : undefined,
      });
      if (response.status !== (post ? 201 : 200)) {
        await response.body?.cancel();
        throw new WorkshopError("REVIEW_HTTP_" + response.status);
      }
      const type = response.headers.get("content-type")?.split(";")[0];
      check(type === (image ? "image/png" : "application/json") && response.body
        && Number(response.headers.get("content-length") ?? 0) <= limit, "REVIEW_BAD_RESPONSE");
      const parts: Buffer[] = [];
      let size = 0;
      for await (const bytes of response.body) {
        size += bytes.length;
        check(size <= limit, "REVIEW_RESPONSE_TOO_LARGE");
        parts.push(Buffer.from(bytes));
      }
      return Buffer.concat(parts);
    } catch (error) {
      if (error instanceof WorkshopError) throw error;
      throw new WorkshopError("REVIEW_TRANSPORT_UNVERIFIED", 503);
    }
  };
  const json = async (path: string, post?: { step: string; body: object }): Promise<Row> => {
    const bytes = await call(path, post);
    let result: unknown;
    try { result = JSON.parse(bytes.toString("utf8")); }
    catch { throw new WorkshopError("REVIEW_BAD_RESPONSE"); }
    check(result && typeof result === "object" && !Array.isArray(result), "REVIEW_BAD_RESPONSE");
    return result as Row;
  };
  const identity = async () => {
    const me = await json("me");
    check(me.role === "editor" && me.actor === target.actor && me.consumer === target.consumer
      && me.tenant === target.tenant && me.workspace === target.workspace && me.publicKey === target.publicKey
      && isDeepStrictEqual(me.purposes, [target.purpose]), "REVIEW_AUDIENCE_DENIED", 403);
  };

  if (prior) check(Array.isArray(prior.uploads) && prior.uploads.length === copies.length, "REVIEW_RECEIPT_CHANGED");
  const uploads: Upload[] = [];
  for (const [index, copy] of copies.entries()) {
    const { view, sha256, bytes, origin } = copy;
    let uploadId: string, saved: Row;
    await identity();
    if (prior) {
      const item = prior.uploads[index];
      check(item?.view === view && item.sha256 === sha256, "REVIEW_RECEIPT_CHANGED");
      uploadId = identifier(item.uploadId, "upload");
      saved = await json("media/" + identifier(item.renditionId, "media"));
      check(saved.renditionId === item.renditionId, "REVIEW_RECEIPT_CHANGED");
    } else {
      const opened = await json("uploads", { step: "open." + index, body: {
        name: view + ".png", source: "Edit review copy", origin, mime: "image/png", bytes, sha256,
      } });
      uploadId = identifier(opened.uploadId, "upload");
      await identity();
      saved = await json("uploads/" + uploadId + "/complete", {
        step: "complete." + index, body: { base64: copy.data.toString("base64") },
      });
    }
    const renditionId = identifier(saved.renditionId, "media");
    check(saved.sourceId === renditionId && saved.createdBy === target.actor && saved.role === "source"
      && saved.sha256 === sha256 && saved.bytes === bytes && saved.mime === "image/png"
      && saved.origin === origin && saved.synthetic === (origin === "illustration")
      && saved.source === "Edit review copy" && isDeepStrictEqual(saved.metadata, { name: view + ".png" })
      && !uploads.some(item => item.renditionId === renditionId || item.uploadId === uploadId), "REVIEW_UPLOAD_MISMATCH");
    const read = await call("media/" + renditionId + "/file", undefined, copy);
    check(read.length === bytes && sceneHash(read) === sha256, "REVIEW_MEDIA_MISMATCH");
    uploads.push({ view, sha256, uploadId, renditionId });
  }
  const sent = draft(kind, previewHash, uploads);
  await identity();
  const created = prior ?? verifyDraft(await json("assets", { step: "draft", body: sent }), sent, target);
  const current = verifyDraft(await json("assets/" + identifier(created.assetId, "asset")), sent, target);
  const result = { ...current, uploads };
  check(isDeepStrictEqual(result, { ...created, uploads }) && (!prior || isDeepStrictEqual(prior, result)),
    "REVIEW_DRAFT_CHANGED", 409);
  return result;
}
