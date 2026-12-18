/** Single-operator local workbench. The launcher alone selects the scope.
 * No remote resolver, credentials, browser-provided paths or model calls. */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  AssetWorkshop, WorkshopError, workshopIdentityFields, type WorkshopDraftInput, type WorkshopKind,
} from "../../packages/video-studio/src/asset-workshop.js";

type Row = Record<string, unknown>;
const kinds: WorkshopKind[] = ["character", "product", "scene"];
const purpose = "edit.reference";
const maxBody = 36 * 1024 * 1024;

function guard(ok: unknown, status = 400, code = "BOARD_INVALID"): asserts ok {
  if (!ok) throw new WorkshopError(code, status);
}

function keys(row: unknown, valid: string): asserts row is Row {
  const allowed = valid.split(" ");
  guard(row && typeof row === "object" && !Array.isArray(row) && Object.keys(row).every(k => k && allowed.includes(k)));
}

function bytes(encoded: unknown) {
  guard(typeof encoded === "string" && encoded.length > 0);
  const data = Buffer.from(encoded, "base64");
  guard(data.toString("base64") === encoded);
  return data;
}

function views(list: unknown): WorkshopDraftInput["views"] {
  guard(Array.isArray(list) && list.length <= 24);
  return list.map(row => {
    keys(row, "view data origin evidence");
    guard((row.origin === "photo" || row.origin === "generated") &&
      typeof row.view === "string" && typeof row.evidence === "string");
    return { view: row.view, origin: row.origin, evidence: row.evidence, data: bytes(row.data) };
  });
}

async function payload(req: IncomingMessage) {
  guard(req.headers["content-type"] === "application/json", 415);
  const size = Number(req.headers["content-length"]);
  guard(Number.isSafeInteger(size) && size > 0 && size <= maxBody, 413, "BOARD_SIZE");
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req) {
    received += chunk.length;
    guard(received <= size, 413, "BOARD_SIZE");
    chunks.push(chunk);
  }
  guard(received === size);
  let data: unknown;
  try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new WorkshopError("BOARD_INVALID", 400); }
  return data;
}

function actions(shop: AssetWorkshop, projectId: string, workspaceId: string) {
  const scope = { projectId, purpose };
  const candidates = () => shop.candidates(scope).filter(row => row.projectId === projectId);
  const published = () => kinds.flatMap(kind => shop.search({ ...scope, kind }));
  return (path: string, body: unknown) => {
    if (path === "/api/list") {
      keys(body, "");
      return { projectId, workspaceId, drafts: candidates(), revisions: published() };
    }
    if (path === "/api/similar") {
      keys(body, "kind data");
      guard(typeof body.kind === "string" && kinds.includes(body.kind as WorkshopKind));
      return shop.similar({ ...scope, kind: body.kind as WorkshopKind, data: bytes(body.data), limit: 50 });
    }
    if (path === "/api/preview") {
      keys(body, "draftId revisionId view");
      guard(typeof body.view === "string");
      if (body.draftId !== undefined) {
        guard(body.revisionId === undefined && typeof body.draftId === "string" &&
          candidates().some(row => row.draftId === body.draftId), 404);
        return shop.preview({ ...scope, draftId: body.draftId, view: body.view });
      }
      guard(typeof body.revisionId === "string");
      return shop.preview({ ...scope, revisionId: body.revisionId, view: body.view });
    }
    if (path === "/api/impacts") {
      keys(body, "revisionId");
      guard(typeof body.revisionId === "string" && published().some(row => row.revisionId === body.revisionId), 404);
      return shop.impacts({ revisionId: body.revisionId }).filter(row => row.projectId === projectId)
        .map(({ shotId, round, view }) => ({ shotId, round, view }));
    }
    if (path === "/api/draft") {
      keys(body, "kind name assetId fields truth requiredViews views previousRevisionId");
      guard(body.truth === "factual" || body.truth === "creative");
      guard(body.fields && typeof body.fields === "object" && !Array.isArray(body.fields));
      const fields = body.fields as Row;
      const variants = published().filter(row => row.projectId === projectId && row.kind === body.kind && row.assetId === body.assetId);
      const prior = variants.find(row => row.revisionId === body.previousRevisionId);
      guard(prior?.revisionId === body.previousRevisionId && !variants.some(row => row !== prior &&
        workshopIdentityFields[row.kind].every(key => fields[key] === row.fields[key])), 412, "WORKSHOP_VERSION_CONFLICT");
      guard(!prior?.expiresAt && !prior?.claims?.length, 403, "BOARD_RESTRICTED");
      // All metadata, identity fields, scope, hashes and media are revalidated in the workshop.
      const candidate = shop.draft({ ...body, ...scope, views: views(body.views) } as WorkshopDraftInput);
      guard(candidates().some(row => row.draftId === candidate.draftId), 409, "BOARD_STALE");
      return { draftId: candidate.draftId };
    }
    if (path === "/api/supplement" || path === "/api/replace" || path === "/api/publish") {
      keys(body, path === "/api/publish" ? "draftId reviewer note" : "draftId views");
      const candidate = candidates().find(row => row.draftId === body.draftId);
      guard(candidate, 404, "BOARD_STALE");
      const draftId = candidate.draftId;
      if (path === "/api/replace") {
        const replacements = views(body.views);
        guard(replacements.length === 1);
        const view = replacements[0]!;
        const original = candidate.views.find(item => item.view === view.view);
        guard(original && (original.origin === "photo" || original.origin === "generated"), 403, "BOARD_RESTRICTED");
        return { draftId: shop.replaceView({ draftId, view }).draftId };
      }
      if (path === "/api/supplement") {
        const additions = views(body.views);
        guard(additions.length > 0);
        return { draftId: shop.supplement({ draftId, views: additions }).draftId };
      }
      guard(typeof body.reviewer === "string" && typeof body.note === "string");
      const result = shop.publish({ draftId, reviewer: body.reviewer, note: body.note });
      return { revisionId: result.revisionId };
    }
    throw new WorkshopError("BOARD_NOT_FOUND", 404);
  };
}

export async function startAssetBoard(env: NodeJS.ProcessEnv, port = 0) {
  const { EDIT_ASSET_WORKSHOP_ROOT: root, EDIT_ASSET_TENANT_ID: tenantId, EDIT_ASSET_WORKSPACE_ID: workspaceId,
    EDIT_ASSET_PROJECT_ID: projectId, EDIT_ASSET_BOARD_KEY: key } = env;
  guard(root && tenantId && workspaceId && projectId, 400, "BOARD_SCOPE");
  guard(key && /^[A-Za-z0-9_-]{32,128}$/.test(key), 400, "BOARD_KEY");
  guard(Number.isInteger(port) && port >= 0 && port <= 65535, 400, "BOARD_PORT");
  const shop = new AssetWorkshop({ root, tenantId, workspaceId });
  shop.candidates({ projectId, purpose });
  const dispatch = actions(shop, projectId, workspaceId);
  const files = new Map<string, [string, Buffer]>();
  for (const [name, type] of [["html", "text/html"], ["css", "text/css"], ["js", "text/javascript"]] as const) {
    files.set(name === "html" ? "/" : "/asset-board." + name,
      [type, readFileSync(new URL("./asset-board." + name, import.meta.url))]);
  }
  const auth = Buffer.from("Bearer " + key);
  let host = "", pending = 0;
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    try {
      guard(req.socket.remoteAddress === "127.0.0.1" && host && req.headers.host === host, 403);
      const path = req.url ?? "";
      const file = files.get(path);
      if (req.method === "GET" && file) {
        res.writeHead(200, { "Content-Type": file[0] + "; charset=utf-8" }).end(file[1]);
        return;
      }
      guard(req.method === "POST" && path.startsWith("/api/"), 404);
      guard(req.headers.origin === "http://" + host &&
        (!req.headers["sec-fetch-site"] || req.headers["sec-fetch-site"] === "same-origin"), 403);
      const supplied = Buffer.from(req.headers.authorization ?? "");
      guard(supplied.length === auth.length && timingSafeEqual(supplied, auth), 401, "BOARD_AUTH");
      guard(pending < 3, 429, "BOARD_BUSY");
      pending++;
      try {
        const result = dispatch(path, await payload(req));
        if (Buffer.isBuffer(result)) {
          res.writeHead(200, { "Content-Type": result[0] === 255 ? "image/jpeg" : "image/png" }).end(result);
        } else {
          res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
        }
      } finally { pending--; }
    } catch (error) {
      const known = error instanceof WorkshopError;
      const media = error instanceof Error && /^(ASSET_MEDIA_|SCENE_)/.test(error.message);
      const code = known ? error.code : media ? "BOARD_IMAGE" : "BOARD_UNAVAILABLE";
      if (!res.headersSent) res.writeHead(known ? error.status : media ? 422 : 500, {
        "Content-Type": "application/json", Connection: "close",
      }).end(JSON.stringify({ code }));
      else res.destroy();
    }
  });
  server.maxConnections = 24;
  server.setTimeout(45_000);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") return reject(new WorkshopError("BOARD_BIND"));
      host = "127.0.0.1:" + address.port;
      resolve();
    });
  });
  return { origin: "http://" + host, server };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const { values } = parseArgs({ options: { port: { type: "string" }, help: { type: "boolean" } } });
    if (values.help) {
      console.log("asset-board [--port 0]  配置 EDIT_ASSET_WORKSHOP_ROOT、EDIT_ASSET_TENANT_ID、EDIT_ASSET_WORKSPACE_ID、EDIT_ASSET_PROJECT_ID。交互终端生成临时访问码，非交互进程需提供 EDIT_ASSET_BOARD_KEY。");
    } else {
      const generated = !process.env.EDIT_ASSET_BOARD_KEY && process.stderr.isTTY ? randomBytes(24).toString("base64url") : undefined;
      const { origin, server } = await startAssetBoard({ ...process.env,
        EDIT_ASSET_BOARD_KEY: generated ?? process.env.EDIT_ASSET_BOARD_KEY }, Number(values.port ?? "0"));
      console.log("WorkLoom Edit · 数字资产中心  " + origin);
      if (generated) process.stderr.write("仅供本机使用的临时访问码  " + generated + "\n");
      server.on("error", () => { console.error("BOARD_UNAVAILABLE"); server.close(); process.exitCode = 1; });
    }
  } catch (error) {
    console.error(error instanceof WorkshopError ? error.code : "BOARD_START_FAILED");
    process.exitCode = 1;
  }
}
