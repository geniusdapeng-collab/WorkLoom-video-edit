/** Read-only inventory queries and shot impact reports for the private G6 inbox. */
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  readSceneDraft, resolveScenePlan, sceneBoardPreview,
  type SceneInventory, type SceneInventoryReport,
} from "../../packages/video-studio/src/scene-archive.js";
import { inspectIpeInventory } from "../../packages/video-studio/src/scene-ipe.js";
import { sceneInbox } from "../../packages/video-studio/src/scene-handoff.js";
import { privateFile, sceneCheck, SceneArchiveError, sceneHash } from "../../packages/video-studio/src/scene-image.js";

const HELP = `scene-supply <操作> --root <G6 私有目录>
 plan   [--inventory inventory-<草稿>.json]   按空间、状态、机位列出复用与补采任务和 IPE 入口
 search [--inventory inventory-<草稿>.json] --space <空间> --state <状态> --camera <机位>
 check  [--inventory inventory-<草稿>.json]   复核每张库存图，含未选中的图
 diff   --revision <旧版> --sha256 <旧摘要> --next-revision <新版> --next-sha256 <新摘要>
只读操作。详见 docs/scene-supply.md`;

const limit = 4 * 1024 * 1024;
function requestFor(root: string) {
  const bytes = privateFile(root, "request.json", limit);
  const requestSha256 = sceneHash(bytes);
  try {
    const data = JSON.parse(bytes.toString("utf8"));
    const { tenantId, workspaceId, projectId, modelId, aspectRatio, shots } = data;
    sceneCheck(Array.isArray(shots) && shots.length > 0 && shots.length <= 1000, "SCENE_REQUEST_INVALID");
    const shotIds = shots.map(row => row.shotId as string);
    const spaces = shots.map(row => row.spaceId as string | undefined);
    return { spaces, project: { tenantId, workspaceId, projectId, modelId, aspectRatio, shotIds, requestSha256 } };
  } catch { throw new SceneArchiveError("SCENE_REQUEST_INVALID"); }
}
type View = SceneInventory["views"][number];
type Target = Pick<View, "spaceId" | "stateId" | "cameraId">;

function stateOf(draft: SceneInventory, target: Pick<Target, "spaceId" | "stateId">) {
  return draft.spaces.find(row => row.spaceId === target.spaceId && row.stateId === target.stateId);
}

/** A draft prompt is local text. Do not send a rejected asset or reuse its bytes. */
function fictionalPrompt(draft: SceneInventory, group: Target & { missing: string[] }) {
  const state = stateOf(draft, group);
  if (!group.missing.length || state?.truth !== "fictional") return undefined;
  const constraints = new Set<string>();
  for (const request of draft.shots) {
    if (!group.missing.includes(request.shotId) || !("safeRect" in request)) continue;
    if (request.safeRect) constraints.add("成图留白区域 [" + request.safeRect.join(",") + "] 内保持干净低对比");
  }
  const views = draft.views.filter(view => view.spaceId === group.spaceId && view.stateId === group.stateId
    && view.cameraId === group.cameraId && view.stateRevision === state.revision);
  for (const view of views) {
    for (const rect of view.protectedAreas ?? []) {
      constraints.add("原视图 " + view.viewId + " 的保护区 [" + rect.join(",") + "] 所在地标须完整可见，核对原坐标后构图");
    }
  }
  return [
    "仅为虚构环境设计一张静态空景图，禁止用作实景或地理事实依据",
    "场景设定「" + state.description + "」", "空间 " + group.spaceId + "，状态 " + group.stateId
      + "，机位 " + group.cameraId + "，画幅 " + draft.scope.aspectRatio,
    "保持地标相对位置、材质和光线方向一致，禁止水平翻转",
    ...(constraints.size ? ["矩形坐标按左上角横纵像素、宽、高表示", ...constraints] : []),
    "不画人物、文字、商标或水印，不拼接多幅画面",
  ].join("。") + "。";
}

function planFor(draft: SceneInventory, report: SceneInventoryReport) {
  type Group = Target & {
    truth: string; aspectRatio: string; selected: Record<string, string[]>; missing: string[]; optionalSkipped: string[];
  };
  const groups = new Map<string, Group>();
  const unassigned: string[] = [], noReference: string[] = [];
  draft.shots.forEach((request, index) => {
    if (request.need === "unassigned") return void unassigned.push(request.shotId);
    if (request.need === "none") return void noReference.push(request.shotId);
    const { spaceId, stateId, cameraId, shotId } = request;
    const key = JSON.stringify([spaceId, stateId, cameraId]);
    const group: Group = groups.get(key) ?? {
      spaceId, stateId, cameraId, truth: stateOf(draft, request)?.truth ?? "unknown",
      aspectRatio: draft.scope.aspectRatio, selected: Object.create(null), missing: [], optionalSkipped: [],
    };
    const row = report.shots[index]!;
    if (row.status === "selected" && row.viewId) (group.selected[row.viewId] ??= []).push(shotId);
    else if (row.status === "optional-skipped") group.optionalSkipped.push(shotId);
    else group.missing.push(shotId);
    groups.set(key, group);
  });
  return {
    ...report, noReference, unassigned,
    groups: [...groups.values()].map(group => ({
      ...group,
      action: !group.missing.length ? "stop"
        : group.truth === "verified-location" ? "obtain-verified-photo"
        : group.truth === "fictional" ? "obtain-fictional-view" : "define-state",
      // A suggestion cannot authorize a request or provide evidence for a real location.
      fictionalPrompt: fictionalPrompt(draft, group),
      generationRequiresSeparateAuthorization: group.missing.length > 0 && group.truth === "fictional",
      requirements: draft.shots.filter(row => group.missing.includes(row.shotId)),
    })),
    providerSubmissions: 0,
  };
}

function checkViews(root: string, draft: SceneInventory, now: number, filter?: Target) {
  const matched = draft.views.filter(row => !filter || (row.spaceId === filter.spaceId &&
    row.stateId === filter.stateId && row.cameraId === filter.cameraId));
  const candidates = [], rejected = [];
  for (const view of matched) {
    const { viewId, revision, spaceId, stateId, cameraId } = view;
    const state = stateOf(draft, view);
    try {
      sceneCheck(state, "SCENE_STATE_MISSING");
      const { jpeg, grant, crop } = sceneBoardPreview({ root, scope: draft.scope, state, view, now });
      candidates.push({ viewId, revision, spaceId, stateId, cameraId, truth: state.truth,
        origin: view.origin, crop, sourceSha256: view.sourceSha256, sha256: sceneHash(jpeg),
        bytes: jpeg.length, expiresAt: grant.expiresAt });
    } catch (error) {
      if (!(error instanceof SceneArchiveError)) throw error;
      rejected.push({ viewId, code: error.code });
    }
  }
  const finished = Date.now();
  sceneCheck(candidates.every(row => Date.parse(row.expiresAt) > finished), "SCENE_RIGHTS_EXPIRED");
  return { matched: matched.length, candidates, rejected, shotChecksRequired: true };
}

function run() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    root: { type: "string" }, help: { type: "boolean" }, inventory: { type: "string" },
    revision: { type: "string" }, sha256: { type: "string" },
    "next-revision": { type: "string" }, "next-sha256": { type: "string" },
    space: { type: "string" }, state: { type: "string" }, camera: { type: "string" },
  } });
  if (values.help) return HELP;
  const command = positionals[0];
  sceneCheck(values.root && command && positionals.length === 1 && ["plan", "search", "check", "diff"].includes(command),
    "SCENE_ARGUMENT_INVALID");
  const allowed = command === "diff" ? ["revision", "sha256", "next-revision", "next-sha256"]
    : command === "search" ? ["space", "state", "camera", "inventory"] : ["inventory"];
  sceneCheck(Object.keys(values).every(key => key === "root" || allowed.includes(key)), "SCENE_ARGUMENT_INVALID");
  const root = sceneInbox({ HR_SCENE_ARCHIVE_INBOX: values.root })!;
  const { project, spaces } = requestFor(root);
  const now = Date.now();
  const checkRequest = () => sceneCheck(sceneHash(privateFile(root, "request.json", limit)) === project.requestSha256,
    "SCENE_REQUEST_CHANGED");
  if (command === "diff") {
    const version = (revision?: string, sha256?: string) => {
      sceneCheck(revision && /^[1-9]\d*$/.test(revision) && Number.isSafeInteger(Number(revision))
        && sha256 && /^[0-9a-f]{64}$/.test(sha256), "SCENE_ARGUMENT_INVALID");
      const name = "scene-v" + revision + ".json";
      const plan = resolveScenePlan({ ...project, now, manifest: { path: join(root, name), sha256 } });
      const bytes = privateFile(root, name, limit);
      sceneCheck(sceneHash(bytes) === sha256, "SCENE_MANIFEST_CHANGED");
      // Read only metadata of the same validated, pinned archive, including optional gaps.
      const receipt = JSON.parse(bytes.toString("utf8"));
      sceneCheck(receipt.requestSha256 === project.requestSha256 && receipt.revision === Number(revision),
        "SCENE_REQUEST_CHANGED");
      return plan.shots.map(({ shotId, scene }, index) => {
        const row = receipt.shots[index];
        sceneCheck(!spaces[index] || !row.request.spaceId || spaces[index] === row.request.spaceId, "SCENE_SPACE_MISMATCH");
        return { shotId, viewId: scene?.viewId, bindingSha256: scene?.bindingSha256, sha256: scene?.sha256,
          requirementSha256: sceneHash(JSON.stringify([row.request, row.gap])) };
      });
    };
    const before = version(values.revision, values.sha256);
    const after = version(values["next-revision"], values["next-sha256"]);
    sceneCheck(Number(values.revision) < Number(values["next-revision"]), "SCENE_REVISION_INVALID");
    const affected = before.flatMap((previous, index) => {
      const next = after[index]!;
      if (previous.bindingSha256 === next.bindingSha256 && previous.requirementSha256 === next.requirementSha256) return [];
      return [{ shotId: previous.shotId, imageChanged: previous.sha256 !== next.sha256, previous, next }];
    });
    checkRequest();
    return { previousSha256: values.sha256, nextSha256: values["next-sha256"], affected,
      unchangedCount: before.length - affected.length, providerSubmissions: 0 };
  }

  const name = values.inventory ?? "inventory.json";
  sceneCheck(/^inventory(?:-[A-Za-z0-9_-]{1,100})?\.json$/.test(name), "SCENE_INVENTORY_NAME_INVALID");
  const inventory = { path: join(root, name), sha256: sceneHash(privateFile(root, name, limit)) };
  const input = { ...project, now, inventory };
  const draft = readSceneDraft(input);
  sceneCheck(draft.requestSha256 === project.requestSha256, "SCENE_REQUEST_CHANGED");
  sceneCheck(draft.shots.every((row, i) => !spaces[i] || !("spaceId" in row) || row.spaceId === spaces[i]),
    "SCENE_SPACE_MISMATCH");
  let result;
  if (command === "plan") {
    const { report, ipe } = inspectIpeInventory({ root, inventory: name });
    sceneCheck(ipe.requestSha256 === project.requestSha256 && ipe.inventorySha256 === inventory.sha256,
      "SCENE_SELECTION_CHANGED");
    result = { ...planFor(draft, report), ipe: {
      ...ipe, entrypoint: "scripts/tools/scene-ipe.mts", command: "needs", inventory: name,
      description: "先处理未分配和缺少场景状态的镜头，再按组复用项目图片或查找新图。仅明确虚构的空间可生图。本次查询不联网、不发单。",
    } };
    if (!report.ready) process.exitCode = 2;
  } else {
    let filter: Target | undefined;
    if (command === "search") {
      sceneCheck(values.space && values.state && values.camera, "SCENE_ARGUMENT_INVALID");
      filter = { spaceId: values.space, stateId: values.state, cameraId: values.camera };
    }
    result = checkViews(root, draft, now, filter);
    if (filter ? !result.candidates.length : result.rejected.length > 0) process.exitCode = 2;
  }
  checkRequest();
  sceneCheck(sceneHash(privateFile(root, name, limit)) === inventory.sha256, "SCENE_SELECTION_CHANGED");
  return { inventorySha256: inventory.sha256, requestSha256: project.requestSha256, ...result };
}
try {
  const output = run();
  console.log(typeof output === "string" ? output : JSON.stringify(output, null, 2));
} catch (error) {
  console.error(error instanceof SceneArchiveError ? error.code : "SCENE_IO_OR_ARGUMENT_INVALID");
  process.exitCode = 1;
}
