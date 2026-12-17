/** Offline project tool. No network, provider access or payment. Never print private paths. */
import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  handoffSceneArchive, sceneBibleInventory, inspectSceneInventory, lockSceneArchive, resolveScenePlan, SceneArchiveError, type SceneInventory,
} from "../../packages/video-studio/src/scene-archive.js";
import { privateFile, SCENE_IMAGE_MAX_BYTES, sceneCheck, sceneHash } from "../../packages/video-studio/src/scene-image.js";

const HELP = `scene-archive init|preview|lock|verify --root <私有目录> --project <项目镜头.json> [--scope <作用域.json>]
  init       [--bible <场景设定.json>] 从 shots 或 shotIds 建立待分配的 inventory.json，拒绝覆盖
  preview    [--inventory inventory-<草稿>.json] 检查库存与逐镜缺口，输出 selectionSha256
  lock       [--inventory inventory-<草稿>.json] --expect <selectionSha256> [--handoff] 重新核验后锁版
  verify     --revision <版本号> --sha256 <锁版摘要> [--handoff] 按项目回读
  fingerprint --root <私有目录> --file <相对名称> 计算本地原图摘要
详见 docs/scene-archive.md`;

function object(value: unknown): Record<string, unknown> {
  sceneCheck(value && typeof value === "object" && !Array.isArray(value), "SCENE_PROJECT_INVALID");
  return value as Record<string, unknown>;
}
function load(file: string) {
  const path = resolve(file);
  const bytes = privateFile(realpathSync(dirname(path)), basename(path), 4 * 1024 * 1024);
  try { return { data: JSON.parse(bytes.toString("utf8")) as unknown, sha256: sceneHash(bytes) }; }
  catch { throw new SceneArchiveError("SCENE_PROJECT_INVALID"); }
}
function projectInput(file: string, scopeFile?: string) {
  const { data: raw, sha256: requestSha256 } = load(file);
  const data = Array.isArray(raw) ? { shots: raw } : object(raw);
  const source = object("result" in data ? data.result : data);
  const scope = scopeFile ? object(load(scopeFile).data) : {};
  const read = (key: string) => {
    const candidate = scope[key] ?? source[key];
    sceneCheck(typeof candidate === "string" && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u.test(candidate)
      && (source[key] === undefined || candidate === source[key]), "SCENE_PROJECT_INVALID");
    return candidate;
  };
  const tenantId = read("tenantId"), workspaceId = read("workspaceId"), projectId = read("projectId");
  const aspectRatio = read("aspectRatio"), modelId = read("modelId");
  sceneCheck(modelId === "happywan" && /^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(aspectRatio), "SCENE_MODE_UNSUPPORTED");
  const rows = source.shots ?? source.shotIds;
  sceneCheck(Array.isArray(rows) && rows.length > 0 && rows.length <= 1000, "SCENE_SHOTS_MISMATCH");
  const shotIds = rows.map(row => {
    const card = typeof row === "string" ? { shotId: row } : object(row);
    const id = card.shotId ?? card.shot_id;
    sceneCheck(typeof id === "string" && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u.test(id)
      && (card.shot_id === undefined || card.shot_id === id), "SCENE_SHOT_INVALID");
    return id;
  });
  sceneCheck(new Set(shotIds).size === shotIds.length
    && (source.shotIds === undefined || JSON.stringify(shotIds) === JSON.stringify(source.shotIds)), "SCENE_SHOTS_MISMATCH");
  return { requestSha256, scope: { tenantId, workspaceId, projectId, aspectRatio, modelId } as const, shotIds };
}
function run() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    handoff: { type: "boolean" }, inventory: { type: "string" }, bible: { type: "string" },
    root: { type: "string" }, project: { type: "string" }, scope: { type: "string" }, file: { type: "string" },
    expect: { type: "string" }, revision: { type: "string" }, sha256: { type: "string" }, help: { type: "boolean" },
  } });
  const command = positionals[0];
  if (values.help) return HELP;
  sceneCheck(positionals.length === 1 && command && values.root, "SCENE_ARGUMENT_INVALID");
  sceneCheck(values.bible === undefined || (command === "init" && values.bible), "SCENE_ARGUMENT_INVALID");
  if (command === "init") mkdirSync(resolve(values.root), { recursive: true, mode: 0o700 });
  const root = realpathSync(resolve(values.root));
  sceneCheck(process.platform === "win32" || !(statSync(root).mode & 0o077), "SCENE_DIRECTORY_NOT_PRIVATE");
  if (values.handoff) {
    sceneCheck((command === "lock" || command === "verify") && !values.scope && values.project
      && resolve(values.project) === join(root, "request.json"), "SCENE_HANDOFF_INVALID");
  }
  if (command === "fingerprint") {
    sceneCheck(values.file, "SCENE_ARGUMENT_INVALID");
    const image = privateFile(root, values.file, SCENE_IMAGE_MAX_BYTES);
    return { sourceSha256: sceneHash(image), bytes: image.length };
  }
  sceneCheck(values.project, "SCENE_ARGUMENT_INVALID");
  const { scope, shotIds, requestSha256 } = projectInput(values.project, values.scope);
  sceneCheck(values.inventory === undefined || ((command === "preview" || command === "lock")
    && /^inventory-[A-Za-z0-9_-]{1,100}\.json$/.test(values.inventory)), "SCENE_INVENTORY_NAME_INVALID");
  const inventoryName = values.inventory ?? "inventory.json";
  const path = join(root, inventoryName);
  if (command === "init") {
    const draft: SceneInventory = {
      schemaVersion: "workloom.scene-inventory/v1", scope, revision: 1, requestSha256,
      spaces: values.bible ? sceneBibleInventory(privateFile(realpathSync(dirname(resolve(values.bible))),
        basename(values.bible), 4 * 1024 * 1024)) : [],
      views: [], shots: shotIds.map(shotId => ({ shotId, need: "unassigned" })),
    };
    writeFileSync(path, JSON.stringify(draft, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    return { initialized: true, shotIds };
  }
  if (command === "verify") {
    sceneCheck(values.revision && /^[1-9]\d*$/.test(values.revision) && values.sha256, "SCENE_ARGUMENT_INVALID");
    const manifest = { path: join(root, `scene-v${values.revision}.json`), sha256: values.sha256 };
    const plan = resolveScenePlan({ ...scope, shotIds, manifest });
    if (values.handoff) handoffSceneArchive({ ...scope, shotIds, manifest }, requestSha256);
    return { verified: true, handoff: Boolean(values.handoff), sha256: plan.sha256, shots: plan.shots.map(({ shotId, scene }) =>
      scene ? { shotId, viewId: scene.viewId, bindingSha256: scene.bindingSha256, sha256: scene.sha256 } : { shotId }) };
  }
  const inventory = { path, sha256: sceneHash(privateFile(root, inventoryName, 4 * 1024 * 1024)) };
  const input = { ...scope, shotIds, inventory, requestSha256 };
  if (command === "preview") {
    const report = inspectSceneInventory(input);
    if (!report.ready) process.exitCode = 2;
    return report;
  }
  sceneCheck(command === "lock" && values.expect && /^[a-f0-9]{64}$/.test(values.expect), "SCENE_ARGUMENT_INVALID");
  const locked = lockSceneArchive(input, values.expect);
  if (values.handoff) handoffSceneArchive({ ...scope, shotIds, manifest: locked }, requestSha256);
  return { locked: true, handoff: Boolean(values.handoff), revision: Number(/^scene-v(\d+)\.json$/.exec(basename(locked.path))?.[1]), sha256: locked.sha256 };
}

try {
  const output = run();
  console.log(typeof output === "string" ? output : JSON.stringify(output, null, 2));
} catch (error) {
  const code = error instanceof SceneArchiveError ? error.message
    : (error as NodeJS.ErrnoException).code === "EEXIST" ? "SCENE_ALREADY_EXISTS" : "SCENE_IO_OR_ARGUMENT_INVALID";
  console.error(code);
  process.exitCode = 1;
}
