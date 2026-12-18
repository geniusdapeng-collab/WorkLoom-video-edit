#!/usr/bin/env node
/** Authenticated single-submit Studio entry and same-receipt Film continuation. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { continueNativeFilm, FilmContinuationError, readFilmContinuation } from "./lib/codex-video-film.mjs";
import { HAPPY_WAN_NEXT, HAPPY_WAN_REQUIRED, requiresHappyWanService } from "./lib/codex-video-route.mjs";
import { verifyA1Restart } from "./lib/preproduction-a1-restart.mjs";
import { checkpointDiagnosis } from "./lib/preproduction-checkpoint.mjs";
import { fileURLToPath } from "node:url";
import { parseEditLoopbackApi, WorkflowError, withVerifiedEditService } from "./lib/edit-service-session.mjs";
import { latestProjectRun, preproductionMetrics, readServiceProgress, requireRenderSigning, serviceFilmContinuation } from "./lib/service-film-workflow.mjs";
import { normalizeExplicitBriefDuration, normalizePrdProductionProfile } from "../../packages/video-studio/src/prd-authority.ts";

const PRODUCT = "workloom-ai-video-edit";
const SCHEMA = "workloom.codex-video-workflow/v1";
const GUIDE = "docs/ai-video-workbench-guide.md";
const START = "video.studio.start";
const STATUS = "video.studio.status";
const ARCHIVE = "video.studio.archive";
const RESUME_PROMPTS = "--resume-preproduction";
const RESTART = "--restart-preproduction";
const RECONCILE_PROMPTS = "--reconcile-preproduction";
const A1_FLAGS = ["--a1-budget-journal", "--a1-budget-scope", "--a1-approved-micro-cny"];
const CHECKPOINT_FLAGS = [RESUME_PROMPTS, RESTART, RECONCILE_PROMPTS];
const RECONCILE_ONLY = "--continue --reconcile-preproduction --receipt <原回执> 仅核验并补交已登记的营销片续办结果，不再次调用模型。";
const CHECKPOINT_NEXT = [
  "先核对原工作单的运行编号、轮次、授权和剩余额度。普通 --continue 不重做前期。",
  "--continue --resume-preproduction --receipt <原回执> 按同轮断点接续营销片 G2、G3、G4、G6、G7 或叙事片 G6。服务复核原件、审核、租约与任务权限后才执行。",
  "--continue --restart-preproduction --receipt <原回执> 仅在另有明确重做指令且已核算费用时使用。此操作会从头重做前期，可能重新计费。",
];
const RECONCILE = ["--status --receipt <原回执>", "核对原项目、轮次、接续回执和用量。上次结果不明时只查原单，禁止换回执、重开或重投。"];
const PRODUCTION_SHOTS = "video.production.shots";
const ROOT = resolve(import.meta.dirname, "../..");
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const shortText = ["title", "product", "category", "audience", "platform", "aspectRatio", "aspect_ratio", "description", "tone", "purpose",
  "visualStyle", "scene", "location"];
const briefFields = new Set([...shortText, "duration", "brand", "productionRequirements", "requirements", "character", "characters",
  "segmentContract", "account", "accountId", "voice", "sound", "audio", "dialogue", "constraints", "references", "assets",
  "productId", "scenePolicy", "language", "style", "targetAudience", "specialRequirements", "videoModelId"]);
const USAGE = [
  "node --import tsx scripts/tools/codex-video-workflow.mjs --intent '<用户原话>' [--brief <JSON文件>] [--route auto|narrative|marketing]",
  "Studio 要求补选片型时，保留原回执，用新回执指定 --route，勿修改创作原文。",
  "同一命令加 --execute --api http://127.0.0.1:PORT --receipt <私有目录中的绝对回执路径>",
  "node --import tsx scripts/tools/codex-video-workflow.mjs --status --receipt <同一回执绝对路径>",
  "node --import tsx scripts/tools/codex-video-workflow.mjs --continue --receipt <同一回执绝对路径> [--cover-plan <同目录设计稿绝对路径> [--cover-title-layer <同目录透明PNG绝对路径>]]",
  ...CHECKPOINT_NEXT,
  "仅首次营销 A1 原文语义退修且无阶段输出时，在上述明确重做命令附加 --a1-budget-journal <原账本绝对路径> --a1-budget-scope <原范围绝对路径> --a1-approved-micro-cny <原批准微元>。须核对原工作单、授权及网关。",
  RECONCILE_ONLY,
  "--continue --service-post --receipt <原回执> 只核对当前服务全部原片并执行本机后期。",
  "HappyWan 须明确 brief.videoModelId=happywan、480p/24fps 及完整 productionRequirements。无人用 character=none，不带清单摘要。真人出镜须提供本次 constraints.portraitReuseSha256，点名时用角色 ID，未点名时可省略 character，由 Studio 核验默认角色与清单。渲染走正式服务。",
].join("\n");

function check(condition, code) { if (!condition) throw new WorkflowError(code); }
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validId = value => typeof value === "string" && idPattern.test(value) && !value.includes("..");
const sha256 = value => createHash("sha256").update(value).digest("hex");
const envelope = (state, fields = {}) => ({ schemaVersion: SCHEMA, productId: PRODUCT, state, delivered: false, ...fields });

function parseArgs(argv) {
  if (argv.length === 1 && argv[0] === "--help") return { help: true };
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    check(["--intent", "--route", "--brief", "--api", "--receipt", "--execute", "--status", "--continue", "--service-post", "--cover-plan", "--cover-title-layer", ...CHECKPOINT_FLAGS, ...A1_FLAGS]
      .includes(flag) && !Object.hasOwn(args, flag), "ARGUMENTS_INVALID");
    if (["--execute", "--status", "--continue", "--service-post", ...CHECKPOINT_FLAGS].includes(flag)) args[flag] = true;
    else {
      const value = argv[++i];
      check(typeof value === "string" && value.trim() && (flag === "--intent" || !value.startsWith("--")), "ARGUMENTS_INVALID");
      args[flag] = value;
    }
  }
  check((!args["--service-post"] || args["--continue"]) && (!args["--cover-plan"] || args["--continue"]) && (!args["--cover-title-layer"] || args["--cover-plan"]), "ARGUMENTS_INVALID");
  const checkpoints = CHECKPOINT_FLAGS.filter(flag => args[flag]);
  if (checkpoints.length) {
    check(args["--continue"] && checkpoints.length === 1
      && !args["--service-post"] && !args["--cover-plan"], "ARGUMENTS_INVALID");
  }
  if (A1_FLAGS.some(flag => args[flag])) {
    const [journal, scopePath, amount] = A1_FLAGS.map(flag => args[flag]);
    check(args[RESTART] && journal && scopePath && isAbsolute(journal) && isAbsolute(scopePath)
      && journal !== scopePath && /^[1-9]\d*$/u.test(amount) && Number.isSafeInteger(Number(amount)), "ARGUMENTS_INVALID");
    args.a1 = { journal, scopePath, approvedMicroCny: Number(amount) };
  }
  if (args["--route"]) {
    check(!args["--status"] && !args["--continue"] && ["auto", "narrative", "marketing"].includes(args["--route"]), "ARGUMENTS_INVALID");
  }
  if (args["--api"]) {
    args["--api"] = parseEditLoopbackApi(args["--api"]);
  }
  if (args["--status"] || args["--continue"]) {
    check(!(args["--status"] && args["--continue"]) && !args["--execute"] && !args["--intent"]
      && !args["--brief"] && args["--receipt"], "ARGUMENTS_INVALID");
  } else {
    check(args["--intent"] && (!args["--execute"] || args["--api"] && args["--receipt"]), "ARGUMENTS_INVALID");
    check(args["--execute"] || !args["--receipt"], "ARGUMENTS_INVALID");
  }
  return args;
}

function readJsonFile(path, maxBytes, code, privateFile = false) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= maxBytes, code);
    if (privateFile) check((stat.mode & 0o077) === 0 && stat.uid === process.getuid?.(), code);
    const bytes = readFileSync(fd);
    check(bytes.length <= maxBytes, code);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { throw new WorkflowError(code); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function explicitSeconds(intent) {
  const text = intent.normalize("NFKC").replaceAll("半分钟", "0.5分钟");
  const number = String.raw`(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]+)`;
  const unit = String.raw`(?:秒(?:钟)?|seconds?\b|secs?\b|s\b|分钟|minutes?\b|mins?\b)`;
  const part = `${number}\\s*(?:${unit})?`;
  const range = new RegExp(`${part}\\s*(?:[-–—~～/]|至|到|或|\\bto\\b|\\bor\\b)\\s*${number}\\s*${unit}`, "iu");
  const compound = new RegExp(`${number}\\s*(?:分钟|分)\\s*${number}\\s*秒`, "u");
  const approximate = new RegExp(`(?:约|大概|大约|至少|至多|不超过|最多|少于|\\babout\\b|\\bat least\\b|\\bup to\\b)\\s*${number}\\s*${unit}|${number}\\s*${unit}\\s*(?:左右|以内|以上|以下)`, "iu");
  check(!range.test(text) && !compound.test(text) && !approximate.test(text), "DURATION_AMBIGUOUS");
  const matches = [...text.matchAll(new RegExp(`(?<![A-Za-z0-9_.])([-+]?${number})\\s*(${unit})`, "giu"))];
  const digits = "零一二三四五六七八九";
  const chinaNumber = raw => {
    const words = raw.replaceAll("〇", "零").replaceAll("两", "二");
    if (words.length === 1) return digits.indexOf(words);
    const tens = /^(?:([一二三四五六七八九])?十([一二三四五六七八九])?)$/u.exec(words);
    if (tens) return (tens[1] ? digits.indexOf(tens[1]) : 1) * 10 + (tens[2] ? digits.indexOf(tens[2]) : 0);
    const hundred = /^一百(?:(零[一二三四五六七八九])|([一二三四五六七八九])十([一二三四五六七八九])?)?$/u.exec(words);
    if (hundred) return 100 + (hundred[1] ? digits.indexOf(hundred[1][1])
      : hundred[2] ? digits.indexOf(hundred[2]) * 10 + (hundred[3] ? digits.indexOf(hundred[3]) : 0) : 0);
    throw new WorkflowError("DURATION_AMBIGUOUS");
  };
  const values = new Set(matches.map(([whole, raw, units]) => {
    const value = /^[+-]?\d/u.test(raw) ? Number(raw) : chinaNumber(raw);
    const seconds = value * (/^(?:分钟|min)/iu.test(units) ? 60 : 1);
    check(whole[0] !== "+" && Number.isFinite(seconds) && seconds >= 5 && seconds <= 180, "DURATION_INVALID");
    return seconds;
  }));
  check(values.size <= 1, "DURATION_AMBIGUOUS");
  return values.values().next().value;
}

function requireHappyWanSource(intent, brief) {
  // Preserve omission so Studio can resolve the raw intent or registry default.
  // In either case it must verify the selected actor against this exact manifest.
  const code = "HAPPYWAN_TEXT_ONLY_REQUIRED";
  const noCast = typeof brief.character === "string" && /^(?:none|无|无人|无人物|无角色)$/iu.test(brief.character.trim());
  const pin = brief.constraints?.portraitReuseSha256;
  if (noCast) check(pin === undefined, "HAPPYWAN_PORTRAIT_CONFLICT");
  else check((!Object.hasOwn(brief, "character") || validId(brief.character))
    && typeof pin === "string" && digestPattern.test(pin), code);
  check(brief.characters === undefined || Array.isArray(brief.characters) && brief.characters.length === 0, code);
  const mediaKey = /^(?:media|references?|assets?|reference(?:image|video|audio)(?:s|urls?)?|portrait(?:s|path|url)?|(?:first|last)frame(?:url|path)?)$/iu;
  const inspect = value => {
    if (typeof value === "string") check(!/(?:asset|image):\/\/|data:(?:image|audio|video)\//iu.test(value), code);
    else if (Array.isArray(value)) value.forEach(inspect);
    else if (object(value)) for (const [key, item] of Object.entries(value)) {
      if (mediaKey.test(key.replaceAll(/[_-]/gu, ""))) check(Array.isArray(item) && item.length === 0, code);
      inspect(item);
    }
  };
  inspect(intent);
  inspect(brief);
}

export function buildStudioInput(intent, brief = {}) {
  check(typeof intent === "string" && intent.trim() && intent.length <= 2000 && !/[\0]/u.test(intent), "INTENT_INVALID");
  check(object(brief) && Buffer.byteLength(JSON.stringify(brief)) <= 64 * 1024
    && Object.keys(brief).every(key => briefFields.has(key)), "BRIEF_INVALID");
  const inspect = (value, depth = 0) => {
    check(depth <= 12, "BRIEF_INVALID");
    if (typeof value === "string") check(!value.includes("\0"), "BRIEF_INVALID");
    else if (Array.isArray(value)) { check(value.length <= 1000, "BRIEF_INVALID"); value.forEach(item => inspect(item, depth + 1)); }
    else if (object(value)) for (const [key, item] of Object.entries(value)) {
      check(!["__proto__", "constructor", "prototype"].includes(key), "BRIEF_INVALID"); inspect(item, depth + 1);
    }
    else check(value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value), "BRIEF_INVALID");
  };
  inspect(brief);
  const happyWan = brief.videoModelId === "happywan";
  check(!Object.hasOwn(brief, "videoModelId") || happyWan, "BRIEF_INVALID");
  check(happyWan || !requiresHappyWanService({ intent, brief }), "HAPPYWAN_EXPLICIT_MODEL_REQUIRED");
  for (const key of shortText) {
    if (Object.hasOwn(brief, key)) check(typeof brief[key] === "string" && brief[key].trim() && brief[key].length <= 16_384 && !brief[key].includes("\0"), "BRIEF_INVALID");
  }
  // Compare text aliases only. Keep the original brief, including legacy style objects, intact for G1.
  if (typeof brief.style === "string" && typeof brief.visualStyle === "string") {
    check(brief.style.trim().normalize("NFKC") === brief.visualStyle.trim().normalize("NFKC"), "VISUAL_STYLE_CONFLICT");
  }
  if (Object.hasOwn(brief, "brand")) check(object(brief.brand)
    && typeof brief.brand.name === "string" && brief.brand.name.trim() && brief.brand.name.length <= 200 && !brief.brand.name.includes("\0"), "BRIEF_INVALID");
  if (Object.hasOwn(brief, "productionRequirements")) {
    const requirements = brief.productionRequirements;
    check(object(requirements) && typeof requirements.resolution === "string" && typeof requirements.subtitleMode === "string", "BRIEF_INVALID");
  }
  let briefSeconds;
  try {
    check(!Object.hasOwn(brief, "duration") || brief.duration !== null, "BRIEF_INVALID");
    briefSeconds = normalizeExplicitBriefDuration(brief.duration);
    normalizePrdProductionProfile({ brief });
  } catch { throw new WorkflowError(happyWan ? "HAPPYWAN_PROFILE_INVALID" : "BRIEF_INVALID"); }
  if (happyWan) {
    const { nativeAudio } = brief.productionRequirements;
    check(brief.audio === undefined || brief.audio === nativeAudio, "HAPPYWAN_PROFILE_INVALID");
    requireHappyWanSource(intent, brief);
    // G6 consumes brief.audio while the delivery contract consumes productionRequirements.nativeAudio.
    brief = { ...brief, audio: nativeAudio };
  }
  // A complete brief can contain per-scene timings, dialogue timings or product facts.
  // Only a stated total overrides that explicit header; never reinterpret every number as a new target.
  const durationText = intent.normalize("NFKC");
  const totals = [...durationText.matchAll(/(?:总时长|目标时长|视频时长|全片时长|total\s+duration)\s*[:：为是]?\s*([^\n，,。;；]{1,30})/giu)];
  const fullClip = [...durationText.matchAll(/(?:制作|生成|拍摄|做|拍)\s*(?:一[条支个部])?\s*((?:(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]+)\s*(?:秒钟?|seconds?\b|secs?\b|s\b|分钟|minutes?\b|mins?\b)|半分钟))\s*(?:的)?[^\n，,。;；\d]{0,12}?(?:广告|短片|视频|宣传片)/giu)];
  const targetExpressions = [...totals.map(match => match[1]), ...fullClip.map(match => match[0])];
  const timings = [...durationText.matchAll(/(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百]+)\s*(?:秒钟?|seconds?\b|secs?\b|s\b|分钟|minutes?\b|mins?\b)/giu)];
  const onlyLocalTimings = timings.length > 0 && timings.every(match => /(?:开场|片头|开头|主体|中间|结尾|片尾|末尾|首镜|末镜|最后|最初|前|后|第[^\n，,。;；]{0,6}镜头?|镜头[^\n，,。;；]{0,6})\s*(?:保持|持续|展示)?\s*[:：]?\s*(?:约|大约)?\s*$/u.test(durationText.slice(Math.max(0, match.index - 16), match.index)));
  const rawSeconds = targetExpressions.length ? explicitSeconds(targetExpressions.join(" ")) : onlyLocalTimings ? undefined : explicitSeconds(intent);
  check(rawSeconds === undefined || briefSeconds === undefined || rawSeconds === briefSeconds, "DURATION_CONFLICT");
  const duration = rawSeconds ?? briefSeconds;
  check(duration !== undefined, "DURATION_REQUIRED");
  return { intent, route: "auto", metadata: { brief: { ...brief, duration } } };
}

function studioInput(intent, briefPath) {
  return buildStudioInput(intent, briefPath ? readJsonFile(briefPath, 64 * 1024, "BRIEF_INVALID") : {});
}

function privateReceiptPath(path) {
  check(isAbsolute(path) && resolve(path) === path, "RECEIPT_PATH_INVALID");
  let dir;
  try { dir = lstatSync(dirname(path)); } catch { throw new WorkflowError("RECEIPT_DIRECTORY_REQUIRED"); }
  check(dir.isDirectory() && (dir.mode & 0o077) === 0 && dir.uid === process.getuid?.(), "RECEIPT_DIRECTORY_NOT_PRIVATE");
  return path;
}

function writeExclusive(path, payload) {
  let fd;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(fd, JSON.stringify(payload) + "\n");
    fsyncSync(fd);
  } catch (error) { throw new WorkflowError(error.code === "EEXIST" ? "RECEIPT_EXISTS" : "RECEIPT_WRITE_FAILED"); }
  finally { if (fd !== undefined) closeSync(fd); }
}

function syncReceiptDirectory(path) {
  const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function commitReceipt(path, receipt) {
  const next = `${path}.${randomUUID()}.pending`;
  try { writeExclusive(next, receipt); renameSync(next, path); syncReceiptDirectory(path); }
  catch { throw new WorkflowError("RECEIPT_WRITE_FAILED"); }
  finally { rmSync(next, { force: true }); }
}

function memberToken() {
  const token = process.env.WORKLOOM_ACCESS_TOKEN;
  check(typeof token === "string" && /^[A-Za-z0-9._~+\/=-]{16,8192}$/.test(token)
    || !token && /^[a-f0-9]{64}$/.test(process.env.WORKLOOM_DESKTOP_LOGIN_KEY ?? ""), "MEMBER_TOKEN_REQUIRED");
  return token;
}

function launchIdentity(data) {
  check(object(data), "STUDIO_RESPONSE_INVALID");
  if (data.kind === "clarify") {
    const missing = Array.isArray(data.missing) ? data.missing.filter(item => ["route", "product"].includes(item)) : [];
    return { state: "clarify", missing, next: ["按 Studio 正式分流补齐片型或商品。核对本次回执后另行提交明确的新输入。"] };
  }
  check(data.kind === "routed" && validId(data.projectId), "STUDIO_RESPONSE_INVALID");
  if (data.pipeline === "explainer") {
    check(data.runId === null && validId(data.shotbookId), "STUDIO_RESPONSE_INVALID");
    return { state: "explainer_handoff", projectId: data.projectId, pipeline: data.pipeline, shotbookId: data.shotbookId,
      next: ["video.explainer.saveScript", "video.explainer.shotbook", "video.explainer.submit", "video.explainer.finalize"] };
  }
  check(["narrative", "marketing"].includes(data.pipeline) && validId(data.runId), "STUDIO_RESPONSE_INVALID");
  return { state: "studio_started", projectId: data.projectId, runId: data.runId, pipeline: data.pipeline, next: [STATUS, ARCHIVE] };
}

async function launch(args) {
  const input = studioInput(args["--intent"], args["--brief"]);
  if (args["--route"]) input.route = args["--route"];
  const request = JSON.stringify(input), requestSha256 = sha256(request);
  const durationSeconds = input.metadata.brief.duration;
  const configuredToken = process.env.WORKLOOM_ACCESS_TOKEN;
  check(!configuredToken || configuredToken.length < 16 || !request.includes(configuredToken), "CREDENTIAL_IN_INPUT");
  if (!args["--execute"]) return envelope("plan", { previewOnly: true, requestSha256, durationSeconds, officialEntry: START, input });
  const token = memberToken(), api = args["--api"], path = privateReceiptPath(args["--receipt"]);
  const happyWan = input.metadata.brief.videoModelId === "happywan";
  const marker = envelope("start_unknown", { api, requestSha256, durationSeconds, ...(happyWan ? { videoModelId: "happywan" } : {}),
    next: ["从正式 Studio 项目列表和归档核对是否已有登记。禁止因缺回执而重复提交。"] });
  return withVerifiedEditService(api, token, async (call, service) => {
    if (happyWan) requireRenderSigning(service);
    if (happyWan) check(service.videoStudio?.deferRender === true, "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
    const configuredStudio = process.env.WORKLOOM_EDIT_STUDIO_ROOT;
    if (configuredStudio !== undefined) {
      let info;
      try { info = lstatSync(configuredStudio); } catch { throw new WorkflowError("EDIT_STUDIO_ROOT_INVALID"); }
      const rel = relative(ROOT, configuredStudio);
      check(isAbsolute(configuredStudio) && resolve(configuredStudio) === configuredStudio && realpathSync(configuredStudio) === configuredStudio && info.isDirectory()
        && !info.isSymbolicLink() && (info.mode & 0o777) === 0o700 && info.uid === process.getuid?.()
        && (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)), "EDIT_STUDIO_ROOT_INVALID");
      check(service.videoStudio?.deferRender === true && service.videoStudio.workDirSha256 === sha256(configuredStudio),
        "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
    }
    writeExclusive(path, marker);
    syncReceiptDirectory(path);
    let outcome;
    try {
      outcome = launchIdentity(await call(START, input));
      check(!token || !JSON.stringify(outcome).includes(token), "STUDIO_RESPONSE_INVALID");
    }
    catch (error) {
      const unknown = { ...marker, errorCode: error.code ?? "STUDIO_RESPONSE_UNKNOWN" };
      try { commitReceipt(path, unknown); } catch { /* The durable marker still prevents replay. */ }
      return unknown;
    }
    const receipt = { ...marker, ...outcome };
    try { commitReceipt(path, receipt); }
    catch { return { ...receipt, state: "receipt_persistence_failed", next: ["凭已返回的项目和运行 ID 核对 Studio，禁止重复提交。"] }; }
    return receipt;
  });
}

function matchingArchiveRecord(archive, receipt) {
  if (!object(archive) || archive.projectId !== receipt.projectId || archive.archiveExists !== true || !Array.isArray(archive.stages)) return null;
  let current = null;
  for (const row of archive.stages) {
    if (row?.stageId === "preproduction" && Number.isSafeInteger(row.attempt) && row.attempt > 0 && (!current || row.attempt >= current.attempt)) current = row;
  }
  if (!current || current.status !== "done" || current.runId !== receipt.runId || archive.pendingApprovalId
      || current.outputRef !== `stages/preproduction/attempt-${current.attempt}.output.json`
      || typeof current.outputSha256 !== "string" || !digestPattern.test(current.outputSha256)) return null;
  return { attempt: current.attempt, outputRef: current.outputRef, outputSha256: current.outputSha256 };
}

function checkpointSidecar(path, attempt) {
  // One shared fence for both actions, even when a producer reused the run ID.
  return path + ".preproduction-" + attempt + ".json";
}

// A rejection can supersede a previous rejection without changing
// runId or attempt. Use only the authenticated archive, never a CLI digest.
function checkpointSource(result, archive) {
  const { projectId, runId, currentAttempt: attempt } = result;
  const { manifest } = archive;
  const stage = archive.stages.find(row => row?.stageId === "preproduction" && row.attempt === attempt);
  if (result.studioStatus !== "failed" || manifest?.schemaVersion !== "production-archive/v1"
    || manifest.projectId !== projectId || manifest.pipelineKind !== result.pipeline || manifest.projectIdentity?.kind !== result.pipeline
    || manifest.ledger?.preproduction?.attempt !== attempt || manifest.ledger.preproduction.status !== "failed"
    || stage?.runId !== runId || stage.status !== "failed"
    || stage.outputRef !== `stages/preproduction/attempt-${attempt}.output.json`
    || typeof stage.outputSha256 !== "string" || !digestPattern.test(stage.outputSha256)) return null;
  return stage.outputSha256;
}

// The first marker remains the shared restart/resume fence. Each acknowledged
// source opens at most one successor slot, even if concurrent callers read
// different archive revisions. An unknown or legacy receipt never opens one.
function resumePosition(first, result, sourceOutputSha256) {
  const { projectId, requestSha256, runId, currentAttempt: attempt } = result;
  let file = first;
  const seen = new Set();
  let last;
  while (lstatSync(file, { throwIfNoEntry: false })) {
    if (!sourceOutputSha256) return null;
    let prior;
    try { prior = readJsonFile(file, 64 * 1024, "CHECKPOINT_RECEIPT_INVALID", true); }
    catch (error) {
      if (error.code === "CHECKPOINT_RECEIPT_INVALID") return null;
      throw error;
    }
    if (prior?.schemaVersion !== SCHEMA || prior.productId !== PRODUCT || prior.delivered !== false
      || prior.state !== "preproduction_resumed" || prior.kind !== "resumed" || prior.stage !== "preproduction"
      || prior.mode !== "resume" || prior.projectId !== projectId || prior.requestSha256 !== requestSha256
      || prior.sourceRunId !== runId || prior.runId !== runId || prior.sourceAttempt !== attempt || prior.attempt !== attempt
      || typeof prior.sourceOutputSha256 !== "string" || !digestPattern.test(prior.sourceOutputSha256)
      || seen.has(prior.sourceOutputSha256)) return null;
    seen.add(prior.sourceOutputSha256);
    last = prior.sourceOutputSha256;
    file = first + ".after-" + prior.sourceOutputSha256 + ".json";
  }
  return { slot: seen.has(sourceOutputSha256) ? null : file, canReconcile: Boolean(last && last === sourceOutputSha256) };
}

function canReconcile(diagnosis) {
  // In service-only mode the producer is the sole reader of the result.
  return diagnosis.evidence === "ledger-only" || diagnosis.continuation?.status === "result-present";
}

function checkpointReason(diagnosis) {
  const pending = diagnosis.continuation;
  if (pending?.status === "result-present") return ["发现同轮续办结果，须由服务核对独立登记的摘要和原审核链。"];
  if (pending) {
    const progress = pending.beforeGate === "G6_PROMPT"
      ? ["同轮续办留下 G4 和剧本快照，未见 G6 逐镜审核结果。"
        + "可见 " + pending.visibleFusionShots + " 份镜头融合快照，仅供排查，不计入审核通过数。"] : [];
    return [...progress, pending.status === "exception"
      ? "续办异常中断，缺少 result.json，当前没有可补交的结果。不会自动启动或重新派发任务。保留原回执和占用记录，由服务核对异常前的调用、费用和在途状态。"
      : "续办已登记，尚未见 result.json。核对原服务任务及在途调用，保留原回执等待结果。"];
  }
  if (diagnosis.cause === "fusion-recovered") {
    return ["已有 G4 签收和本次调用核账记录。服务将核对原件并接续 G6 准备，镜头草稿仍须通过逐镜审核和终审。"];
  }
  if (diagnosis.cause === "report") {
    return ["G7 已通过，生成报告时中断。由服务复核同轮 G6 合同与 G7 原件，重新执行终审和交接。"];
  }
  if (diagnosis.cause === "fusion-invalid") {
    return ["已核对本次文字调用结算。提示词融合校验未通过，原 G4 制作规格须重新独立审核，草稿不计入审核通过数。"];
  }
  if (diagnosis.cause === "provider-refused") {
    return ["上游拒绝已核对，保留原请求费用上界。原 G4 制作规格须重新独立审核，禁止重发原请求。"];
  }
  return diagnosis.gate ? [diagnosis.label + "（" + diagnosis.gate + "）"
    + (diagnosis.cause === "local-preparation" ? "本地准备中断，此步未派发。" : "退修。")] : [];
}

async function dispatchCheckpoint({ call, service, receipt, path, result, archive, reportedAttempt, studioError, restart, reconcile, a1 }) {
  const { projectId, requestSha256, runId, currentAttempt: attempt } = result;
  const completed = result.state === "preproduction_archived";
  if (a1) check(restart && result.state === "preproduction_failed" && result.studioStatus === "failed"
    && receipt.pipeline === "marketing" && attempt === 1 && runId === receipt.runId, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  if (!completed && result.state !== "preproduction_failed") return result;
  check(!completed || restart, "PREPRODUCTION_FAILED_REQUIRED");
  // latestProjectRun already verified the continuous history from the original receipt.
  const stage = archive?.stages.find(row => row?.stageId === "preproduction" && row.attempt === attempt);
  check(archive?.archiveExists === true && archive.projectId === receipt.projectId && !archive.pendingApprovalId
    && !archive.stages.some(row => row?.status === "running" || row?.errorClass === "RECEIPT_UNVERIFIED")
    && Number.isSafeInteger(attempt) && attempt > 0 && attempt <= 2_147_483_647
    && (reportedAttempt === undefined || reportedAttempt === attempt)
    && stage?.runId === runId
    && (completed ? stage.status === "done" : stage.status === "failed"
      || (restart && stage.status === "interrupted" && !stage.outputRef && !stage.outputSha256)),
  "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  if (completed) {
    const { progress, metrics } = await readServiceProgress({ call, service, receipt: { ...receipt, runId }, source: result.source });
    check(progress.every(shot => shot.state === "unsubmitted") && metrics !== "unknown"
      && Object.entries(metrics).every(([key, value]) => key === "firstPass" ? value === "unknown" : value === 0),
    "PREPRODUCTION_RENDER_ACTIVITY_UNVERIFIED");
  }
  const marketing = receipt.pipeline === "marketing";
  const bound = !restart && (marketing || service.videoStudio.narrativeCheckpoint === 1);
  const sourceOutputSha256 = bound ? checkpointSource(result, archive) : null;
  check(!bound || sourceOutputSha256, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  const input = { projectId, expectedRunId: runId, expectedAttempt: attempt, ...(restart ? { restartPreproduction: true } : {}),
    ...(bound ? { expectedOutputSha256: sourceOutputSha256 } : {}) };
  const identity = { projectId, requestSha256, sourceRunId: runId, sourceAttempt: attempt,
    ...(bound ? { sourceOutputSha256 } : {}) };
  const position = resumePosition(checkpointSidecar(path, attempt), result, sourceOutputSha256);
  if (reconcile) {
    check(marketing && position?.canReconcile, "PREPRODUCTION_RECONCILE_UNBOUND");
    check(canReconcile(checkpointDiagnosis({ service, archive, result, acknowledged: true })), "PREPRODUCTION_RESULT_UNVERIFIED");
    const data = await call("video.studio.reconcilePrompts", input);
    check(data?.kind === "reconciled" && data.stage === "preproduction" && data.projectId === projectId
      && data.runId === runId && data.attempt === attempt && data.sourceOutputSha256 === sourceOutputSha256
      && typeof data.success === "boolean" && typeof data.outputSha256 === "string"
      && digestPattern.test(data.outputSha256) && data.outputSha256 !== sourceOutputSha256, "STUDIO_RESPONSE_INVALID");
    return envelope("preproduction_reconciled", { ...identity, runId, attempt,
      success: data.success, outputSha256: data.outputSha256, next: RECONCILE });
  }
  // The service-only fallback cannot prove an output-less marketing failure.
  // Require the same proof even if a caller unsets the studio root.
  if (a1) {
    check(stage.status === "failed" && !stage.outputRef && !stage.outputSha256, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
    if (position?.slot) await verifyA1Restart({ service, receipt, path, archive, stage, studioError, a1, buildStudioInput });
  } else if (!completed && stage.status === "failed") {
    check(!marketing || (stage.outputRef && stage.outputSha256), "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
    const diagnosis = checkpointDiagnosis({ service, archive, result });
    check(diagnosis.evidence !== "unverified" && !diagnosis.requiresReconciliation && (restart || diagnosis.action !== "inspect"),
      "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  }
  const marker = envelope("preproduction_dispatch_unknown", { ...identity, mode: restart ? "restart" : "resume", next: RECONCILE });
  const sidecar = position?.slot;
  if (!sidecar) return envelope("preproduction_dispatch_exists", { ...identity, next: RECONCILE });
  try {
    writeExclusive(sidecar, marker);
    syncReceiptDirectory(sidecar);
  } catch (error) {
    if (error.code === "RECEIPT_EXISTS") return envelope("preproduction_dispatch_exists", { ...identity, next: RECONCILE });
    throw error;
  }
  let outcome;
  try {
    const data = await call(restart ? "video.studio.resume" : "video.studio.continuePrompts", input);
    if (["busy", "noaction", "awaiting_approval", "stale"].includes(data?.kind)) {
      outcome = { ...marker, state: "preproduction_not_started", kind: data.kind };
    } else {
      check(data?.kind === "resumed" && data.stage === "preproduction"
        && (restart ? data.mode === "restart" && data.sourceRunId === runId && data.sourceAttempt === attempt
          && validId(data.runId) && !archive.stages.some(row => row?.runId === data.runId)
          : data.runId === runId && data.attempt === attempt && data.mode !== "restart"
            && (!bound || data.sourceOutputSha256 === sourceOutputSha256)), "STUDIO_RESPONSE_INVALID");
      outcome = { ...marker, state: restart ? "preproduction_restarted" : "preproduction_resumed",
        kind: data.kind, stage: data.stage, runId: data.runId, ...(!restart ? { attempt } : {}) };
    }
  } catch (error) {
    outcome = { ...marker, errorCode: error instanceof WorkflowError ? error.code : "STUDIO_RESPONSE_UNKNOWN" };
  }
  try { commitReceipt(sidecar, outcome); }
  catch { return { ...outcome, state: "receipt_persistence_failed", next: RECONCILE }; }
  return outcome;
}

async function status(args) {
  const path = privateReceiptPath(args["--receipt"]);
  const receipt = readJsonFile(path, 64 * 1024, "RECEIPT_INVALID", true);
  check(object(receipt) && receipt.schemaVersion === SCHEMA && receipt.productId === PRODUCT && digestPattern.test(receipt.requestSha256 ?? ""), "RECEIPT_INVALID");
  let api;
  try { api = parseEditLoopbackApi(receipt.api); } catch { throw new WorkflowError("RECEIPT_INVALID"); }
  check(!args["--api"] || args["--api"] === api, "RECEIPT_API_MISMATCH");
  if (receipt.state === "start_unknown" || receipt.state === "clarify" || receipt.state === "explainer_handoff") {
    // Project/approval data from a receipt is never echoed wholesale.
    const next = receipt.state === "start_unknown" ? ["从正式 Studio 项目列表和归档核对，禁止重复提交。"]
      : receipt.state === "clarify" ? ["在正式 Studio 补齐片型或商品。"]
      : ["video.explainer.saveScript", "video.explainer.shotbook", "video.explainer.submit", "video.explainer.finalize"];
    const errorCode = receipt.state === "start_unknown" && typeof receipt.errorCode === "string" && /^STUDIO_[A-Z_]+$/.test(receipt.errorCode) ? receipt.errorCode : null;
    const explainer = receipt.state === "explainer_handoff" && validId(receipt.projectId) && validId(receipt.shotbookId)
      ? { projectId: receipt.projectId, shotbookId: receipt.shotbookId, pipeline: "explainer" } : {};
    return envelope(receipt.state, { requestSha256: receipt.requestSha256, ...(errorCode ? { errorCode } : {}), ...explainer, next });
  }
  check(receipt.state === "studio_started" && validId(receipt.projectId) && validId(receipt.runId)
    && ["marketing", "narrative"].includes(receipt.pipeline), "RECEIPT_INVALID");
  const job = { receipt, receiptPath: path, root: ROOT };
  const currentFilm = await readFilmContinuation(job);
  const checkpoint = CHECKPOINT_FLAGS.some(flag => args[flag]);
  check(!checkpoint || !currentFilm, "PREPRODUCTION_HAS_FILM");
  const coverPlan = args["--cover-plan"], coverTitleLayer = args["--cover-title-layer"];
  if (currentFilm && !(coverPlan && currentFilm.state === "delivery_unverified"
    && currentFilm.errorCode === "DELIVERY_COVER_DRAFT")) return filmEnvelope(receipt, currentFilm);
  const token = memberToken();
  // Resolve source identity before opening the short-lived, authenticated Studio connection.
  const sourceCommit = args["--continue"] && !checkpoint ? cleanSourceCommit() : null;
  return withVerifiedEditService(api, token, async (call, service) => {
    let archive, reportedAttempt, studioError;
    const linked = service.videoStudio?.serviceFilm === 1;
    const supported = linked && service.videoStudio.preproductionCheckpoint === 1 && service.videoStudio.deferRender === true;
    if (checkpoint) {
      check(supported, "PREPRODUCTION_CHECKPOINT_UNSUPPORTED");
      const configuredStudio = process.env.WORKLOOM_EDIT_STUDIO_ROOT ?? process.env.HR_WORK_DIR;
      check(configuredStudio === undefined || service.videoStudio.workDirSha256 === sha256(configuredStudio),
        "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
    }
    const result = await readStudioStatus(receipt, token, call, (value, attempt, error) => {
      archive = value; reportedAttempt = attempt; studioError = error;
    }, linked);
    if (checkpoint) return dispatchCheckpoint({ call, service, receipt, path, result, archive, reportedAttempt,
      restart: args[RESTART], reconcile: args[RECONCILE_PROMPTS], a1: args.a1, studioError });
    if (result.state === "preproduction_failed" && result.currentAttempt) {
      const first = checkpointSidecar(path, result.currentAttempt);
      const marketing = receipt.pipeline === "marketing";
      const bound = marketing || service.videoStudio.narrativeCheckpoint === 1;
      const source = bound ? checkpointSource(result, archive) : null;
      const position = resumePosition(first, result, source);
      const diagnosis = checkpointDiagnosis({ service, archive, result, acknowledged: position?.canReconcile });
      const ambiguous = !supported || !position || (bound && !source)
        || (reportedAttempt !== undefined && reportedAttempt !== result.currentAttempt)
        || archive.stages.some(row => row?.status === "running" || row?.errorClass === "RECEIPT_UNVERIFIED");
      const action = ambiguous ? "inspect" : marketing && position.canReconcile && canReconcile(diagnosis) ? "reconcile"
        : !position.slot ? "inspect" : diagnosis.action;
      result.checkpoint = { ...diagnosis, action };
      const reason = checkpointReason(diagnosis);
      result.next = action === "inspect" ? [...RECONCILE, ...reason]
        : action === "reconcile" ? [...RECONCILE, ...reason, RECONCILE_ONLY]
        : [ARCHIVE, ...reason, ...CHECKPOINT_NEXT.slice(0, 2)];
    }
    if (result.state !== "preproduction_archived") return result;
    if (linked) {
      const active = { ...receipt, runId: result.runId };
      const source = result.source;
      let progress;
      try { progress = await readServiceProgress({ call, service, receipt: active, source }); }
      catch (error) { return { ...result, state: "render_unverified", errorCode: error.code ?? "SERVICE_SOURCE_UNVERIFIED",
        next: [STATUS, ARCHIVE, "核对当前服务任务和媒资原件，不重复生成。"] }; }
      const stages = { originalRunId: result.originalRunId, originalStudioStatus: result.originalStudioStatus,
        originalAttempt: result.originalAttempt, currentAttempt: source.attempt, renderProgress: progress.progress,
        preproductionMetrics: result.preproductionMetrics, renderMetrics: progress.metrics,
        ...(progress.serviceProof ? { postAllowed: progress.postAllowed } : {}),
        ...(progress.cinematography ? { cinematography: progress.cinematography } : {}) };
      if (progress.serviceProof) {
        const recheck = () => withVerifiedEditService(api, token, async (query, current) => {
          check(current.sourceCommit === service.sourceCommit && current.videoStudio?.deferRender === true
            && current.videoStudio.workDirSha256 === service.videoStudio.workDirSha256, "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
          const currentArchive = await query(ARCHIVE, { projectId: active.projectId });
          const fresh = matchingArchiveRecord(currentArchive, active);
          check(fresh?.attempt === source.attempt && fresh.outputSha256 === source.outputSha256, "SERVICE_SOURCE_CHANGED_BEFORE_FILM");
          const proof = await readServiceProgress({ call: query, service: current, receipt: active, source: fresh });
          return { archive: currentArchive, production: await query(PRODUCTION_SHOTS, { projectId: active.projectId }),
            serviceProof: proof.serviceProof, postAllowed: proof.postAllowed };
        });
        const post = await serviceFilmContinuation({ ...job, receipt: active, root: ROOT, service, archive, source,
          progress, call, execute: Boolean(args["--continue"]), sourceCommit, coverPlan, coverTitleLayer, recheck });
        if (!post) return { ...result, ...stages, state: "service_post_ready", servicePostOnly: true,
          next: !progress.postAllowed ? ["当前凭据仅可查询，需本工作区写权限才能开始共享后期。"]
            : ["--continue --service-post --receipt <原回执>", "仅使用已签发原件进行本机后期。再用 --status 回读，核对 finished、delivered=true、技术质检、封面和交付清单。"] };
        return { ...filmEnvelope(active, post, true), ...stages, servicePostOnly: true, serviceReceiptSha256: post.serviceReceiptSha256 };
      }
      if (progress.state !== "preproduction_archived") return { ...result, ...stages, state: progress.state,
        next: renderRecovery(progress.progress, active) };
      Object.assign(result, stages);
      if (result.originalRunId && !requiresHappyWanService(receipt)) return { ...result, ...stages, state: "project_retry_archived",
        next: ["从最新运行或其正式授权作业继续。原工作单只跟踪新版本，不能复用旧任务的生成授权。"] };
    }
    check(!args["--service-post"], "SERVICE_POST_NOT_READY");
    if (!args["--continue"]) return result;
    check(!requiresHappyWanService(receipt), HAPPY_WAN_REQUIRED);
    check(sourceCommit, "EDIT_CLEAN_SOURCE_COMMIT_REQUIRED");
    check(service.sourceCommit === sourceCommit, "EDIT_SERVICE_REVISION_MISMATCH");
    const project = { projectId: receipt.projectId };
    const production = await call(PRODUCTION_SHOTS, project);
    const refresh = async query => ({ archive: await query(ARCHIVE, project), production: await query(PRODUCTION_SHOTS, project) });
    // Local cover recovery may have decoded the whole draft since the first
    // Studio query. Reauthenticate on a newly verified product connection.
    const refreshSource = currentFilm ? () => withVerifiedEditService(api, token, async (query, active) => {
      check(active.sourceCommit === sourceCommit && active.videoStudio?.deferRender === true
        && active.videoStudio.workDirSha256 === service.videoStudio.workDirSha256, "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
      const status = await query(STATUS, { runId: receipt.runId });
      check(status?.runId === receipt.runId && status.projectId === receipt.projectId && status.status === "finished"
        && !status.pendingApprovalId, "CURRENT_PREPRODUCTION_NOT_VERIFIED");
      return refresh(query);
    }) : () => refresh(call);
    const continued = await continueNativeFilm({ ...job, archiveReceipt: result.source, archive, production, service,
      sourceCommit, refreshSource, coverPlan, coverTitleLayer, resumeCover: Boolean(currentFilm) });
    return filmEnvelope(receipt, continued);
  });
}

function renderRecovery(shots, receipt) {
  const has = (...states) => shots.some(row => states.includes(row.state));
  const actions = ["video.production.serviceFilm", "--status --receipt <原回执>"];
  if (requiresHappyWanService(receipt)) actions.push("video.production.g8Status");
  actions.push("video.gen.jobs", "按 renderProgress 镜号核对原资格、审批、任务编号和用量，已提交或入库镜头禁止重投。");
  if (has("reserved", "unverified", "reconciliation_required")) {
    return [...actions, "存在预占或未核实的提交。保留原幂等键和预占，先核对服务账本及供应商原回执，停止新增派单。"];
  }
  if (has("rendering", "ingesting")) actions.push("继续由原服务轮询和入库。供应商成功但原片缺失时只修复下载与入库。");
  if (has("failed", "review_blocked", "approval_expired")) {
    actions.push("核查原失败、退修或过期记录。保留旧票和费用，禁止重用过期审批或整批重开。");
  }
  if (has("approval_pending", "qualified") && requiresHappyWanService(receipt)) {
    actions.push("先核对原 G8 单。仅原人工单已获批、未过期且尚未提交时，使用 render-project.mts 的 --resume-g8-from <原待批汇总> --only <单镜号> --max-estimated-cny <本镜限额> --summary-out <新汇总>，保持原项目、模型及参数。");
  }
  if (has("unsubmitted")) actions.push("先核实在途镜头。其余仅在确认从未派发、授权和余额有效后，按 --only 限定未提交镜号。");
  if (shots.every(row => row.state === "ingested")) actions.push("原片已入库，仍缺当前批次完整签名。核对原件和服务签发记录后再做后期。");
  return actions;
}

function cleanSourceCommit() {
  const git = (args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8", timeout: 5_000 });
  const head = git(["rev-parse", "HEAD"]), status = git(["status", "--porcelain", "--untracked-files=no"]);
  const sourceCommit = head.stdout?.trim();
  return head.status === 0 && status.status === 0 && !status.stdout.trim() && /^[a-f0-9]{40}$/u.test(sourceCommit ?? "")
    ? sourceCommit : null;
}

function filmEnvelope(receipt, result, servicePost = false) {
  const { state, delivered, delivery, shotlistSha256, sourceCommit, errorCode } = result;
  const fields = { delivered, projectId: receipt.projectId, runId: receipt.runId, pipeline: receipt.pipeline,
    requestSha256: receipt.requestSha256, shotlistSha256, sourceCommit };
  return state === "finished" ? envelope(state, { ...fields, delivery }) : envelope(state, { ...fields, errorCode,
    next: errorCode === "DELIVERY_COVER_DRAFT" && state === "delivery_unverified"
      ? ["当前为母版草稿。封面设计师核对现有镜头并提交设计稿。仅在原作业内继续本地后期，禁止重投。",
        (servicePost ? "--continue --service-post" : "--continue") + " --receipt <原回执> --cover-plan <同目录设计稿绝对路径> [--cover-title-layer <同目录透明PNG绝对路径>]"]
      : ["从同一作业的 Film 日志和当前交付回读对账。继续查询不重复提交。"] });
}

async function readStudioStatus(receipt, token, call, observeArchive, linked) {
  const identity = { projectId: receipt.projectId, runId: receipt.runId, pipeline: receipt.pipeline, requestSha256: receipt.requestSha256 };
  const readback = [ARCHIVE, "回读本工作区原项目和运行，勿重复启动。"];
  let actual;
  try { actual = await call(STATUS, { runId: receipt.runId }); }
  catch (error) { return envelope("status_unavailable", { ...identity, errorCode: error.code, next: readback }); }
  if (!object(actual) || actual.runId !== receipt.runId || actual.projectId !== receipt.projectId) {
    return envelope("status_unavailable", { ...identity, errorCode: actual === null ? "STUDIO_STATUS_NOT_FOUND" : "STUDIO_STATUS_MISMATCH", next: readback });
  }
  let archive;
  if (linked && ["failed", "aborted", "finished"].includes(actual.status)) {
    try {
      const latest = await latestProjectRun(receipt, actual, call);
      archive = latest.archive;
      Object.assign(identity, latest.link);
      actual = latest.actual;
    } catch (error) { return envelope("preproduction_source_unverified", { ...identity,
      errorCode: error.code ?? "STUDIO_RETRY_UNVERIFIED", next: readback }); }
  }
  const studioStatus = ["running", "awaiting_approval", "finished", "failed", "aborted"].includes(actual.status) ? actual.status : "unrecognized";
  const stage = validId(actual.currentGate) && (!token || !actual.currentGate.includes(token)) ? actual.currentGate : null;
  const approval = actual.pendingApprovalId || archive?.pendingApprovalId;
  const pendingApprovalId = validId(approval) && (!token || !approval.includes(token)) ? approval : null;
  const current = { ...identity, studioStatus, currentGate: stage, pendingApprovalId, errorPresent: Boolean(actual.error),
    ...(linked ? { preproductionMetrics: preproductionMetrics(archive, receipt.runId, actual.runId) } : {}) };
  if (studioStatus === "awaiting_approval" || actual.pendingApprovalId || archive?.pendingApprovalId) {
    return envelope("awaiting_approval", { ...current, next: ["在本机产品页核对并处理当前正式审批，再用原回执回读。"] });
  }
  if (linked && ["failed", "aborted"].includes(studioStatus)) {
    observeArchive(archive, actual.resultSummary?.attempt, actual.error);
    return envelope("preproduction_failed", {
      ...current, next: [ARCHIVE, "核对当前失败记录后通过同一项目的正式恢复入口继续。"],
    });
  }
  if (studioStatus !== "finished") return envelope(studioStatus === "running" ? "preproduction_running" : "status_unavailable", {
    ...current, next: studioStatus === "running" ? [STATUS] : [ARCHIVE, "在 Studio 查看原错误，使用正式恢复入口。"],
  });
  try { archive ??= await call(ARCHIVE, { projectId: receipt.projectId }); }
  catch (error) { return envelope("preproduction_source_unverified", { ...current, errorCode: error.code, next: readback }); }
  const source = matchingArchiveRecord(archive, identity);
  if (!source || token && source.outputSha256.includes(token)) return envelope("preproduction_source_unverified", { ...current, next: [ARCHIVE, "核对同轮最新前期尝试和档案，不进入付费渲染。"] });
  observeArchive(archive, actual.resultSummary?.attempt);
  if (requiresHappyWanService(receipt)) {
    return envelope("preproduction_archived", { ...current, source, videoModelId: "happywan", next: HAPPY_WAN_NEXT });
  }
  return envelope("preproduction_archived", { ...current, source,
    next: [PRODUCTION_SHOTS, "--continue --receipt <本次原回执>", "按 " + GUIDE + " 核对本轮渲染授权后继续。"] });
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) console.log(USAGE);
    else {
      const result = await (args["--status"] || args["--continue"] ? status(args) : launch(args));
      console.log(JSON.stringify(result, null, 2));
      if (["start_unknown", "receipt_persistence_failed", "status_unavailable", "preproduction_source_unverified",
        "preproduction_dispatch_unknown", "preproduction_dispatch_exists", "preproduction_not_started",
        "render_unverified", "render_failed", "film_dispatch_unknown", "film_interrupted", "delivery_unverified"].includes(result.state)) process.exitCode = 1;
    }
  } catch (error) {
    const code = error instanceof WorkflowError || error instanceof FilmContinuationError ? error.code : "WORKFLOW_FAILED";
    console.error(JSON.stringify({ code, delivered: false, ...(code === HAPPY_WAN_REQUIRED ? { next: HAPPY_WAN_NEXT } : {}) }));
    process.exitCode = 2;
  }
}
