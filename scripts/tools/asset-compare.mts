/** Trusted metadata comparison. Neither source supplies inputs to the other. */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AssetWorkshop, WorkshopError, type WorkshopKind } from "../../packages/video-studio/src/asset-workshop.js";
import { EditAssetSupply } from "../../packages/video-studio/src/asset-supply.js";

const allowed: Record<WorkshopKind, string[]> = {
  character: ["roleId", "lookId", "setId"],
  product: ["skuId", "packId", "variantId"],
  scene: ["spaceId", "stateId", "viewId"],
};
const keys = ["projectId", "purpose", "kind", "truth", "view", "fields", "includeTeam"];
const identifier = (s: unknown): s is string => typeof s === "string"
  && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,159}$/u.test(s) && !["__proto__", "constructor", "prototype"].includes(s);
function object(raw: unknown): asserts raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Object.getPrototypeOf(raw) !== Object.prototype) throw new WorkshopError("COMPARE_INVALID");
}
function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new WorkshopError("MISSING_" + name);
  return value;
}
function parse(raw: unknown) {
  object(raw);
  const { projectId, purpose, kind, truth, view, fields, includeTeam = false } = raw;
  if (Object.keys(raw).some(k => !keys.includes(k)) || !identifier(projectId) || purpose !== "edit.reference"
    || (kind !== "character" && kind !== "product" && kind !== "scene")
    || (truth !== "factual" && truth !== "creative") || !identifier(view) || typeof includeTeam !== "boolean") {
    throw new WorkshopError("COMPARE_INVALID");
  }
  if (process.env.EDIT_ASSET_PROJECT_ID !== undefined && required("EDIT_ASSET_PROJECT_ID") !== projectId)
    throw new WorkshopError("WORKSHOP_PROJECT_MISMATCH", 403);
  object(fields);
  const filters: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed[kind].includes(key) || typeof value !== "string" || !value || value.trim() !== value || value.length > 250
      || /[\p{C}\p{Zl}\p{Zp}\/\\]/u.test(value)) throw new WorkshopError("COMPARE_FIELD");
    filters[key] = value;
  }
  if (!Object.keys(filters).length) throw new WorkshopError("COMPARE_FIELD");
  const query = { projectId, purpose, kind, truth, fields: filters } as const;
  return { query, view: view === "three-quarter" ? "threeQuarter" : view, includeTeam };
}

type Candidate = { source: "local" | "assets"; assetId: string; revisionId: string; name: string; view: string; sha256: string };
type Team = { status: "ready"; bounded: boolean; items: Candidate[] }
  | { status: "disabled" | "unconfigured" | "pending" }
  | { status: "error"; code: string };
type Snapshot = { event: "local" | "waiting" | "complete"; local: Candidate[]; team: Team };
const credentials = ["ASSETS_URL", "ASSETS_TOKEN", "ASSETS_PUBLIC_KEY", "ASSETS_ACTOR", "ASSETS_CONSUMER"];

async function searchTeam(scope: { tenantId: string; workspaceId: string }, request: ReturnType<typeof parse>): Promise<Team> {
  try {
    const client = new EditAssetSupply({ ...scope, endpoint: required("ASSETS_URL"), token: required("ASSETS_TOKEN"),
      publicKey: required("ASSETS_PUBLIC_KEY"), actor: required("ASSETS_ACTOR"), consumer: required("ASSETS_CONSUMER") });
    const { eligible, bounded } = await client.search({ ...scope, ...request.query, view: request.view });
    const items = eligible.map(({ assetId, revisionId, name, sha256 }): Candidate => {
      if (!identifier(assetId) || !identifier(revisionId) || typeof name !== "string" || !name.trim() || name.length > 512
        || /[\p{C}\p{Zl}\p{Zp}]/u.test(name) || typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256))
        throw new Error("ASSET_SUPPLY_RESPONSE");
      return { source: "assets", assetId, revisionId, name, view: request.view, sha256 };
    });
    return { status: "ready", bounded, items };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return { status: "error", code: /^ASSET_SUPPLY_[A-Z0-9_]{1,60}$/.test(message) ? message : "ASSET_SUPPLY_INVALID" };
  }
}

export async function compareAssets(raw: unknown, emit: (row: Snapshot) => void): Promise<Snapshot> {
  const request = parse(raw);
  const scope = { tenantId: required("EDIT_ASSET_TENANT_ID"), workspaceId: required("EDIT_ASSET_WORKSPACE_ID") };
  const workshop = new AssetWorkshop({ ...scope, root: required("EDIT_ASSET_WORKSHOP_ROOT") });
  const local = workshop.search(request.query).flatMap(({ assetId, revisionId, name, views }): Candidate[] => {
    const view = views.find(v => v.view === request.view);
    return view ? [{ source: "local", assetId, revisionId, name, view: request.view, sha256: view.sha256 }] : [];
  });
  const finish = (team: Team): Snapshot => {
    const snapshot: Snapshot = { event: "complete", local, team };
    emit(snapshot);
    return snapshot;
  };
  if (!request.includeTeam) return finish({ status: "disabled" });
  if (credentials.some(name => !process.env[name]?.trim())) return finish({ status: "unconfigured" });
  emit({ event: "local", local, team: { status: "pending" } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const warning = new Promise<null>(done => { timer = setTimeout(() => done(null), 3000); });
  try {
    const pending = searchTeam(scope, request);
    const result = await Promise.race([warning, pending]);
    if (result !== null) return finish(result);
    emit({ event: "waiting", local, team: { status: "pending" } });
    return finish(await pending);
  } finally { clearTimeout(timer); }
}

function readRequest(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 65536) throw new WorkshopError("COMPARE_INPUT_SIZE");
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) throw new WorkshopError("COMPARE_INPUT_CHANGED");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } finally { closeSync(fd); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { input: { type: "string" }, help: { type: "boolean" } } });
    if (values.help) console.log("asset:compare --input request.json");
    else {
      if (!values.input) throw new WorkshopError("COMPARE_INPUT_REQUIRED");
      const result = await compareAssets(readRequest(values.input), row => console.log(JSON.stringify(row)));
      if (result.team.status === "error" || result.team.status === "unconfigured") process.exitCode = 2;
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: error instanceof WorkshopError ? error.code : "COMPARE_INVALID" }));
    process.exitCode = 1;
  }
}
