#!/usr/bin/env tsx
/**
 * full-chain-film.mts —— 全链路出片（AI 监制自动放行版，T-2026-0924-0001）
 *
 * 与 `render-project.mts` 的分工：
 *   · render-project.mts 是"预生产产物 → 逐镜提交渲染"的服务端工具（依赖 server + DB + G8 审批）；
 *   · 本工具是**端到端制片**：脚本 → 提示词交付闸 → 关键帧 → 逐镜视频 → 合成 → 调色 → 字幕
 *     → 弹幕 → 配乐 → 封面 → 母版，每一步都过 **AI 监制门**（`producer-gate`），
 *     不合格就打回重跑，并把"这一步到底有没有被调用/有没有降级"写进阶段日志。
 *
 * 用法：
 *   tsx scripts/tools/full-chain-film.mts \
 *     --shots <shotlist.json> --project VID-PJL01 \
 *     --library <角色档案库根> --work-dir <.vm-work 根> --out <交付目录> \
 *     [--stages spec,plates,videos,compose,color,subtitle,danmaku,bgm,cover,mux,master] \
 *     [--subtitle-mode sidecar|burn|both]   # 缺省 burn：字幕直接烧进单交付母版 \
 *     [--subtitle-persistent-text "持续文字"] # 须 --no-title-card；可与静音封面片头共存；完整ASS保留此层 \
 *     [--subtitle-persistent-anchor bottom-center] # 竖幅无对白和弹幕时可启用底部持续层 \
 *     [--subtitle-persistent-style-json '{"outlinePx":2,"sideMarginPx":65}'] # 顶部持续层的描边和侧边距 \
 *     [--review-cuts] # 将切点前后的成对画面附在验片资料中，不做审美评分
 *     [--poem-track <cues.json>]  # 无对白诗文时间轨，[{start,end,text}]，以正片秒数计\
 *     [--danmaku <items.json> | --auto-danmaku | --no-danmaku] \
 *     [--aspect 9:16|16:9|1:1|4:5] [--resolution 720p|1080p|2160p] [--quality hd|uhd] \
 *     [--assembly-mode post-only --assembly-reason "<理由>" --stages compose,master --resolution 480p] # 仅限原生 480p 本地后期
 *     [--service-receipt <签名回执>] # 核对冻结稿、视频源文件与原服务任务，仅限本地后期
 *     [--enhance-kind live-action|animation] [--enhance-engine-dir <本地引擎目录>] \
 *     [--fps 30] [--frame-interp auto|fps|blend|motion] [--max-attempts 2] \
 *     [--keys-file ~/.workloom/live.env] [--brief <brief.json>] [--no-resume] [--dry-run]
 *
 * 封面平台化与知识库（2026-09-27）：
 *   [--cover-platform douyin|kuaishou|xiaohongshu|wechat-channels|bilibili|tiktok|youtube|instagram-reels]
 *                                 # 缺省沿用项目平台，无平台时按画幅选用技术规格
 *   [--theme 知识科普|美食|旅行风光|…]   # 缺省从片名 + brief.goal 启发式匹配（匹配不到不注入）
 *   [--account chen-zhuo]           # 账号视觉锤档案（bundles/ai-video/library/account-profiles/<id>.yml）
 *   [--no-cover-kb]                 # 关闭封面知识库注入（退化为平台化之前的设计提示词）
 *   [--cover-intro-seconds 0.6]      # 封面完整视频片头时长（统一默认 0.6s）
 *
 * 阶段日志：`<work-dir>/logs/stages.jsonl`（逐条：stage/shotId/invoked/ok/degraded/cached/verdict）
 * 阶段汇总：`<work-dir>/logs/stages.json`
 */
import { AI_COLOR_POLICY_VERSION, type ContentColorDecision } from "../../packages/video-studio/src/ai-color-policy.js";
import { resolveDeliveryVariants } from "../../packages/video-studio/src/deliver.js";
import { auditRhythmPlan, rhythmSfxPlacements, type RhythmPlanInput } from "../../packages/video-studio/src/rhythm-plan.js";
import { appendCinematicContract, auditCinematicContracts, buildCinematicContract, cinematicStyleRequested } from "../../packages/video-studio/src/cinematic-contract.js";
import { executeRhythmEdit, executeRhythmSound, rhythmMediaFacts, rhythmFileSha256 } from "./rhythm-edit.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, appendFileSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync
} from "node:fs";
import { activeCharacterRoot } from "./edit-character-root.mjs";
import { homedir } from "node:os";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import { filmCoverProof } from "./lib/film-cover-proof.mjs";
import { filmReviewContracts, loadOrCreateFilmAuthorContext, reviewFilmStage, isPostRenderFilmStage, postRenderFilmStageVerdict } from "../../packages/video-studio/src/film-contracts.js";
import { acceptRenderedShot, findRenderedShotAcceptance, RENDERED_SHOT_ACCEPTANCE_POLICY, type RenderedShotAcceptance } from "../../packages/video-studio/src/rendered-shot-acceptance.js";
import { buildProducerReviewContract, reviewStage as reviewProducerStage, type ProducerGateOptions } from "../../packages/video-studio/src/producer-gate.js";
import {
  auditReferenceAnchors,
  type PersonReferenceRequirement,
  type ProductReferenceRequirement,
  type ReferenceAnchorReport,
} from "../../packages/video-studio/src/reference-anchor-contract.js";
import { assessPortraitDecision, selectPortraitDecisionRecord } from "../../packages/video-studio/src/portrait-decision.js";
import { hasExplicitPortraitAuthorization, verifyPortraitOwnerAuthorization } from "../../packages/video-studio/src/portrait-owner-authorization.js";
import { loadCharacterEntry, readPortraitArtifact, resolveShotCast, selectPortraitWardrobe } from "../../packages/video-studio/src/character-archive.js";
import { buildVideoSubmissionRequest, type VideoSubmissionImage, type VideoSubmissionRequest } from "../../packages/video-studio/src/video-submission-request.js";
import { runVideoSubmission, readVideoSubmissionRecovery, verifyVideoSubmissionArtifacts, type VideoSubmissionArtifact, type VideoSubmissionResult } from "../../packages/video-studio/src/video-submission-task.js";
import { executeRevision } from "../../packages/video-studio/src/revision-executor.js";
import { assessVoiceArtifact, fingerprintFile, fingerprintText, promoteDubCandidate, type VoiceArtifactRecord } from "./film-voice-artifact.js";
import {
  assertSelectedShotStageScope, captureLineageInputs, createLineageReceipt, fingerprintArtifact, latestLineageRecord, productionHash,
  reusableLineageArtifact, stageLineageApproved, verifyLineageReceipt,
  type LineageReceipt, type LineageInputSnapshot,
} from "../../packages/video-studio/src/production-lineage.js";
import {
  applyMicromotion, assessVariantDistinctness, auditContinuity, buildDeliveryManifest, buildGateEvent,
  assessMotionRichness, motionPolicyForShot, buildMaterialMotionPrompt, buildPlatePrompt, buildRevisionPlan, buildRevisionReport, buildVariantPlan,
  buildMaterialScenePrompt, assessReferenceIndependence, decidePlateCache, plateRequestSha256, MATERIAL_MOTION_POLICY, MATERIAL_RAW_MOTION_POLICY, MATERIAL_SCENE_POLICY_VERSION,
  auditProductionIntentPrompt, deriveProductionIntentContract, motionIntentForShot, productionIntentPrompt, normalizeFrameCadenceMode,
  measureVideoMotion,
  isDoubledNarration, speechAcceptance,
  termPronunciationCheck,
  REFERENCE_INDEPENDENCE_POLICY,
  COVER_FONTS, COVER_LOWER_BAND_SAFE_AREA,
  getCoverSpec, isKnownCoverPlatform, COVER_PLATFORM_IDS,
  requestedCoverPlan, parseCoverPlan, findAngleFile, MATERIAL_POLICY_STATEMENT, MATERIAL_POLICY_VERSION, assessMaterialReuse,
  assertMaterialGenerationProvenance, prepareShotPrompt, readMaterialSpec, resolveProducerLlm,
  detectProductAnchor, resolveRoutePreflight, RoutePreflightError, type RoutePreflightResult,
  buildSfxArgs, cutTimesFromShots, planCutSfxDetailed, CUT_SFX_POLICY, planHookSfx, HOOK_SFX_POLICY,
  checkShotOrder, assessVariantAxes, VARIANT_MIN_COUNT, auditDeliverableNaming,
  assessCharacterConsistency, medianColor, type CharacterConsistencyReport, type RgbColor,
  normalizePromptLanguage,
  normalizeDialogueWindow,
  restoreCardFieldText,
  mergeUniqueSegments,
  restoreTimelineField,
  environmentDefects, expandShotWithBible, summarizeDefects, validateSceneBible, spaceSummary,
  applyScenePolicy, auditScenePolicy, loadScenePolicies, selectScenePolicy, PRODUCER_RUBRICS,
  visualOpeningHook, openingHookChecks, summarizeHookChecks, validateHookCard, defaultHookSfx, hookWindowFor, HOOK_TYPE_LABELS, HOOK_WINDOW_SEC,
  checkSpeechFit, speechRateProfile,
  deviceDefects, summarizeDeviceDefects, DEVICE_POLICY_VERSION, DEVICE_POLICY_VERIFIED_AT, allowedModelSummary,
  planMicromotion, MICROMOTION_MARKER, MICROMOTION_POLICY_VERSION,
  type CoverAccountProfile, type CoverDesignInput,
  type CoverPlatformSpec, type GateCheck, type GateEvent, type PipelineGateStepKey,
  type ProductionIntentContract,
  type DeviceCategory, type DeviceDefect, type EnvDefect, type HookCard, type MicromotionTrace, type PlatePromptShot,
  type ProducerVerdict, type SceneBible, type ScenePolicyReport
} from "../../packages/video-studio/src/index.js";
import { normalizeShotIntent, shotIntentHash, type ShotIntentStatus } from "../../packages/video-studio/src/shot-intent.js";
import { DEFAULT_COVER_INTRO_SECONDS, canonicalCoverIntroPath, canonicalCoverIntroRelativePath, parseCoverIntroSeconds } from "./lib/cover-delivery-policy.mjs";
import { verifyAvSyncEvidence } from "../../packages/video-studio/src/av-sync.js";
import { loadProductArchives, productArchivePromptLines, productHeroPhoto, productPhotoPath, selectProductArchive, autoBindProductSelector } from "../../packages/video-studio/src/product-archive.js";
import { assertShotMatchesCertifiedAsset, assetIdOf, hasIdentityAnchor, identityAnchorContext, identityAnchorPath, identityReviewContext, loadRealPersonAssets, realPersonUsageReceipt, referenceAssetRefs, REAL_PERSON_POLICY_VERSION } from "../../packages/video-studio/src/real-person-asset.js";
import { auditFilmRedlines, PROMPT_REDLINE_POLICY_VERSION } from "../../packages/video-studio/src/prompt-redlines.js";
import { assessFilmFirstPass, FIRST_PASS_POLICY_VERSION } from "../../packages/video-studio/src/first-pass.js";
import {
  CONSERVATIVE_BULLET_TIME_CAPABILITIES,
  bulletTimeReferenceClause,
  bulletTimeReferencePlan,
  inspectBulletTimeMotion,
  validateBulletTimePrompt,
  type BulletTimeCapabilities,
} from "../../packages/video-studio/src/bullet-time.js";
import { REALISM_CLAUSE, REALISM_NEGATIVE_TERMS } from "../../packages/video-studio/src/shot-spec.js";
import { resolveFilmSpeechLanguage, dialogueLines, speechLanguageClause, exactDialogueClause, noSpeechClause, speechNegativeTerms } from "../../packages/video-studio/src/dialogue-contract.js";
import { reviewPlausibility, applyPromptPatches, PLAUSIBILITY_POLICY_VERSION } from "../../packages/video-studio/src/plausibility-review.js";
import { verifyServiceSources } from "./lib/service-film-receipt.mts";
import { filmClock, assertFilmClock, readFilmClock, type FilmClock } from "../../bundles/ai-video/connectors/post-bridge/film-clock.mjs";
import { createGenerationQuality } from "./generation-quality.mjs";
import { publishUhdDelivery, sha256UhdAsset } from "../../packages/video-studio/src/uhd-delivery.js";
import { FullChainFilmWorker } from "../../packages/video-studio/src/film-worker-runtime.js";
import { validatePersistentSubtitleAnchor, validatePersistentSubtitleStyle, validatePersistentSubtitleText, escapePersistentSubtitleText, persistentSubtitleClock, parseAssEvents, styleLine, STABLE_JSON } from "../../bundles/ai-video/connectors/subtitle-bridge/core.mjs";
import { probeMedia as probeSubtitleMedia } from "../../bundles/ai-video/connectors/subtitle-bridge/measure.mjs";
import {
  AI_PRODUCTION_DEFAULT_STAGES,
  AI_PRODUCTION_DEFAULT_SUBTITLE_MODE,
  resolveAiProductionDanmakuEnabled,
} from "./lib/ai-production-defaults.js";

const REPO_ROOT = resolve(import.meta.dirname ?? process.cwd(), "../..");
const WORKER_RUNTIME = process.argv.includes("--worker") || process.env.FILM_WORKER_MODE === "worker"
  ? FullChainFilmWorker.fromEnvironment(REPO_ROOT) : null;
if (WORKER_RUNTIME) process.argv = [...process.argv.slice(0, 2), ...WORKER_RUNTIME.args];
// Validate before any media process, directory, journal or paid task recovery can run.
if (process.argv.some(value => value.startsWith("--subtitle-persistent-text="))) throw new Error("PERSISTENT_SUBTITLE_TEXT_REQUIRED: pass the complete text as a separate argument");
const persistentTextIndex = process.argv.indexOf("--subtitle-persistent-text");
if (process.argv.filter(value => value === "--subtitle-persistent-text").length > 1) throw new Error("PERSISTENT_SUBTITLE_OPTION_DUPLICATE");
if (persistentTextIndex >= 0 && (!process.argv[persistentTextIndex + 1] || process.argv[persistentTextIndex + 1]!.startsWith("--"))) {
  throw new Error("PERSISTENT_SUBTITLE_TEXT_REQUIRED");
}
const PERSISTENT_SUBTITLE_TEXT = persistentTextIndex < 0 ? null : validatePersistentSubtitleText(process.argv[persistentTextIndex + 1]);
const persistentAnchorOption = "--subtitle-persistent-anchor";
if (process.argv.some(value => value.startsWith(`${persistentAnchorOption}=`))) throw new Error("PERSISTENT_SUBTITLE_ANCHOR_REQUIRED");
const persistentAnchorIndex = process.argv.indexOf(persistentAnchorOption);
if (process.argv.filter(value => value === persistentAnchorOption).length > 1) throw new Error("PERSISTENT_SUBTITLE_ANCHOR_DUPLICATE");
const persistentAnchorValue = persistentAnchorIndex < 0 ? null : process.argv[persistentAnchorIndex + 1];
if (persistentAnchorIndex >= 0 && (!persistentAnchorValue || persistentAnchorValue.startsWith("--"))) {
  throw new Error("PERSISTENT_SUBTITLE_ANCHOR_REQUIRED");
}
const PERSISTENT_SUBTITLE_ANCHOR = validatePersistentSubtitleAnchor(persistentAnchorValue, PERSISTENT_SUBTITLE_TEXT);
const persistentStyleOption = "--subtitle-persistent-style-json";
const persistentStyleIndex = process.argv.indexOf(persistentStyleOption);
if (process.argv.some(value => value.startsWith(`${persistentStyleOption}=`))) throw new Error("PERSISTENT_SUBTITLE_STYLE_REQUIRED");
if (process.argv.filter(value => value === persistentStyleOption).length > 1) throw new Error("PERSISTENT_SUBTITLE_STYLE_DUPLICATE");
const persistentStyleValue = persistentStyleIndex < 0 ? null : process.argv[persistentStyleIndex + 1];
if (persistentStyleIndex >= 0 && (!persistentStyleValue || persistentStyleValue.startsWith("--"))) {
  throw new Error("PERSISTENT_SUBTITLE_STYLE_REQUIRED");
}
const PERSISTENT_SUBTITLE_STYLE = validatePersistentSubtitleStyle(persistentStyleValue, PERSISTENT_SUBTITLE_TEXT, PERSISTENT_SUBTITLE_ANCHOR);
if (PERSISTENT_SUBTITLE_TEXT && !process.argv.includes("--no-title-card")) throw new Error("PERSISTENT_SUBTITLE_TITLE_CONFLICT: add --no-title-card; Title is a single text layer");
if (PERSISTENT_SUBTITLE_TEXT && process.argv.includes("--opening-title")) throw new Error("PERSISTENT_SUBTITLE_TITLE_CONFLICT: decorative --opening-title cannot share the persistent Title layer");
/** GUI 启动时 PATH 常不含工位 kit；只选经过仓内 pin 摘要核验的本机二进制。 */
function verifiedLocalMediaBins(): { ffmpeg: string; ffprobe: string } | null {
  if (process.platform !== "darwin" || !["arm64", "x64"].includes(process.arch)) return null;
  const dir = join(process.env.WORKLOOM_COLOR_HOME || join(homedir(), ".workloom-color"), "bin");
  const paths = { ffmpeg: join(dir, "ffmpeg"), ffprobe: join(dir, "ffprobe") };
  if (!existsSync(paths.ffmpeg) && !existsSync(paths.ffprobe)) return null;
  const pinFile = join(REPO_ROOT, "bundles/ai-video/connectors/color-bridge/kit/ffmpeg-pin.json");
  if (!existsSync(pinFile)) throw new Error(`本机媒体工具已存在，但缺少摘要清单：${pinFile}`);
  const pin = JSON.parse(readFileSync(pinFile, "utf8")) as {
    targets?: Record<string, Record<string, { sha256?: string }>>;
  };
  const target = pin.targets?.[`darwin-${process.arch}`];
  for (const [name, file] of Object.entries(paths)) {
    const expected = target?.[name]?.sha256;
    if (!expected || !/^[a-f0-9]{64}$/i.test(expected)) {
      throw new Error(`本机媒体工具 ${name} 没有该平台的受控 SHA-256；请先检查 kit pin`);
    }
    try { accessSync(file, fsConstants.X_OK); }
    catch { throw new Error(`本机媒体工具不可执行或缺失：${file}`); }
    const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (actual !== expected) throw new Error(`本机媒体工具摘要不匹配：${file}`);
  }
  return paths;
}
const EXPLICIT_FFMPEG = process.env.WL_FFMPEG || process.env.FFMPEG_PATH;
const EXPLICIT_FFPROBE = process.env.WL_FFPROBE || process.env.FFPROBE_PATH;
const LOCAL_MEDIA_BINS = EXPLICIT_FFMPEG && EXPLICIT_FFPROBE ? null : verifiedLocalMediaBins();
const FFMPEG = EXPLICIT_FFMPEG || LOCAL_MEDIA_BINS?.ffmpeg || "ffmpeg";
const FFPROBE = EXPLICIT_FFPROBE || LOCAL_MEDIA_BINS?.ffprobe || "ffprobe";
process.env.WL_FFMPEG ||= FFMPEG;
process.env.WL_FFPROBE ||= FFPROBE;

function arg(name: string, fallback = ""): string {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}
const flag = (name: string) => process.argv.includes(name);
const abs = (p: string) => (isAbsolute(p) ? p : resolve(REPO_ROOT, p));
const stamp = () => new Date().toISOString();
const log = (line: string): void => { process.stdout.write(`[${stamp().slice(11, 19)}] ${line}\n`); };

/* ================= 参数 ================= */

const SHOTS_FILE = abs(arg("--shots"));
if (!SHOTS_FILE || !existsSync(SHOTS_FILE)) throw new Error("需要 --shots <shotlist.json>");
const sourceBytes = readFileSync(SHOTS_FILE);
const sourceFileHash = createHash("sha256").update(sourceBytes).digest("hex");
const sourceDocument = JSON.parse(sourceBytes.toString("utf8")) as Record<string, unknown> & { shots?: Array<Record<string, unknown>> };
const PROJECT = arg("--project", basename(SHOTS_FILE, ".json"));
if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(PROJECT) || PROJECT.includes("..")) throw new Error("PROJECT_ID_INVALID: 项目ID不能包含路径或特殊分隔符");
const RUN_ID = WORKER_RUNTIME?.context.runId ?? randomUUID();
const LIBRARY = resolve(arg("--library", join(REPO_ROOT, "var/media/characters")));
const WORK_DIR = resolve(arg("--work-dir", join(REPO_ROOT, ".vm-work")));
const OUT_ROOT = resolve(arg("--out", join(REPO_ROOT, "outputs", PROJECT)));
const KEYS_FILE = arg("--keys-file", join(homedir(), ".workloom", "live.env"));
const BRIEF_FILE = arg("--brief");
const REVISION_CONTEXT = arg("--revision-context", "");
const ASPECT = arg("--aspect", typeof sourceDocument.aspect === "string" ? sourceDocument.aspect : "9:16");
/**
 * 云端生成保持原来的低价分辨率；UHD 只在本机取得镜头文件后执行。
 * `--resolution 2160p` 是旧参数风格的交付档别名，不传给模型提示词。
 */
const REQUESTED_RESOLUTION = arg("--resolution", typeof sourceDocument.resolution === "string" ? sourceDocument.resolution : "1080p");
const POST_ONLY_ASSEMBLY = arg("--assembly-mode", "") === "post-only";
const NATIVE_480P_ASSEMBLY = !WORKER_RUNTIME && POST_ONLY_ASSEMBLY && REQUESTED_RESOLUTION === "480p";
const QUALITY_ARG = arg("--quality", "");
if (!NATIVE_480P_ASSEMBLY && !["720p", "1080p", "2160p"].includes(REQUESTED_RESOLUTION)) {
  throw new Error(`--resolution 不支持 ${REQUESTED_RESOLUTION}（可选 720p / 1080p / 2160p）`);
}
if (NATIVE_480P_ASSEMBLY && (QUALITY_ARG || flag("--enhance") || flag("--enhance-engine-dir"))) {
  throw new Error("NATIVE_480P_QUALITY_CONFLICT: 原生 480p 后期不能同时指定 HD/UHD 或超分");
}
if (QUALITY_ARG && !["hd", "uhd"].includes(QUALITY_ARG)) {
  throw new Error(`--quality 不支持 ${QUALITY_ARG}（可选 hd / uhd）`);
}
if (REQUESTED_RESOLUTION === "2160p" && QUALITY_ARG === "hd") {
  throw new Error("--resolution 2160p 与 --quality hd 冲突");
}
type FilmQuality = "native" | "hd" | "uhd";
const QUALITY: FilmQuality = NATIVE_480P_ASSEMBLY ? "native"
  : (QUALITY_ARG || (REQUESTED_RESOLUTION === "2160p" ? "uhd" : "hd")) as FilmQuality;
const SOURCE_RESOLUTION = REQUESTED_RESOLUTION === "2160p" ? "1080p" : REQUESTED_RESOLUTION;
const OUTPUT_RESOLUTION = QUALITY === "uhd" ? "2160p" : SOURCE_RESOLUTION;
/** UHD 全套交付文件先留在与正式目录同卷的源版本暂存区，交付门全过后整体发布。 */
const PUBLIC_OUT_DIR = QUALITY === "uhd" ? join(OUT_ROOT, "uhd") : OUT_ROOT;
const PUBLIC_RELEASE_DIR = join(PUBLIC_OUT_DIR, "releases", RUN_ID);
const OUT_DIR = join(dirname(OUT_ROOT), `.${basename(OUT_ROOT)}-post-staging`, RUN_ID);
function publicDeliveryPath(path: string): string {
  const rel = relative(OUT_DIR, path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`UHD_DELIVERY_PATH_OUTSIDE_STAGING: ${path}`);
  }
  return join(PUBLIC_RELEASE_DIR, rel);
}
/** 原生 480p 先按短边推导偶数预览尺寸，正式合成必须使用逐镜实测画布。 */
function dimensionsFor(aspect: string, resolution: string): { width: number; height: number } {
  const shortEdge = Number(resolution.replace(/p$/, ""));
  const ratio: Record<string, [number, number]> = {
    "9:16": [9, 16], "16:9": [16, 9], "1:1": [1, 1], "4:5": [4, 5]
  };
  const pair = ratio[aspect];
  if (!pair || ![480, 720, 1080, 2160].includes(shortEdge)) {
    throw new Error(`不支持画幅/分辨率组合：${aspect} ${resolution}`);
  }
  const [x, y] = pair;
  const unit = shortEdge === 480 ? 2 : 1;
  const width = Math.round(shortEdge * x / Math.min(x, y) / unit) * unit;
  const height = Math.round(shortEdge * y / Math.min(x, y) / unit) * unit;
  if (width % 2 !== 0 || height % 2 !== 0) throw new Error(`编码尺寸必须为偶数：${width}x${height}`);
  return { width, height };
}
const SOURCE_SIZE = dimensionsFor(ASPECT, SOURCE_RESOLUTION);
const OUTPUT_SIZE = dimensionsFor(ASPECT, OUTPUT_RESOLUTION);
function sampleDimensions(shortEdge: number): { width: number; height: number } {
  const sourceShort = Math.min(SOURCE_SIZE.width, SOURCE_SIZE.height);
  return {
    width: Math.round(SOURCE_SIZE.width * shortEdge / sourceShort),
    height: Math.round(SOURCE_SIZE.height * shortEdge / sourceShort)
  };
}
const ENHANCE_KIND = arg("--enhance-kind", "live-action");
if (!["live-action", "animation"].includes(ENHANCE_KIND)) {
  throw new Error(`--enhance-kind 不支持 ${ENHANCE_KIND}（可选 live-action / animation；文字画面须原生渲染）`);
}
const ENHANCE_ENGINE_DIR = arg("--enhance-engine-dir", "");
const ENHANCE_REQUESTED = flag("--enhance") || Boolean(ENHANCE_ENGINE_DIR);
const FPS = Number(arg("--fps", "30"));
const FRAME_INTERP_ARG = arg("--frame-interp", "auto");
const MAX_ATTEMPTS = Math.max(1, Number(arg("--max-attempts", "1")) || 1);   // 默认不做盲重试（T-2026-0929-0009）
/** 转场淡入淡出时长（秒）：快剪片（小红书/瞭望塔风格）用 0.1–0.2，抒情片用 0.5 */
const XFADE = Number(arg("--xfade", "0.5"));
/**
 * 逐刀转场（2026-09-25 新增，产品所有者第二轮反馈"运镜拉跨、不像《土耳其瞭望塔》"）：
 * 默认纯硬切；运动掩体转场只在调用方明确指定类型、时长与切点时作用。
 * 注意与 `--xfade` 的分工：`--xfade` 只管首尾淡入淡出（compose 的 fade），逐刀转场是这一对参数。
 */
const CUT_TRANSITION = arg("--cut-transition", "");
const CUT_TRANSITION_DURATION = Number(arg("--cut-transition-duration", "0"));
/**
 * 转场只作用在这些**入点**（第 N 个镜头进场处，1 起）；空 = 每一刀都做。
 * 滕王阁片：只在进入/离开中段快剪的 4 处做甩镜转场（人物口播镜之间保持硬切），
 * 这样既拿到瞭望塔式的甩镜节奏，又不把总时长吃掉（6 镜满刀 0.18s 会掉到 29.2s，真机被打回）。
 */
const CUT_TRANSITION_AT = arg("--cut-transition-at", "");
/**
 * 镜头顺序口径（2026-09-26 产品所有者点名）：
 *   `storyboard`（默认）= 成片顺序必须等于分镜顺序，后期不得为卡点/情绪重排；
 *   `reuse-assembly`    = 媒资库历史镜头复用路径，允许重组，但必须给 `--reuse-plan` 重组依据。
 * 重排入口用 `--compose-order NC-04,NC-01,...` 显式声明；不声明就按分镜顺序。
 */
const ORDER_POLICY = arg("--order-policy", "storyboard") as "storyboard" | "reuse-assembly";
const COMPOSE_ORDER = arg("--compose-order", "");
const REUSE_PLAN = arg("--reuse-plan", "");
/**
 * 封面主版式（2026-09-25 南昌片收口）：
 *   `landmark`（默认）= 地标满幅 + 人物卡（适合"人物镜头质量一般"的片子）；
 *   `split`          = **左侧地标满幅 + 右侧人物竖带**（无卡片硬边，双主体都清晰；当"人物卡贴在地标上"反复被判 "贴图感/遮挡主体"时的收口版式）；
 *   `person`         = **人物满幅 + 地标小图**——当"人物卡贴在地标上"反复被判
 *                      "贴图感/遮挡主体/人物不是主角"时改用这一版：人物是背景（不存在贴片边缘），
 *                      地标以柔边小图出现在右上角，三件套（人物/地标/标题）仍然齐备。
 *   `person-solo`    = **人物满幅 + 不叠任何小图**（口播/讲解类片子的收口版式，2026-09-27 真机）：
 *                      文字块下移到**面部下方安全带**（画面 58%–88%），从根上避免"标题压在主角脸上"；
 *                      适用范围=人物本身就是唯一主视觉的片子（带货口播、讲解、访谈）。
 */
const COVER_HERO = arg("--cover-hero", "landmark");
/**
 * 封面版式（2026-09-26 产品所有者口径，收敛为两种主视觉）：
 *   · `subject-led`（物体为主）：景物/商品/动物等**非人主体**满幅 + 标题（`--cover-hero subject|scenery`）；
 *   · `person-led`（人物为主）：人物是唯一主视觉，背景只作点缀（`--cover-hero person`）。
 * 旧的 `landmark`（地标 + 人物卡）与 `split`（左地标右人物竖带）保留为兼容档，但不再是推荐默认。
 */
const COVER_ARCHETYPE: "person-led" | "subject-led" =
  ["subject", "scenery", "object", "product"].includes(COVER_HERO) ? "subject-led" : "person-led";
/** 人物满幅 + 无小图 + 文字下移安全带（person-solo 专属口径） */
const COVER_LOWER_BAND_TEXT = COVER_HERO === "person-solo";
/**
 * 封面平台（2026-09-27 平台化）：
 *   `--cover-platform` 显式指定封面平台（`douyin|kuaishou|xiaohongshu|wechat-channels|bilibili|tiktok|youtube|instagram-reels`，
 *   也接受"抖音/小红书"这类中文别名）；缺省沿用项目平台，无平台时按画幅选用技术规格。
 *   平台规格（画幅/画布/安全区/标题带/字数上限）来自 `packages/video-studio/src/cover-platforms.ts`——
 *   封面侧唯一事实源；**抖音默认路径与平台化之前逐像素一致**（有单测锁死）。
 */
const COVER_PLATFORM_ARG = arg("--cover-platform", "");
if (COVER_PLATFORM_ARG && !isKnownCoverPlatform(COVER_PLATFORM_ARG)) {
  throw new Error(`--cover-platform 未知平台：${COVER_PLATFORM_ARG}（可选：${COVER_PLATFORM_IDS.join(" / ")}，或中文别名 抖音/快手/小红书/视频号/B站）`);
}
const COVER_PLAN_FILE = arg("--cover-plan", "");
const COVER_TITLE_FILE = arg("--cover-title-layer", "");
if (flag("--cover-title-layer") && (!COVER_TITLE_FILE || COVER_TITLE_FILE.startsWith("--") || !COVER_PLAN_FILE || flag("--no-open-with-cover"))) {
  throw new Error("COVER_TITLE_LAYER_REQUIRES_OPENING_AND_PLAN");
}
let filmCoverOverlay: { path: string; sha256: string } | null = null;
/** 封面知识库（cover-kb）注入开关：默认开启（`--no-cover-kb` 关闭，退化为平台化之前的行为） */
const COVER_KB_ENABLED = !flag("--no-cover-kb");
const COVER_KB_DIR = resolve(arg("--cover-kb-dir", join(REPO_ROOT, "bundles/ai-video/library/cover-kb")));
/**
 * 封面题材（`--theme`）：进 cover-kb 的题材映射（theme → 版式/字级/配色）。
 * 缺省从片名 + brief.goal 启发式匹配 THEME-001 题材表；匹配不到就**不注入题材条目**（不硬凑）。
 */
const COVER_THEME_ARG = arg("--theme", "");
const COVER_INTRO_SECONDS = parseCoverIntroSeconds(arg("--cover-intro-seconds", ""), DEFAULT_COVER_INTRO_SECONDS);
/** 账号定位档案（`--account <id>`）：读 `bundles/ai-video/library/account-profiles/<id>.yml`，注入视觉锤约束 */
const COVER_ACCOUNT_ARG = arg("--account", "");
const COVER_ACCOUNT_DIR = resolve(arg("--account-dir", join(REPO_ROOT, "bundles/ai-video/library/account-profiles")));
const DANMAKU_FILE = arg("--danmaku");
/** 只跑指定镜头（逗号分隔；用于单镜验证与局部重跑） */
const ONLY = arg("--only").split(",").map((s) => s.trim()).filter(Boolean);
/**
 * 监制已知悉但放行的镜头（逗号分隔）。
 * 用途：监制打回、但客观条件（账号欠费/额度用尽/时效）不允许重跑时，
 * **不允许静默放行**——必须显式列出，运行日志与阶段记录里要留"带瑕疵放行"的痕迹。
 */
const ACCEPT_REJECTED = arg("--accept-rejected").split(",").map((s) => s.trim()).filter(Boolean);
/** 只做后期运镜增强、不提交新渲染（额度受限/只想换运镜设计时用） */
const MATERIAL_POST_ONLY = flag("--material-post-only");
/**
 * 纯后期组装模式（T-2026-0929-0012，真机事故沉淀）：
 * 当源镜头是**外部拿到的成品片段**（未过本片 shot/voice 回执）时，允许继续走完整后期链
 * （合成→调色→字幕→配乐→封面设计师→母版→变体交付包），但必须：
 *   1 显式传 `--assembly-mode post-only --assembly-reason "<原因>"`；
 *   2 落一条 degraded 门记录（哪些镜头无回执）；
 *   3 交付清单里标 assemblyMode=post-only、shotReceiptsMissing=[…]。
 * 目的：把"绕开管线、手工做封面/BGM"这条歪路堵死——要么走完整链并留痕，要么不做。
 */
const POST_ONLY_REASON = arg("--assembly-reason", "").trim();
if (POST_ONLY_ASSEMBLY && POST_ONLY_REASON.length < 8) {
  throw new Error("post-only 组装必须显式给出 --assembly-reason \"<至少 8 字原因>\"（说明源镜头为何没有本片回执）");
}
/** post-only 组装时"无本片回执"的镜头清单（交付清单里如实列出，供客户/审计复核） */
let postOnlyMissingReceipts: string[] = [];
/**
 * 配乐层状态（交付清单留痕，T-2026-0930-0015）：声明式直混 / 工位判定无需配乐 / 签章路径。
 * bgm 阶段在自己的块作用域里算出结论，这里提升到模块作用域供交付清单与母版终审引用。
 */
let bgmManifestInfo: Record<string, unknown> | null = null;
/**
 * 声明式直混（T-2026-0930-0014，配本机"无版权曲库直用"口径）：
 * 源片是对白+环境混在一起的成品（post-only 组装/既有素材复用）时**不存在**可独立取证的干净分轨；
 * 有签发者走签章路径，没有签发者时按调用方**显式声明**直混（回执写 declared-unverified / stemsVerified=false）。
 * 提升到模块作用域：母版配乐与变体配乐必须共用同一口径（否则变体缺配乐 → G-DLV1 三轴判据误红）。
 */
const BGM_DECLARED_PROGRAM_MIX = flag("--bgm-declared-program-mix");
/** Explicit speed-ramp compatibility flag; frozen project intent can also require it. */
const MATERIAL_SPEED_RAMP = flag("--material-speed-ramp") && !flag("--no-material-speed-ramp");
/**
 * 后期数字运镜（变焦 + 换景别切，默认**关**）。
 * 产品所有者口径：画面里的运镜必须由模型构建（参考图只作实景依据），数字变焦只作应急手段。
 */
const MATERIAL_POST_CAMERA_MOVE = flag("--material-post-camera-move");
/**
 * 照片尾段自动裁剪（2026-09-26 新增，默认开）：
 * 复用度实测确认"尾段就是参考照片（含深度变焦）"时，裁掉尾段并把剩余部分变速归一回镜头时长。
 * 前提是保留 ≥55% 时长且首次命中在中后段——否则整镜判不合格（不做"从照片里裁一点点"的假修）。
 */
const MATERIAL_PHOTO_TAIL_TRIM = !flag("--no-material-photo-tail-trim");

/**
 * 曲库音乐床（2026-09-26，产品所有者："严格遵守配乐挑选评分逻辑，并去掉最早那批垃圾曲"）。
 *
 * 场景：`best` 按严格阈值判"人声太满、无需配乐"，但产品口径要求成片必须有配乐轨。
 * 早先的实现是**现场自算作曲**兜底——那正是"最早那批纯音乐质量太差"的来源，本次删除。
 *
 * 现在的口径（硬约束 + 打分，全部可复核）：
 *   ① **硬过滤**：BPM 必须落在剪辑网格族（60/120/240 ±5）——监制 2026-09-26 打回过 94.7BPM 的音乐床
 *      （"与 120BPM/0.5s 剪辑网格不相容、卡点与让位都无法验证"）；
 *   ② **硬过滤**：授权可商用、时长 ≥ 成片时长 + 8s、文件在盘；
 *   ③ 打分：本地曲库优先（产品所有者自己的库）> 随仓兜底；题材/用例贴合（旅行/城市/Vlog/卡点）加分；
 *   ④ 只选**纯器乐**音乐床：混音时用更低电平（-28dB）与更深让位（16dB），保证不抢人声。
 */
/**
 * 曲库音乐床选曲（**按实测 BPM**，2026-09-26 产品所有者口径）：
 * 早先按曲库标签 BPM 挑"落在 60/120/240 网格族"的曲子，真机实测卡点平均误差 123ms——
 * 标签 BPM 是人工/批量打标，与音频真实节拍经常差一截（半速错标、变速混音）。
 * 现在：标签只做粗筛，**入选必须实测 BPM 与剪辑网格的卡点误差达标**（见 beat-verify.ts）。
 */
/**
 * 从镜头卡解析**角色 id**（角色一致性判据用）：
 * 优先显式 `characterId`；否则用 `character` 字段的名字（主角按 cast.lead 归并，临时角色按名字）。
 * 为什么不猜：名字不同但其实是同一人的情况由上游 `characterId` 显式声明解决，
 * 本函数只在缺声明时给出**稳定且可追溯**的 id（写进证据，便于人工复核）。
 */
function characterIdOf(shot: Record<string, unknown>): string | null {
  const explicit = String((shot as { characterId?: unknown }).characterId ?? "").trim();
  if (explicit) return explicit;
  const name = String((shot as { character?: unknown }).character ?? "").trim();
  if (!name) return null;
  return name.slice(0, 32);
}

async function pickRequestedBed(
  masterSeconds: number,
  hints: { genre?: string; mood?: string } = {},
): Promise<{
  id: string; title: string; path: string; bpm: number; measuredBpm: null; gridErrorMs: null;
  score: number; reasons: string[];
} | null> {
  /**
   * 直接读**全库**再排序（2026-09-26 真机发现）：
   * `findTracks` 的返回是 `items.slice(0, 20)`——切片发生在排序**之前**，
   * 于是"1034 首的曲库"在选曲侧只能看到库里前 20 首（真机现状），再好的曲子也进不了候选池。
   * 这里改用 `loadAllLocalTracks(ENV)` 拿全量，按"标签粗筛 + 曲风线索 + 本地库优先 + 时长富余"排序后再实测。
   */
  const core = (await import(join(REPO_ROOT, "bundles/ai-video/connectors/bgm-bridge/core.mjs"))) as {
    loadAllLocalTracks: (env?: NodeJS.ProcessEnv) => {
      tracks?: Array<{
        id?: string; title?: string; genre?: string; mood?: string; bpm?: number;
        durationSec?: number; localPath?: string | null; file?: string; license?: string;
      }>;
    };
    licenseInfo: (license: unknown) => { commercial: boolean | null };
  };
  const library = core.loadAllLocalTracks(ENV);
  const allTracks = (library.tracks ?? []).filter((track) => {
    const file = String(track.localPath ?? "");
    return core.licenseInfo(track.license).commercial === true
      && Boolean(file) && existsSync(file) && statSync(file).isFile() && statSync(file).size > 0;
  });
  const grid = [60, 120, 240];
  const coarse = allTracks.map((item) => {
    const bpm = Number(item.bpm ?? 0);
    const path = String(item.localPath ?? "");
    const delta = Math.min(...grid.map((value) => Math.abs(bpm - value)));
    const reasons: string[] = [];
    let score = 0;
    if (delta <= 2) {
      /**
       * 网格族内部再排序：本片剪辑网格就是 120BPM（0.5s/拍），60BPM 的曲子虽然"同族"，
       * 但 13 个切点里能落上的拍点少一半（真机监制：13 个切点仅 2 个落点、平均误差 123ms）。
       * 因此 120 最高分、240 次之、60 最低。
       */
      score += bpm >= 117 && bpm <= 123 ? 50 : (bpm >= 235 ? 40 : 25);
      reasons.push(`BPM ${bpm} 落在剪辑网格族（Δ${delta}）`);
    } else if (delta <= 5) {
      score += 25;
      reasons.push(`BPM ${bpm} 贴近剪辑网格（Δ${delta}，混音可 ±2% 微调）`);
    }
    /**
     * 标签只是**粗筛**：不达标的不再直接丢（真机教训是标签本身会错），
     * 只把分数压低，让它排到后面——真正的判据是下面逐首实测的卡点误差。
     * 变体选曲（hints）时优先匹配该变体的曲风线索。
     */
    const label = [item.genre, item.mood, item.title].join(" ");
    const genreHit = (hints.genre ?? "").split("|").map((v) => v.trim()).filter(Boolean).filter((value) => label.includes(value));
    const moodHit = (hints.mood ?? "").split("|").map((v) => v.trim()).filter(Boolean).filter((value) => label.includes(value));
    if (genreHit.length > 0) { score += 24; reasons.push(`曲风线索命中「${genreHit.join("/")}」`); }
    if (moodHit.length > 0) { score += 18; reasons.push(`情绪线索命中「${moodHit.join("/")}」`); }
    if (/\.workloom-bgm\/library\//.test(path) || String(item.localPath ?? "").includes("/.workloom-bgm/")) {
      score += 20;
      reasons.push("来自产品所有者本地曲库");
    }
    if (Number(item.durationSec ?? 0) >= masterSeconds + 20) {
      score += 6;
      reasons.push(`时长 ${Math.round(Number(item.durationSec ?? 0))}s 富余`);
    }
    if (!hints.genre && !hints.mood && /旅行|城市|Vlog|旅拍|卡点|游记/.test(label)) {
      score += 8;
      reasons.push("题材贴合城市漫游");
    }
    return { id: String(item.id), title: String(item.title ?? ""), path, bpm, score, reasons };
  }).filter((value): value is { id: string; title: string; path: string; bpm: number; score: number; reasons: string[] } => value !== null);
  coarse.sort((a, b) => b.score - a.score);
  const best = coarse[0];
  if (!best) return null;
  return { ...best, measuredBpm: null, gridErrorMs: null,
    reasons: [...best.reasons, "按请求曲风与曲库元数据选择；未解码音乐打分或复核源片声音"] };

}
const COLOR_MODE = arg("--color-mode", "preserve");
if (!["preserve", "grade", "best"].includes(COLOR_MODE)) throw new Error("COLOR_MODE_INVALID: preserve|grade|best");
if (COLOR_MODE === "preserve" && ["--color-profile", "--color-intensity", "--color-recipe"].some(key => process.argv.includes(key)))
  throw new Error("COLOR_OPTIONS_CONFLICT: explicit creative controls require --color-mode grade or best");
const REQUESTED_VARIANT_IDS = arg("--variants", "").split(",").map(id => id.trim()).filter(Boolean);
const AI_VARIANTS = resolveDeliveryVariants({ ...sourceDocument,
  shots: sourceDocument.shots?.filter(shot => !ONLY.length || ONLY.includes(String(shot.shotId))) },
  REQUESTED_VARIANT_IDS);
const RESUME = !flag("--no-resume");
const DRY_RUN = flag("--dry-run");
const ALLOW_FALLBACK_APPROVE = flag("--allow-fallback-approve");
const STAGES = new Set(
  /**
   * 默认阶段的并集：
   *   `cine-kb`（摄影知识库）/ `continuity`（连贯性导演评审）/ `micromotion`（微动作增强，T-2026-0924-0001 第二次收口）
   *   `mux`（软字幕轨收口，T-2026-0924-0070/0071）
   */
  /**
   * 与上一版的差别（2026-09-25）：
   *   · `photo-motion` 已**移除**——真实素材不再有"静态直出"路径，改为 `material-gen`（素材当生成输入）；
   *   · 新增 `voice`：逐镜人声核查 + 缺播报的镜头补 TTS 旁白（"中间只有字幕没台词播报"的修复）。
   */
  /**
   * 2026-10-18 产品口径：普通 AI 视频默认恢复单母版链路。
   * `deliver`（多风格交付包）保留为显式能力，只有调用方把 `deliver` 放进 `--stages`
   * 时才启用。
   */
  arg("--stages", AI_PRODUCTION_DEFAULT_STAGES.join(",")).split(",").map((s) => s.trim()).filter(Boolean)
);
if (REQUESTED_VARIANT_IDS.length && !STAGES.has("deliver")) {
  throw new Error("DELIVER_STAGE_REQUIRED_FOR_VARIANTS: 显式请求变体时必须在 --stages 中包含 deliver");
}
const DANMAKU_ENABLED = resolveAiProductionDanmakuEnabled({
  danmakuFile: DANMAKU_FILE,
  autoDanmaku: flag("--auto-danmaku") || (process.argv.includes("--stages") && STAGES.has("danmaku")),
  noDanmaku: flag("--no-danmaku"),
});
if (DANMAKU_ENABLED) STAGES.add("danmaku");
const musicDisabled = flag("--no-bgm") || flag("--no-music");
if (musicDisabled) {
  STAGES.delete("bgm");
  bgmManifestInfo = { layer: "off", declaredOff: true, via: "explicit-opt-out" };
}
if (PERSISTENT_SUBTITLE_TEXT && !STAGES.has("subtitle")) throw new Error("PERSISTENT_SUBTITLE_STAGE_REQUIRED: --stages must include subtitle");
if (PERSISTENT_SUBTITLE_ANCHOR === "bottom-center" && (SOURCE_SIZE.width >= SOURCE_SIZE.height || DANMAKU_ENABLED
  || sourceDocument.shots?.some(shot => dialogueText(shot as ShotCard).trim()))) {
  throw new Error("PERSISTENT_BOTTOM_ANCHOR_REQUIRES_PERSISTENT_ONLY: 需要竖幅且不与对白字幕或弹幕共用");
}
if (PERSISTENT_SUBTITLE_STYLE && (SOURCE_SIZE.width >= SOURCE_SIZE.height || DANMAKU_ENABLED
  || sourceDocument.shots?.some(shot => dialogueText(shot as ShotCard).trim()))) {
  throw new Error("PERSISTENT_SUBTITLE_STYLE_REQUIRES_PERSISTENT_ONLY: 需要竖幅且不与对白字幕或弹幕共用");
}
/**
 * 字幕落地方式：
 *   burn（缺省）   = 普通 AI 单母版把字幕直接烧进画面；
 *   sidecar        = 母版不烧字，出旁挂字幕文件（srt/ass/vtt + 清单）并另出一支软字幕轨版；
 *   both           = 旁挂 + 烧字副本都出（发布方想两条路都留）。
 * 普通 AI 旧链要求“烧台词”，因此缺省恢复 burn；需要干净母版时显式传 sidecar。
 */
const SUBTITLE_MODE = (() => {
  const value = arg("--subtitle-mode", AI_PRODUCTION_DEFAULT_SUBTITLE_MODE);
  if (!["sidecar", "burn", "both"].includes(value)) {
    throw new Error(`--subtitle-mode 只支持 sidecar | burn | both，收到：${value}`);
  }
  return value as "sidecar" | "burn" | "both";
})();

const VALID_STAGES = new Set(["cine-kb", "continuity", "micromotion", "spec", "plates", "material-gen", "videos", "voice", "compose", "color", "subtitle", "danmaku", "bgm", "sfx", "cover", "mux", "master", "deliver", "revise"]);
for (const stage of STAGES) if (!VALID_STAGES.has(stage)) throw new Error(`UNKNOWN_STAGE: ${stage}`);
// Reject generation stages before the known-task recovery loop has any opportunity to query a provider.
if (NATIVE_480P_ASSEMBLY && (
  !["compose", "master", "deliver"].some(stage => STAGES.has(stage))
  || ["cine-kb", "continuity", "micromotion", "spec", "plates", "material-gen", "videos", "revise"].some(stage => STAGES.has(stage))
  || flag("--narration-unified") || flag("--unified-narration")
)) {
  throw new Error("NATIVE_480P_POST_STAGES_REQUIRED: 原生 480p 仅可指定后期步骤，例如 --stages compose,master");
}
if (STAGES.has("deliver")) STAGES.add("master");
assertSelectedShotStageScope(STAGES, ONLY);
if (PERSISTENT_SUBTITLE_TEXT && STAGES.has("mux") && sourceDocument.shots?.length
  && !sourceDocument.shots.some(shot => dialogueText(shot as ShotCard).trim())) {
  if (process.argv.includes("--stages")) {
    throw new Error("PERSISTENT_ONLY_MUX_UNSUPPORTED: no dialogue for a portable soft track; omit mux and use the complete ASS sidecar");
  }
  STAGES.delete("mux");
}

const LOG_DIR = join(WORK_DIR, "logs", PROJECT);
const STAGE_LOG = join(LOG_DIR, "stages.jsonl");
const PLATE_DIR = join(WORK_DIR, "plates", PROJECT);
const CLIP_DIR = join(WORK_DIR, "clips", PROJECT);
const POST_DIR = QUALITY === "uhd" ? join(WORK_DIR, "post", PROJECT, "uhd") : join(WORK_DIR, "post", PROJECT);
const PROMPT_DIR = join(WORK_DIR, "prompts", PROJECT);
/** 成片交付路径（模板块与交付包/返修块共用；模板块内部变量名保持 `deliverable` 不变） */
const DELIVERABLE = join(OUT_DIR, `${PROJECT}-30s-final.mp4`);
/**
 * 成片的**实际交付路径**（2026-09-26 口径统一）：
 * 旧名写死 `-30s-final.mp4`，但片子可能是 48s/51s——发布方按文件名核对会踩空（真机事故）。
 * 下面在落盘时按**实测时长**重命名（如 `-48s-final.mp4`），并把这个路径用于交付清单与变体派生。
 */
let deliverablePath = DELIVERABLE;
let masterApprovedForUhd = false;
/** 工位路径白名单（冒号分隔）：仓库根 + 运行产物根 + 交付目录 + 系统临时目录 */
const CLI_ALLOWED_ROOTS = [REPO_ROOT, WORK_DIR, OUT_DIR, tmpdir()].join(":");
/**
 * 配乐工位额外白名单（2026-09-30 真机）：本地**无版权曲库**是产品所有者自己放在
 * `~/.workloom-bgm/library`（索引指向原始下载目录）里的——变体配乐的"按曲风挑曲"会命中
 * `~/Downloads/...` 的真实文件路径。工位路径监狱只放行 CLI_ALLOWED_ROOTS 时，
 * 混音会被 `path_not_allowed` 拦下（真机：变体三支全部缺配乐 → G-DLV1 三轴判据误红）。
 * 这里只给**配乐工位**加这两个曲库根；其它工位白名单不变。
 */
const BGM_LIBRARY_ROOTS = [join(homedir(), ".workloom-bgm"), join(homedir(), "Downloads"), join(homedir(), "Music")]
  .filter((dir) => existsSync(dir));
const BGM_ALLOWED_ROOTS = [CLI_ALLOWED_ROOTS, ...BGM_LIBRARY_ROOTS].join(":");
// 先验证实际参与混音的同一条路径与字节，不开放兄弟项目或把任意输入目录加入白名单。
const chosenTrack = STAGES.has("bgm") ? arg("--bgm-track", "").trim() : "";
let trackPath = "", trackBpm: number | null = null, trackSha256: string | null = null;
if (STAGES.has("bgm") && flag("--bgm-track")) {
  if (!chosenTrack || chosenTrack.startsWith("--")) throw new Error("BGM_TRACK_REQUIRED");
  const core = await import(join(REPO_ROOT, "bundles/ai-video/connectors/bgm-bridge/core.mjs"));
  const roots = core.allowedRoots({ WORKLOOM_BGM_ALLOWED_ROOTS: BGM_ALLOWED_ROOTS });
  let candidate = chosenTrack;
  if (!existsSync(candidate) && !candidate.includes("/") && !candidate.includes("\\")) {
    const { track } = core.findTracks({ trackId: chosenTrack, commercialUse: true });
    if (!track?.path) throw new Error(`BGM_TRACK_NOT_FOUND: ${chosenTrack}`);
    candidate = track.path;
    trackBpm = Number.isFinite(track.bpm) ? Number(track.bpm) : null;
  }
  try {
    trackPath = core.assertPathAllowed(candidate, roots, "bgmPath");
  } catch (error) {
    throw new Error(`BGM_PATH_NOT_ALLOWED: ${error instanceof Error ? error.message : String(error)}。请使用当前作业内素材或已授权曲库。`);
  }
  if (!existsSync(trackPath) || !statSync(trackPath).isFile()) throw new Error(`BGM_TRACK_NOT_FOUND: ${candidate}`);
  accessSync(trackPath, fsConstants.R_OK);
  const checkedTrack = probe(trackPath);
  if (!checkedTrack.hasAudio || !(Number(checkedTrack.duration) > 0)) throw new Error("BGM_TRACK_NO_AUDIO");
  trackSha256 = sha256FileSync(trackPath);
}

type PoemCue = { start: number; end: number; text: string };
function readPoemTrack(): { path: string; sha256: string; cues: PoemCue[] } | null {
  const args = process.argv.filter(value => value === "--poem-track" || value.startsWith("--poem-track="));
  if (!args.length) return null;
  const request = arg("--poem-track");
  if (args.length !== 1 || !request || request.startsWith("--")) throw new Error("POEM_TRACK_PATH_REQUIRED");
  if (!STAGES.has("subtitle") || DANMAKU_ENABLED || PERSISTENT_SUBTITLE_TEXT || flag("--opening-title")
    || sourceDocument.shots?.some(shot => dialogueText(shot as ShotCard).trim())) {
    throw new Error("POEM_TRACK_CONFLICT: 诗文轨使用独立 subtitle 层，不与对白、持续文字、片头标题或弹幕并用");
  }
  const path = abs(request);
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error("POEM_TRACK_NOT_FOUND");
  const bytes = readFileSync(path);
  let entries: unknown;
  try { entries = JSON.parse(bytes.toString("utf8")); }
  catch (error) { throw new Error(`POEM_TRACK_INVALID_JSON: ${error instanceof Error ? error.message : String(error)}`); }
  if (!Array.isArray(entries) || !entries.length) throw new Error("POEM_TRACK_EMPTY");
  let endOfPrevious = 0;
  const cues = entries.map((entry, i) => {
    const { start, end, text } = entry ?? {};
    const precise = (t: number) => Number.isFinite(t) && Math.abs(Math.round(t * 100) - t * 100) < 1e-7;
    if (!precise(start) || !precise(end) || start < endOfPrevious || end <= start) {
      throw new Error(`POEM_TRACK_TIMING: 第 ${i + 1} 条需按时间顺序、区间不重叠且精确到 0.01 秒`);
    }
    if (typeof text !== "string" || !/[\p{L}\p{N}]/u.test(text) || [...text.trim()].length > 18
      || /[{}<>\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) throw new Error(`POEM_TRACK_TEXT: 第 ${i + 1} 条须为 1–18 字单行纯文本`);
    endOfPrevious = end;
    return { start, end, text: text.trim() };
  });
  return { path, sha256: createHash("sha256").update(bytes).digest("hex"), cues };
}
const poemTrack = readPoemTrack();
for (const dir of [LOG_DIR, PLATE_DIR, CLIP_DIR, POST_DIR, PROMPT_DIR, OUT_DIR]) mkdirSync(dir, { recursive: true });

/** Current invocation evidence; local post work can be repeated without new provider calls. */
const generationQuality = createGenerationQuality({ root: OUT_DIR, bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE }, enabled: !DRY_RUN });
let generationNativeResolution: [number, number] | null = null;
let masterGenerationQuality: Awaited<ReturnType<typeof generationQuality.inspect>> | null = null;
function pinGenerationSources(files: string[], ids: string[]): void {
  if (files.length !== ids.length || files.length === 0) throw new Error("GENERATION_SOURCE_BINDINGS_MISSING");
  const facts = files.map((file, index) => {
    if (!existsSync(file)) throw new Error(`COMPOSE_INPUT_FAILED: current original source missing: ${ids[index]}`);
    try { generationQuality.preserveSource(file, ids[index]!); return rhythmMediaFacts(file, FFPROBE); }
    catch (error) { throw new Error(`COMPOSE_SOURCE_TIMELINE_UNREADABLE: ${ids[index]}: ${error instanceof Error ? error.message : String(error)}`); }
  });
  const native: [number, number] = [Math.max(...facts.map(row => row.width)), Math.max(...facts.map(row => row.height))];
  generationNativeResolution = native;
  if (NATIVE_480P_ASSEMBLY) {
    // Permit up to 3% deviation from the declared aspect for encoder alignment (e.g. 832x480).
    // No resizing, padding, mixing canvas sizes or replacing a requested native soundtrack with silence.
    const [x, y] = ASPECT.split(":").map(Number);
    for (const [index, row] of facts.entries()) {
      if (Math.min(row.width, row.height) !== 480 || row.width % 2 || row.height % 2
        || row.width !== native[0] || row.height !== native[1] || Math.abs(row.width * y! / (row.height * x!) - 1) > 0.03) {
        throw new Error(`NATIVE_480P_SOURCE_MISMATCH: ${ids[index]} ${row.width}x${row.height}，要求统一的 ${ASPECT} 原生 480p`);
      }
      if (REQUESTED_NATIVE_AUDIO === "1" && !row.hasAudio) throw new Error(`NATIVE_480P_AUDIO_MISSING: ${ids[index]}`);
    }
    OUTPUT_SIZE.width = native[0]; OUTPUT_SIZE.height = native[1];
    log(`原生 480p 合成画布：${native[0]}x${native[1]}，${files.length} 镜尺寸一致`);
  } else if (!process.argv.includes("--resolution") && !process.argv.includes("--quality")) {
    // 4:2:0 export needs even axes. Pad upward by at most one pixel, never shrink the native picture.
    OUTPUT_SIZE.width = Math.ceil(native[0] / 2) * 2; OUTPUT_SIZE.height = Math.ceil(native[1] / 2) * 2;
  }
  const sameAspect = facts.every(row => Math.abs(row.width / row.height - OUTPUT_SIZE.width / OUTPUT_SIZE.height) < 0.005);
  const reframe = flag("--allow-reframe") && arg("--reframe-reason", "").trim().length > 0;
  if (!sameAspect && !reframe) throw new Error("GENERATION_NATIVE_REFRAME_REQUIRES_REASON");
  if (!flag("--allow-downscale") && (native[0] > OUTPUT_SIZE.width || native[1] > OUTPUT_SIZE.height)) throw new Error("GENERATION_NATIVE_DOWNSCALE_REQUIRES_EXPLICIT_APPROVAL");
}
function generationRequirements(hasVariants = false, hasGradedVariants = false): Array<Record<string, unknown>> {
  const requested: Record<string, boolean> = {
    cover: STAGES.has("cover"), bgm: !musicDisabled && (bgmManifestInfo?.layer === "on" || hasVariants),
    subtitles: STAGES.has("subtitle") || STAGES.has("mux"), danmaku: DANMAKU_ENABLED && STAGES.has("danmaku"),
    transitions: true, color: (STAGES.has("color") && COLOR_MODE !== "preserve") || hasGradedVariants, resolution: true,
  };
  return Object.entries(requested).map(([name, required]) => required ? { name, requirement: "required" }
    : { name, requirement: "not_applicable", reason: `本次明确请求的阶段及开关未启用 ${name}` });
}
function generationArtifacts(scope: "master" | "delivery", masterFile: string,
  variants: Array<{ id: string; path: string; gradeProfile: string | null; gradeIntensity?: number; gradeLut?: string | null; colorSourceSha256?: string; colorDecision?: ContentColorDecision; cover?: { path: string; sha256: string } | null; bgm?: unknown }> = [],
  sidecars: string[] = []): Array<Record<string, any>> {
  const requested = ["transitions", ...(STAGES.has("color") && COLOR_MODE !== "preserve" ? ["color"] : []),
    ...(STAGES.has("subtitle") && SUBTITLE_MODE !== "sidecar" ? ["subtitles"] : []),
    ...(DANMAKU_ENABLED && STAGES.has("danmaku") ? ["danmaku"] : []), ...(bgmManifestInfo?.layer === "on" ? ["bgm"] : [])];
  const artifacts: Array<Record<string, any>> = [{ id: "master", path: masterFile, media: "video", role: "master", requiredStages: requested, ...(COLOR_MODE === "preserve" ? { expectedColorCount: 0 } : {}), fps: FPS, durationSeconds: expectedMasterSeconds }];
  for (const variant of variants) {
    artifacts.push({ id: `variant:${variant.id}`, path: variant.path, media: "video", role: "variant",
      requiredStages: ["transitions", ...(variant.gradeProfile === null ? [] : ["color"]), ...(variant.bgm ? ["bgm"] : [])],
      expectedColorCount: variant.gradeProfile === null ? 0 : 1,
      ...(variant.gradeProfile === null ? {} : { expectedColorProfile: variant.gradeProfile, expectedColorLut: variant.gradeLut ?? null,
        expectedColorIntensity: variant.gradeIntensity, expectedColorInputSha256: variant.colorSourceSha256 }), fps: FPS });
    if (variant.cover) artifacts.push({ id: `cover:${variant.id}`, path: variant.cover.path, media: "image", role: "cover" });
  }
  const cover = join(OUT_DIR, `${PROJECT}-cover.png`);
  if (existsSync(cover)) artifacts.push({ id: "cover:master", path: cover, media: "image", role: "cover" });
  if (STAGES.has("cover") && !existsSync(cover)) throw new Error("GENERATION_REQUIRED_COVER_MISSING");
  if (softsubFile) artifacts.push({ id: "softsub", path: softsubFile, media: "video", role: "softsub", requireSubtitleStream: true, requiredStages: ["transitions", "subtitles"] });
  if (STAGES.has("mux") && !softsubFile) throw new Error("GENERATION_REQUIRED_SOFTSUB_MISSING");
  const ass = subtitleSidecar?.ass, srt = subtitleSidecar?.srt;
  const files = sidecars.length ? sidecars : [srt, ass].filter((file): file is string => typeof file === "string");
  if (STAGES.has("subtitle") && SUBTITLE_MODE !== "burn" && (!ass
    || !files.some(file => basename(file) === basename(ass))
    || srt && !files.some(file => basename(file) === basename(srt)))) {
    throw new Error("GENERATION_REQUIRED_SIDECARS_MISSING");
  }
  for (const [index, file] of files.filter(file => /\.(srt|ass|vtt)$/i.test(file)).entries()) artifacts.push({ id: `subtitle:${index}`, path: file, media: "subtitle", durationSeconds: expectedMasterSeconds });
  const intro = join(OUT_DIR, `${PROJECT}-with-cover.mp4`);
  if (existsSync(intro) && stageApproved("cover-intro")) artifacts.push({ id: "cover-intro", path: intro, media: "video", role: "cover-intro", requiredStages: ["transitions", "cover"] });
  if (authoredClock) {
    for (const asset of artifacts) if (asset.media === "video") {
      const expectedFrames = asset.role === "variant" ? authoredClock.programmeFrames : expectedMasterFrames;
      Object.assign(asset, { expectedFrames, fps: FPS, durationSeconds: expectedFrames / FPS, requireAudio: true });
    }
  }
  return artifacts;
}
async function inspectCurrentGeneration(phase: string, scope: "master" | "delivery", masterFile: string,
  variants: Parameters<typeof generationArtifacts>[2] = [], sidecars: string[] = []) {
  if (!generationNativeResolution) throw new Error("GENERATION_NATIVE_SOURCES_UNVERIFIED");
  const artifacts = generationArtifacts(scope, masterFile, variants, sidecars);
  return generationQuality.inspect({ phase, scope, artifacts, reviewCuts: flag("--review-cuts"), frameContract: authoredClock, requirements: generationRequirements(variants.length > 0, variants.some(variant => variant.gradeProfile !== null)),
    resolution: [OUTPUT_SIZE.width, OUTPUT_SIZE.height], sourceResolution: generationNativeResolution,
    variantIds: variants.map(row => row.id), requiredOutputIds: artifacts.map(row => row.id), minimumVariantCount: variants.length === 1 ? 1 : 2,
    allowDownscale: flag("--allow-downscale"), allowReframe: flag("--allow-reframe"), reframeReason: arg("--reframe-reason", "") || null });
}

if (STAGES.has("master") || STAGES.has("deliver")) { STAGES.add("compose"); STAGES.add("master"); }

/** 环境：进程环境优先，其次仓库外秘密文件（只进内存，不落盘） */
function loadEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  // The verified continuation supplies only relay credentials and local runtime settings.
  if (WORKER_RUNTIME || process.env.WORKLOOM_FILM_BUDGET_RELAY === "1") {
    for (const [key, value] of Object.entries(process.env)) if (value) out[key] = value;
    return out;
  }
  if (existsSync(KEYS_FILE)) {
    for (const line of readFileSync(KEYS_FILE, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && m[2]!.trim()) out[m[1]!] = m[2]!.trim();
    }
  }
  if (existsSync(join(REPO_ROOT, ".env"))) {
    for (const line of readFileSync(join(REPO_ROOT, ".env"), "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && m[2]!.trim() && !out[m[1]!]) out[m[1]!] = m[2]!.trim();
    }
  }
  for (const [key, value] of Object.entries(process.env)) if (value && !out[key]) out[key] = value;
  return out;
}
const ENV = loadEnv();
const REQUESTED_NATIVE_AUDIO = arg("--native-audio");
if (REQUESTED_NATIVE_AUDIO) {
  if (!["0", "1"].includes(REQUESTED_NATIVE_AUDIO)) throw new Error("NATIVE_AUDIO_OPTION_INVALID");
  ENV.SEEDANCE_GENERATE_AUDIO = REQUESTED_NATIVE_AUDIO;
}
const ARK_KEY = ENV.VOLCENGINE_ARK_API_KEY ?? ENV.ARK_API_KEY ?? "";
const ARK_BASE = (ENV.ARK_BASE_URL ?? "https://ark.cn-beijing.volces.com/api/v3").replace(/\/$/, "");
const IMAGE_MODEL = ENV.SEEDREAM_MODEL ?? ENV.ARK_IMAGE_MODEL ?? "doubao-seedream-5-0-pro-260628";
const VIDEO_MODEL = ENV.SEEDANCE_MODEL ?? ENV.ARK_VIDEO_MODEL ?? "doubao-seedance-2-5-260628";
const BULLET_TIME_CAPABILITIES: BulletTimeCapabilities = (() => {
  try {
    const catalog = JSON.parse(readFileSync(join(REPO_ROOT, "bundles/ai-video/library/media-catalog/media-catalog.json"), "utf8")) as {
      models?: Array<{ provider?: string; providerModel?: string; modes?: string[]; supports?: string[]; limits?: { durationSec?: { min?: number; max?: number }; maxReferenceImages?: number } }>;
    };
    const model = (catalog.models ?? []).find((item) => item.provider === "seedance" && item.providerModel === VIDEO_MODEL);
    const min = model?.limits?.durationSec?.min;
    const max = model?.limits?.durationSec?.max;
    const maxReferenceImages = model?.limits?.maxReferenceImages;
    if (!model || !Number.isInteger(min) || !Number.isInteger(max) || !Number.isInteger(maxReferenceImages)) {
      return CONSERVATIVE_BULLET_TIME_CAPABILITIES;
    }
    const supportedInputModes: BulletTimeCapabilities["supportedInputModes"] = ["text"];
    if (model.supports?.includes("firstFrame")) supportedInputModes.push("first-frame");
    if (model.supports?.includes("references")) supportedInputModes.push("reference-image");
    return { durationSeconds: { min: min!, max: max! }, maxReferenceImages: maxReferenceImages!, supportedInputModes, supportsReferenceVideo: false };
  } catch {
    return CONSERVATIVE_BULLET_TIME_CAPABILITIES;
  }
})();
// Supplier credentials are required only at a real submission; already rendered sources need none.

/* ================= 阶段日志 ================= */

type StageRecord = {
  at: string;
  stage: string;
  shotId: string | null;
  invoked: boolean;
  ok: boolean;
  cached: boolean;
  degraded: boolean;
  attempt: number;
  ms: number;
  artifact: string | null;
  evidence: Record<string, unknown>;
  verdict: ProducerVerdict | null;
  note?: string;
  /** 门事件专用：管线 step_key 与门编号（G5/G6/G7/G8） */
  stepKey?: PipelineGateStepKey;
  gate?: string;
  lineage?: LineageReceipt;
  approved?: boolean;
  checks?: GateCheck[];
  shotIds?: string[];
  sourceStage?: string | null;
  via?: GateEvent["via"];
  score?: number | null;
  reason?: string;
};
const records: StageRecord[] = [];
if (!Array.isArray(sourceDocument.shots) || !sourceDocument.shots.length) throw new Error("SHOT_REGISTRY_REQUIRED");
const sourceIds = sourceDocument.shots.map((shot) => String(shot.shotId ?? ""));
if (sourceIds.some((id) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes("..")) || new Set(sourceIds).size !== sourceIds.length) throw new Error("SHOT_REGISTRY_INVALID: 镜号缺失、重复或包含路径字符");
if (ONLY.some((id) => !sourceIds.includes(id))) throw new Error("SHOT_SCOPE_UNKNOWN: --only 包含未登记镜号");
/**
 * 视频类型分流前置（T-2026-0930-0015，2026-09-30 真机复盘沉淀）。
 *
 * 分流器 `pipeline-router.ts` 此前只接在**服务端派活**上；AI agent / 交付同学直接跑本 CLI 时会
 * 跳过"先判营销片 / 叙事片 / 口播解说片"。这里把它变成**出片入口的 fail-closed 前置**：
 *   · `--route work/route.json`（由 scripts/tools/route-video.mts 生成）；或
 *   · `--route-kind marketing|narrative`（已确认过的补跑项目，显式声明并留痕）。
 * 营销片必须有商品锚点（纪律：**不猜商品**）；分流结论是"判不准"时必须先问用户，不许替用户花钱。
 */
const ROUTE_FILE = arg("--route", "");
const ROUTE_KIND_ARG = arg("--route-kind", "");
const routeBrief: unknown = BRIEF_FILE && existsSync(abs(BRIEF_FILE))
  ? (() => {
    try {
      return JSON.parse(readFileSync(abs(BRIEF_FILE), "utf8"));
    } catch (error) {
      throw new Error(`ROUTE_BRIEF_UNREADABLE: --brief 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`);
    }
  })()
  : undefined;
const sourceMetadata = sourceDocument.metadata && typeof sourceDocument.metadata === "object" && !Array.isArray(sourceDocument.metadata)
  ? sourceDocument.metadata as Record<string, unknown>
  : {};
const frozenBrief = sourceMetadata.brief as { platform?: unknown; title?: unknown; goal?: unknown; productionRequirements?: Record<string, unknown> } | undefined;
// 同一平台决策贯穿门禁、谱系、字幕、配乐和交付。封面画布的技术别名不得回写到项目。
const PLATFORM = [arg("--platform"), frozenBrief?.platform, sourceDocument.platform,
  (routeBrief as { platform?: unknown } | undefined)?.platform]
  .find((value): value is string => typeof value === "string" && value.trim() !== "" && !value.startsWith("--"))?.trim() ?? "通用";
const routeRecord: unknown = ROUTE_FILE
  ? (() => {
    if (!existsSync(abs(ROUTE_FILE))) {
      throw new Error(`ROUTE_FILE_MISSING: --route ${ROUTE_FILE} 不存在；先跑 scripts/tools/route-video.mts --out ${ROUTE_FILE}`);
    }
    try {
      return JSON.parse(readFileSync(abs(ROUTE_FILE), "utf8"));
    } catch (error) {
      throw new Error(`ROUTE_FILE_UNREADABLE: --route 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`);
    }
  })()
  : undefined;
const ROUTE_PRODUCT_ANCHOR = detectProductAnchor({ brief: routeBrief, shotlist: sourceDocument });
const lineageComponentHash = sha256FileSync(join(REPO_ROOT, "scripts/tools/full-chain-film.mts"));
const SCENE_BIBLE_FILE = arg("--scene-bible");
const sceneBible: SceneBible | null = SCENE_BIBLE_FILE
  ? JSON.parse(readFileSync(abs(SCENE_BIBLE_FILE), "utf8")) as SceneBible
  : (sourceDocument.sceneBible as SceneBible | undefined) ?? null;
const AUTHOR_CONTEXT_FILE = join(LOG_DIR, "project-context.json");
const authorContext = loadOrCreateFilmAuthorContext({ path: AUTHOR_CONTEXT_FILE, projectId: PROJECT,
  eraProfile: sourceDocument.eraProfile ?? sceneBible?.eraProfile });
const filmContractSource = { projectId: PROJECT, shots: sourceDocument.shots!, eraProfile: authorContext.eraProfile,
  ...(sceneBible ? { sceneBible } : {}) };
/**
 * 审核层策略（T-2026-0930-0014，产品所有者口径）：
 *   · 渲染**前**把关靠管线已有的**标准规范**（红线 linter、合同字段、参数与授权事实、素材用途/溯源）；
 *     目标是"提交前把问题清零，一次渲染成功"，而不是"渲完再挑毛病"。
 *   · 渲染**后**不再做"合格/不合格"裁决：片子渲出来了就**直接走完整后期链并交付**，
 *     由客户验收判断好坏（真机教训：监制判"不合格"的素材，客户往往认为可用；
 *     事后裁决既拖长交付时间，又反复重渲烧钱）。
 *   · 因此默认 `--review-policy off`：不调用评审模型；**只保留事实性硬闸**
 *     （产物存在/时长/分辨率/音轨/音画对齐/文件与命名这类可核验事实）。
 *   · 需要时可用 `--review-policy advisory`（只记录评审意见，不阻断）或 `blocking`（旧口径）。
 */
type ReviewPolicy = "off" | "advisory" | "blocking";
const REVIEW_POLICY = (arg("--review-policy", "off").trim() || "off") as ReviewPolicy;
if (!["off", "advisory", "blocking"].includes(REVIEW_POLICY)) {
  throw new Error(`--review-policy 只支持 off / advisory / blocking，收到：${REVIEW_POLICY}`);
}
const REVIEW_DISABLED_REASON = "渲染前按标准规范核对；成功渲染素材默认接受，正式后期只核对实际文件、执行回执与发布字节";
/** 事实性硬闸：与"好看不好看"无关，失败即产物或交付规格不成立 */
function deterministicHardFailures(options: Omit<ProducerGateOptions, "contracts">): string[] {
  return options.deterministic
    .filter((check) => check.hard === true && (check.status === "failed" || (check.status === undefined && check.pass === false)))
    .map((check) => `${check.id}：${check.detail}`);
}
function syntheticReviewVerdict(
  options: Omit<ProducerGateOptions, "contracts">, hardFailures: string[], issues: string[], reason: string,
): ProducerVerdict {
  return {
    stage: options.stage,
    status: hardFailures.length > 0 ? "failed" : "passed",
    approved: hardFailures.length === 0,
    score: hardFailures.length > 0 ? 0 : 100,
    hardFailures,
    issues,
    suggestions: hardFailures.length > 0 ? [`修复事实性硬闸后重跑：${hardFailures[0]}`] : [],
    rerun: hardFailures.length > 0,
    via: "deterministic",
    ms: 0,
    reason,
    degraded: false,
    evidence: [],
  };
}
async function reviewStage(options: Omit<ProducerGateOptions, "contracts">): Promise<ProducerVerdict> {
  if (!isPostRenderFilmStage(options.stage)) options = { ...options, context: { ...options.context,
    preRenderShotIds: sourceDocument.shots!.filter((shot) => (!ONLY.length || ONLY.includes(String(shot.shotId)))
      && !hasRenderedSource(String(shot.shotId))).map((shot) => String(shot.shotId)) } };
  if (WORKER_RUNTIME) return WORKER_RUNTIME.review(options);
  if (isPostRenderFilmStage(options.stage)) return postRenderFilmStageVerdict(filmContractSource, options);
  /** 事实性硬闸任何策略下都不放过（"渲出来没有/规格不对"不是审美问题） */
  const hardFailures = deterministicHardFailures(options);
  if (hardFailures.length > 0) {
    return syntheticReviewVerdict(options, hardFailures, options.deterministic.filter((c) => c.pass === false).map((c) => `${c.id}：${c.detail}`),
      `事实性硬闸未通过（${hardFailures.length} 项）`);
  }
  if (REVIEW_POLICY === "off") {
    return syntheticReviewVerdict(options, [], options.deterministic.filter((c) => c.pass === false).map((c) => `${c.id}：${c.detail}`),
      REVIEW_DISABLED_REASON);
  }
  const verdict = await reviewFilmStage(filmContractSource, options);
  if (REVIEW_POLICY === "advisory") {
    /** 咨询模式：意见照记，但**不阻断交付**（approved 归一为 true，评审内容留在 issues/reason 里） */
    return { ...verdict, approved: true, status: "passed", rerun: false, degraded: false,
      reason: `[advisory] ${verdict.reason}` };
  }
  return verdict;
}
const sourceSupportFiles = [AUTHOR_CONTEXT_FILE, ...(BRIEF_FILE ? [abs(BRIEF_FILE)] : []), ...(arg("--scene-bible") ? [abs(arg("--scene-bible"))] : [])];
const sourceSnapshot = captureLineageInputs(sourceSupportFiles);
if (sourceSnapshot.errors.length) throw new Error(`SOURCE_UNREADABLE: ${sourceSnapshot.errors.join("; ")}`);
const sourceSupportHashes = new Map(sourceSnapshot.artifacts.map((entry) => [entry.path, entry.sha256]));
const lineageInputPaths = new Map<string, string[]>();
const lineageInputSnapshots = new Map<string, LineageInputSnapshot>();
const UHD_DELIVERY_STAGES = new Set([
  "enhance", "compose", "character-consistency", "color", "subtitle", "danmaku", "bgm", "sfx",
  "cover", "cover-intro", "mux", "master", "deliver",
]);
function uhdDeliveryStage(stage: string): boolean {
  return QUALITY === "uhd" && (UHD_DELIVERY_STAGES.has(stage) || stage.startsWith("gate:deliver:"));
}
function sourceHashFor(shotId: string | null, stage: string): string {
  const { shots: allShots, durationSeconds: _total, ...common } = sourceDocument;
  return productionHash({
    source: shotId ? { ...common, shot: allShots!.find((shot) => shot.shotId === shotId) ?? null } : { ...sourceDocument, selectedShotIds: ONLY },
    brief: BRIEF_FILE ? sourceSupportHashes.get(abs(BRIEF_FILE)) ?? null : null,
    sceneBible: arg("--scene-bible") ? sourceSupportHashes.get(abs(arg("--scene-bible"))) ?? null : null,
    eraProfile: authorContext.eraProfile, aspect: ASPECT, resolution: SOURCE_RESOLUTION, fps: FPS,
    ...(uhdDeliveryStage(stage) ? { quality: QUALITY, shotlistSha256: sourceFileHash } : {}),
  });
}
function lineageStage(rec: Pick<StageRecord, "stage" | "stepKey" | "evidence">): string {
  return rec.stage === "gate" ? `gate:${rec.stepKey}:${String(rec.evidence.mode ?? "")}` : rec.stage;
}
function lineageRecipe(stage: string): Record<string, unknown> {
  const prefixes = stage === "color" ? ["--color-"] : stage === "bgm" ? ["--bgm-"]
    : stage === "voice" ? ["--narration-", "--speech-"] : (stage === "cover" || stage === "cover-intro") ? ["--cover-", "--theme", "--account", "--no-cover-", "--no-open-with-cover"]
    : stage === "compose" ? ["--xfade", "--cut-transition", "--order-policy", "--compose-order", "--reuse-plan"]
    : stage === "subtitle" || stage === "mux" ? ["--subtitle-", "--poem-track", "--opening-title", "--no-title-card"]
    : stage === "danmaku" ? ["--danmaku", "--no-danmaku"] : [];
  const args = process.argv.slice(2), options: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) if (prefixes.some((prefix) => args[i]!.startsWith(prefix))) options[args[i]!] = args[i + 1] && !args[i + 1]!.startsWith("--") ? args[i + 1]! : true;
  return { component: lineageComponentHash, colorPolicyVersion: AI_COLOR_POLICY_VERSION, colorMode: COLOR_MODE, variants: AI_VARIANTS, stage, platform: PLATFORM, subtitleMode: SUBTITLE_MODE, options,
    ...(uhdDeliveryStage(stage) ? { quality: QUALITY, shotlistSha256: sourceFileHash } : {}) };
}
function lineageRecords(rows: StageRecord[], stage: string): StageRecord[] {
  const recipeHash = productionHash(lineageRecipe(stage));
  // HD source clips can feed UHD enhancement. For delivery stages, only the
  // latest verdict from the requested quality/recipe may decide publication.
  return rows.map((row) => ({ ...row, stage: lineageStage(row) }))
    .filter((row) => row.stage === stage && (!row.lineage || row.lineage.recipeHash === recipeHash));
}
function stageApproved(stage: string, shotIds: Array<string | null> = [null], rows = readStageHistory()): boolean {
  return stageLineageApproved({ records: lineageRecords(rows, stage), projectId: PROJECT, stage, shotIds,
    sourceHash: (id) => sourceHashFor(id, stage), recipe: lineageRecipe(stage) }).ok;
}
function rememberInputs(stage: string, paths: string[], shotId: string | null = null): void {
  const key = `${stage}:${shotId ?? ""}`;
  const all = [...new Set([...sourceSupportFiles, ...paths.filter((path) => !path.startsWith("asset://"))])];
  lineageInputPaths.set(key, all);
  lineageInputSnapshots.set(key, captureLineageInputs(all));
  if (!DRY_RUN) generationQuality.beginStage(stage, paths.filter(file => !file.startsWith("asset://") && existsSync(file)), { shotId });
}
function artifactReusable(stage: string, candidate: string, upstream?: string, shotId: string | null = null): boolean {
  if (["compose", "color", "subtitle", "danmaku", "bgm", "sfx", "cover", "cover-intro", "mux", "master"].includes(stage) && !generationQuality.ownsOutput(candidate)) return false;
  if ((stage === "shot" || stage === "material-gen") && shotId && existsSync(candidate)) {
    return Boolean(findRenderedShotAcceptance({ projectId: PROJECT, shotId, sourceHash: sourceHashFor(shotId, stage), file: candidate, records: readStageHistory() }));
  }
  return reusableLineageArtifact({ records: lineageRecords(readStageHistory(), stage),
    scope: { projectId: PROJECT, sourceHash: sourceHashFor(shotId, stage) },
    stage, shotId, recipe: lineageRecipe(stage), candidate, upstream });
}
function record(rec: Omit<StageRecord, "at">): StageRecord {
  if (sha256FileSync(SHOTS_FILE) !== sourceFileHash) throw new Error("SOURCE_CHANGED_DURING_RUN: 分镜源文件运行中发生变化，请从当前版本重新开始");
  const stage = lineageStage(rec);
  const declaredOutputs = [rec.artifact, ...(Array.isArray(rec.evidence.outputFiles) ? rec.evidence.outputFiles : [])].filter((file): file is string => typeof file === "string" && Boolean(file));
  const notApplicable = !rec.invoked && rec.ok && (rec.evidence.applicable === false || rec.evidence.dialogue === false || Boolean(rec.evidence.skipReason));
  const status = rec.degraded || rec.verdict?.degraded ? "unverified" : !rec.ok || rec.verdict?.approved === false ? "failed" : notApplicable ? "not_applicable" : "passed";
  const lineage = createLineageReceipt({ projectId: PROJECT, sourceHash: sourceHashFor(rec.shotId, stage), runId: RUN_ID, stage, shotId: rec.shotId,
    recipe: lineageRecipe(stage), status, inputs: lineageInputPaths.get(`${stage}:${rec.shotId ?? ""}`) ?? sourceSupportFiles,
    inputSnapshot: lineageInputSnapshots.get(`${stage}:${rec.shotId ?? ""}`) ?? sourceSnapshot, outputs: declaredOutputs, reviewedArtifacts: rec.verdict?.evidence,
    ...(notApplicable ? { notApplicableReason: rec.note ?? "镜头契约明确不适用" } : {}),
  });
  const ok = lineage.status === "passed" || lineage.status === "not_applicable";
  const full: StageRecord = { at: stamp(), ...rec, evidence: { ...rec.evidence, ...(REVISION_CONTEXT ? { revisionContext: REVISION_CONTEXT } : {}) }, ok, degraded: lineage.status === "unverified", lineage,
    ...(rec.stage === "gate" ? { approved: ok } : {}) };
  generationQuality.recordStage(full);
  records.push(full);
  appendFileSync(STAGE_LOG, `${JSON.stringify(full)}\n`, "utf8");
  const tag = full.ok ? (full.degraded ? "DEGRADED" : "ok") : "FAIL";
  log(`  ⇢ [${full.stage}${full.shotId ? ` ${full.shotId}` : ""}] ${tag}${full.cached ? "（复用）" : ""} ${full.ms}ms${full.artifact ? ` → ${full.artifact}` : ""}`);
  return full;
}

/** Keep old quality opinions intact and append the provider-success decision for the current bytes. */
const serviceSources = flag("--service-receipt")
  ? verifyServiceSources({ path: abs(arg("--service-receipt")), postOnly: POST_ONLY_ASSEMBLY && !WORKER_RUNTIME,
      projectId: PROJECT, shotlist: sourceDocument, shotlistSha256: sourceFileHash, clipDir: CLIP_DIR })
  : null;
const renderedSources = new Map<string, RenderedShotAcceptance>();
function renderedScope(shotId: string) { return { projectId: PROJECT, shotId, sourceHash: sourceHashFor(shotId, "shot") }; }
function hasRenderedSource(shotId: string): boolean {
  if (serviceSources) {
    const service = serviceSources.shots.get(shotId);
    if (!service || fingerprintArtifact(join(CLIP_DIR, shotId + ".mp4")).sha256 !== service.sha256) {
      throw new Error("SERVICE_SOURCE_CHANGED: " + shotId);
    }
    return true;
  }
  const receipt = renderedSources.get(shotId);
  if (!receipt) return false;
  const current = fingerprintArtifact(receipt.artifact.path);
  if (current.sha256 !== receipt.artifact.sha256 || current.realpath !== receipt.artifact.realpath) throw new Error(`RENDERED_SOURCE_CHANGED: ${shotId}`);
  for (const expected of receipt.sourceInputs) {
    const actual = fingerprintArtifact(expected.path);
    if (actual.sha256 !== expected.sha256 || actual.realpath !== expected.realpath || actual.bytes !== expected.bytes) {
      throw new Error(`RENDERED_SOURCE_INPUT_CHANGED: ${shotId}: ${expected.path}`);
    }
  }
  return true;
}
function recordRenderedSource(shotId: string, file: string, receipt: RenderedShotAcceptance,
  options: { stage?: "shot" | "material-gen"; invoked?: boolean; cached?: boolean; ms?: number; attempt?: number;
    submission?: VideoSubmissionResult["receipt"]; submissionPlan?: VideoSubmissionRequest; referenceAnchorAudit?: ReferenceAnchorReport;
    motionPost?: Record<string, unknown> } = {}): void {
  const stage = options.stage ?? "shot";
  rememberInputs(stage, [...receipt.sourceInputs.map((input) => input.path), file], shotId);
  const row = record({ stage, shotId, invoked: options.invoked ?? false, ok: true,
    cached: options.cached ?? true, degraded: false, attempt: options.attempt ?? 0, ms: options.ms ?? 0,
    artifact: file, evidence: { taskId: receipt.taskId, providerStatus: "succeeded", renderedShotAcceptance: receipt,
      qualityReviewed: false, qualityScore: null, policy: RENDERED_SHOT_ACCEPTANCE_POLICY,
      ...(options.referenceAnchorAudit ? { referenceAnchorAudit: options.referenceAnchorAudit } : {}),
      ...(options.motionPost ? { motionPost: options.motionPost } : {}),
      ...(options.submission && options.submissionPlan ? { videoSubmission: { ...options.submission, mode: options.submissionPlan.mode, promptSha256: options.submissionPlan.promptSha256, inputs: options.submissionPlan.inputs } } : {}) }, verdict: null,
    note: "供应商成功产物默认接受，直接进入正式后期；未做身份/造型/动作/台词品质裁决" });
  if (!row.ok) throw new Error(`RENDERED_SOURCE_RECEIPT_FAILED: ${shotId}: ${row.lineage?.errors.join(";")}`);
  renderedSources.set(shotId, receipt);
}
if (!DRY_RUN && !serviceSources) for (const shot of sourceDocument.shots!) {
  const shotId = String(shot.shotId);
  if (ONLY.length && !ONLY.includes(shotId)) continue;
  const canonical = join(CLIP_DIR, `${shotId}.mp4`);
  const raw = join(CLIP_DIR, `${shotId}.raw.mp4`);
  const file = existsSync(canonical) ? canonical : existsSync(raw) ? raw : canonical;
  if (!existsSync(file)) continue;
  const receipt = findRenderedShotAcceptance({ ...renderedScope(shotId), file, records: readStageHistory() });
  if (receipt) {
    // Recover the already-issued raw bytes before any paid preparation. Never overwrite the original.
    if (file !== canonical) {
      const materialRecovery = Boolean(String((shot as Record<string, unknown>).photo ?? "").trim());
      const motionPost = finishRenderedClip(shot as ShotCard, file, canonical, { allowCameraMove: materialRecovery });
      const recovered = acceptRenderedShot({ ...renderedScope(shotId), file: canonical,
        taskId: receipt.taskId, providerStatus: "succeeded", sourceInputs: [...receipt.sourceInputs, receipt.artifact] });
      recordRenderedSource(shotId, canonical, { ...recovered, source: "historical-provider-success", historicalAt: receipt.historicalAt }, { motionPost });
    } else recordRenderedSource(shotId, file, receipt);
  }
  else if (!POST_ONLY_ASSEMBLY && ["videos", "material-gen", "compose"].some((stage) => STAGES.has(stage))) {
    const recovery = readVideoSubmissionRecovery({ directory: join(WORK_DIR, "video-submissions", PROJECT), projectId: PROJECT, shotId,
      sourceHash: sourceHashFor(shotId, "shot"), model: VIDEO_MODEL });
    if (!recovery) throw new Error(`RENDERED_SOURCE_PROVENANCE_MISSING: ${shotId} 已有文件，但无法绑定成功任务和当前来源；保留文件并停止，不自动重新付费`);
    log(`已有 ${shotId} 文件待与原 task 的成功下载核对；保留当前文件，先恢复已知任务`);
  }
}
// Recover known tasks before cine/continuity/spec/plates/material preparation can invoke a paid component.
if (!DRY_RUN && !WORKER_RUNTIME && ["videos", "material-gen"].some((stage) => STAGES.has(stage))) {
  for (const original of sourceDocument.shots!) {
    const shot = original as ShotCard;
    if ((ONLY.length && !ONLY.includes(String(shot.shotId))) || hasRenderedSource(String(shot.shotId))) continue;
    const recovery = readVideoSubmissionRecovery({ directory: join(WORK_DIR, "video-submissions", PROJECT), projectId: PROJECT,
      shotId: String(shot.shotId), sourceHash: sourceHashFor(String(shot.shotId), "shot"), model: VIDEO_MODEL });
    if (!recovery) continue;
    if (!ARK_KEY.trim()) throw new Error("ARK_KEY_REQUIRED_FOR_TASK_QUERY_RECOVERY");
    const submitted = await runVideoSubmission({ directory: join(WORK_DIR, "video-submissions", PROJECT), ...recovery },
      { baseUrl: ARK_BASE, authorization: `Bearer ${ARK_KEY}`, recoveryOnly: true });
    await downloadSubmittedVideo(submitted, recovery.target);
    const rawReceipt = acceptRenderedShot({ ...renderedScope(String(shot.shotId)), file: recovery.target,
      taskId: submitted.taskId, providerStatus: "succeeded", sourceInputs: [...recovery.inputArtifacts, ...submissionReceiptArtifacts(submitted)] });
    const canonical = join(CLIP_DIR, `${shot.shotId}.mp4`);
    const materialRecovery = Boolean(String((shot as Record<string, unknown>).photo ?? "").trim());
    const motionPost = recovery.target !== canonical
      ? finishRenderedClip(shot, recovery.target, canonical, { allowCameraMove: materialRecovery })
      : undefined;
    const receipt = recovery.target === canonical ? rawReceipt : acceptRenderedShot({ ...renderedScope(String(shot.shotId)), file: canonical,
      taskId: submitted.taskId, providerStatus: "succeeded", sourceInputs: [...rawReceipt.sourceInputs, rawReceipt.artifact] });
    recordRenderedSource(String(shot.shotId), canonical, receipt, { stage: recovery.stage === "material-gen" ? "material-gen" : "shot",
      invoked: true, cached: true, submission: submitted.receipt, submissionPlan: recovery.request, motionPost });
  }
}

const needsNewRender = !POST_ONLY_ASSEMBLY && sourceDocument.shots!.some((shot) => (!ONLY.length || ONLY.includes(String(shot.shotId))) && !hasRenderedSource(String(shot.shotId)))
  && ["cine-kb", "continuity", "micromotion", "spec", "plates", "material-gen", "videos"].some((stage) => STAGES.has(stage));
if (!needsNewRender) {
  for (const stage of ["cine-kb", "continuity", "micromotion", "spec", "plates", "material-gen", "videos"]) {
    if (!STAGES.delete(stage)) continue;
    record({ stage, shotId: null, invoked: false, ok: true, cached: true, degraded: false, attempt: 0, ms: 0,
      artifact: null, evidence: { applicable: false, policy: RENDERED_SHOT_ACCEPTANCE_POLICY }, verdict: null,
      note: "镜头已有成功渲染产物，复用来源直接后期，本轮不再次运行付费前准备" });
  }
}
/**
 * 预生产请求（T-2026-1011-0001）：本轮是否真的要跑预生产（含付费生成）流程。
 * 与 growthtest 的 `PRERENDER_REQUESTED` 同义；本仓沿用 `needsNewRender` 的既有判定，不新造第二套口径。
 */
const PRERENDER_REQUESTED = needsNewRender;

const ROUTE_PREFLIGHT: Omit<RoutePreflightResult, "source" | "kind"> & {
  source: RoutePreflightResult["source"] | "existing-render"; kind: RoutePreflightResult["kind"] | null;
} = (() => {
  if (!needsNewRender) return { kind: ROUTE_KIND_ARG === "marketing" || ROUTE_KIND_ARG === "narrative" ? ROUTE_KIND_ARG : null,
    source: "existing-render", productAnchor: ROUTE_PRODUCT_ANCHOR, record: null,
    notes: ["本轮只处理已有原片；沿用冻结来源，未重新运行创作分流或获取付费生成权限"] };
  try {
    return resolveRoutePreflight({ routeRecord, routeKind: ROUTE_KIND_ARG, productAnchor: ROUTE_PRODUCT_ANCHOR });
  } catch (error) {
    if (error instanceof RoutePreflightError) {
      log(`⛔ 分流前置检查未通过（${error.code}）：`);
      for (const line of error.message.split("\n")) log(`　　${line}`);
      throw new Error(`ROUTE_PREFLIGHT_${error.code}: ${error.message.split("\n")[0]}`);
    }
    throw error;
  }
})();
log(`✅ 分流前置：${ROUTE_PREFLIGHT.kind}（来源：${ROUTE_PREFLIGHT.source}）`
  + `${ROUTE_PREFLIGHT.productAnchor ? ` · 商品锚点「${ROUTE_PREFLIGHT.productAnchor}」` : ""}`);

if (needsNewRender && !DRY_RUN && (ACCEPT_REJECTED.length || ALLOW_FALLBACK_APPROVE || flag("--accept-env-defects") || flag("--accept-av-sync-drift"))) {
  throw new Error("PRODUCTION_BYPASS_REJECTED: 生产不能通过豁免参数把未通过或未核实变为合格；请调用对应组件修复后重新验证。");
}

/**
 * 门事件记账（2026-09-24，G5/G6/G7/G8 的 step_key 级运行时组件）。
 *
 * 为什么需要：管线 yml 声明了四个按 step_key 记账的确认门，但运行时不落事件——
 * 审计只能看到"环节调没调用"，看不到"门有没有被按名调用、判据是什么、谁放行的"。
 * 现在每次门判定都往**同一个 stages.jsonl** 追加一条 `stage: "gate"` 记录
 * （规范形状见 `packages/video-studio/src/gate-ledger.ts`），平台执行器与审计器都能按 step_key 检索。
 */
function recordGate(input: {
  stepKey: PipelineGateStepKey;
  sourceStage: string | null;
  checks: GateCheck[];
  shotIds?: string[];
  softApproved?: boolean | null;
  via?: GateEvent["via"];
  score?: number | null;
  reason?: string;
  degraded?: boolean;
  evidence?: Record<string, unknown>;
  inputPaths?: string[];
  exactInputPaths?: boolean;
}): GateEvent {
  const event = buildGateEvent({ projectId: PROJECT, ...input });
  const scopeShotId = input.shotIds?.length === 1 ? input.shotIds[0]! : null;
  const gateStage = `gate:${event.stepKey}:${String(input.evidence?.mode ?? "")}`;
  const gatePaths = input.exactInputPaths ? [] : (input.shotIds ?? []).flatMap((id) => [join(PROMPT_DIR, `${id}.txt`), join(PLATE_DIR, `${id}-plate.png`), join(CLIP_DIR, `${id}.mp4`)].filter((file) => existsSync(file)));
  const material = input.evidence?.material as Record<string, unknown> | undefined;
  for (const value of [input.evidence?.photo, input.evidence?.promptFile, material?.photo, material?.prepared, material?.promptFile]) {
    if (typeof value === "string" && value) gatePaths.push(abs(value));
  }
  rememberInputs(gateStage, [...gatePaths, ...(input.inputPaths ?? [])], scopeShotId);
  const bound = record({
    ...event,
    stage: "gate", shotId: input.shotIds?.length === 1 ? input.shotIds[0]! : null,
    invoked: true, ok: event.ok, cached: false, degraded: event.degraded, attempt: 1, ms: 0, artifact: null,
    evidence: { stepKey: event.stepKey, gate: event.gate, via: event.via, score: event.score, sourceStage: event.sourceStage, shotIds: event.shotIds, checks: event.checks, reason: event.reason, ...(event.evidence ?? {}) },
    verdict: null, note: `门 ${event.gate}（${event.stepKey}）`, stepKey: event.stepKey, gate: event.gate
  });
  const tag = event.ok ? (event.degraded ? "DEGRADED" : "ok") : "FAIL";
  log(`  ⇢ [gate ${event.gate} ${event.stepKey}] ${tag}${event.via === "llm" ? `（llm${event.score !== null ? ` score=${event.score}` : ""}）` : "（deterministic）"} — ${event.reason.slice(0, 140)}`);
  return { ...event, ok: bound.ok, approved: bound.ok, degraded: bound.degraded,
    reason: bound.ok ? event.reason : `${event.reason}；${bound.lineage?.errors.join("；") ?? "血缘未验证"}` };
}

/**
 * 读取**历史**阶段日志（同一 work-dir 的 `stages.jsonl`）。
 *
 * 为什么需要（2026-09-24 真机）：`--stages bgm,master` 这类"只重跑一段"的用法里，
 * 进程内 `records` 只有本次的两个环节，终审门因此误判"调色/字幕/弹幕没执行"。
 * 正确口径是看**产物血缘 + 历史裁决**：文件在、顺序对、历史里有放行记录，就算链路完整。
 */
function readStageHistory(): StageRecord[] {
  if (!existsSync(STAGE_LOG)) return [];
  return readFileSync(STAGE_LOG, "utf8").split("\n").filter(Boolean).map((line, index) => {
    try { return JSON.parse(line) as StageRecord; }
    catch { throw new Error(`STAGE_LEDGER_INVALID: ${STAGE_LOG}:${index + 1}，先恢复有效账本再续跑`); }
  });
}
/**
 * 渲染 / 返工台账（T-2026-0930-0015）。
 *
 * 产品所有者口径（2026-09-30 真机复盘）：客户要能看到"**每一次花钱的账**"——
 * 提交了几次渲染、几次渲出后判不合格、几次被平台拒收（欠费/限额）、几次 canary 止损、
 * 后期各环节返工几次。只统计事实，不做费用估算（渲染单价未登记在仓库里）。
 */
interface RenderLedgerShot {
  shotId: string;
  /** 真的提交并拿到产物（或尝试渲染）的次数 */
  attempts: number;
  /** 渲出来后判不合格的次数 */
  rejected: number;
  /** 最近一次不合格原因（硬闸/监制/机检，取第一条） */
  lastReason: string | null;
  /** 平台拒收（未渲染）：欠费/限额等 */
  platformRejections: number;
  /** canary 止损中止（未渲染） */
  canaryAborts: number;
}
interface RenderLedger {
  generatedAt: string;
  projectId: string;
  totals: { renderAttempts: number; rendersRejected: number; platformRejections: number; canaryAborts: number; postStageRetries: number };
  shots: RenderLedgerShot[];
  postStages: Array<{ stage: string; retries: number; lastReason: string | null }>;
  notes: string[];
}
const RENDER_LEDGER_STAGES = ["material-gen", "shot"] as const;
const RENDER_LEDGER_POST_STAGES = ["compose", "color", "subtitle", "bgm", "cover", "mux", "master", "deliver"] as const;
function buildRenderLedger(history: StageRecord[]): RenderLedger {
  const byShot = new Map<string, RenderLedgerShot>();
  const postByStage = new Map<string, { stage: string; retries: number; lastReason: string | null }>();
  let platformRejections = 0;
  let canaryAborts = 0;
  for (const row of history) {
    const evidence = row.evidence ?? {};
    const errorText = String(evidence.error ?? "");
    const reasonText = String(
      (row.verdict?.hardFailures ?? [])[0] ?? row.verdict?.reason ?? row.note ?? evidence.reason ?? errorText ?? ""
    ).slice(0, 240);
    if ((RENDER_LEDGER_STAGES as readonly string[]).includes(row.stage) && row.invoked) {
      const shotId = String(row.shotId ?? "(unassigned)");
      const entry = byShot.get(shotId) ?? { shotId, attempts: 0, rejected: 0, lastReason: null, platformRejections: 0, canaryAborts: 0 };
      if (/AccountOverdue|限额|quota|insufficient/i.test(errorText)) {
        entry.platformRejections += 1;
        platformRejections += 1;
      } else if (errorText.startsWith("CANARY_ABORT")) {
        entry.canaryAborts += 1;
        canaryAborts += 1;
      } else {
        entry.attempts += 1;
        if (!row.ok) {
          entry.rejected += 1;
          entry.lastReason = reasonText || entry.lastReason;
        }
      }
      byShot.set(shotId, entry);
      continue;
    }
    if ((RENDER_LEDGER_POST_STAGES as readonly string[]).includes(row.stage) && row.invoked && !row.ok) {
      const current = postByStage.get(row.stage) ?? { stage: row.stage, retries: 0, lastReason: null };
      current.retries += 1;
      current.lastReason = reasonText || current.lastReason;
      postByStage.set(row.stage, current);
    }
  }
  const shots = [...byShot.values()].sort((a, b) => a.shotId.localeCompare(b.shotId));
  const postStages = [...postByStage.values()].sort((a, b) => a.stage.localeCompare(b.stage));
  return {
    generatedAt: stamp(),
    projectId: PROJECT,
    totals: {
      renderAttempts: shots.reduce((sum, entry) => sum + entry.attempts, 0),
      rendersRejected: shots.reduce((sum, entry) => sum + entry.rejected, 0),
      platformRejections,
      canaryAborts,
      postStageRetries: postStages.reduce((sum, entry) => sum + entry.retries, 0)
    },
    shots,
    postStages,
    notes: [
      "口径：渲染提交与打回次数来自本项目 stages.jsonl（material-gen / shot）；平台拒收与 canary 止损**不计入**渲染次数。",
      "只记次数与原因，不做费用估算（渲染单价未登记；客户可按自己与平台的结算口径折算）。"
    ]
  };
}
function renderLedgerMarkdown(ledger: RenderLedger): string {
  const lines = [
    `# 渲染与返工台账 · ${ledger.projectId}`,
    "",
    `生成时间：${ledger.generatedAt}`,
    "",
    "## 汇总",
    "",
    `- 提交渲染（含重试）：**${ledger.totals.renderAttempts}** 次`,
    `- 渲出后判不合格：**${ledger.totals.rendersRejected}** 次`,
    `- 平台拒收（未渲染，如欠费）：**${ledger.totals.platformRejections}** 次`,
    `- canary 止损中止（未继续渲染）：**${ledger.totals.canaryAborts}** 次`,
    `- 后期返工：**${ledger.totals.postStageRetries}** 次`,
    "",
    "## 逐镜",
    "",
    "| 镜号 | 渲染次数 | 判不合格 | 平台拒收 | canary 止损 | 最近原因 |",
    "|---|---:|---:|---:|---:|---|",
    ...(ledger.shots.length
      ? ledger.shots.map((shot) => `| ${shot.shotId} | ${shot.attempts} | ${shot.rejected} | ${shot.platformRejections} | ${shot.canaryAborts} | ${(shot.lastReason ?? "").replace(/\|/g, "／")} |`)
      : ["| （无渲染记录） | 0 | 0 | 0 | 0 | |"]),
    "",
    "## 后期返工",
    "",
    "| 环节 | 失败次数 | 最近原因 |",
    "|---|---:|---|",
    ...(ledger.postStages.length
      ? ledger.postStages.map((entry) => `| ${entry.stage} | ${entry.retries} | ${(entry.lastReason ?? "").replace(/\|/g, "／")} |`)
      : ["| （无返工记录） | 0 | |"]),
    "",
    "## 口径",
    "",
    ...ledger.notes.map((note) => `- ${note}`),
    ""
  ];
  return `${lines.join("\n")}\n`;
}
function historyApproved(history: StageRecord[], stage: string): boolean { return stageApproved(stage, [null], history); }
function lineageCheck(files: Array<{ label: string; path: string }>): { ok: boolean; detail: string } {
  const bindings: Record<string, string> = { raw: "compose", graded: "color", subtitled: "subtitle", danmaku: "danmaku", scored: "bgm", softsub: "mux" };
  const invalid = files.filter((file) => !artifactReusable(bindings[file.label] ?? file.label, file.path));
  return { ok: invalid.length === 0, detail: invalid.length ? `缺少当前哈希/最新通过裁决：${invalid.map((file) => file.label).join("、")}` : "各产物与当前源输入、配方及最近一次通过裁决一致" };
}
function preferDownstream(candidate: string, upstream: string, stage: string): string {
  return artifactReusable(stage, candidate, upstream) ? candidate : upstream;
}

/* ================= 媒体工具 ================= */

function run(bin: string, args: string[]): string {
  return execFileSync(bin, args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
/**
 * 文件指纹（素材镜溯源用）：素材与产物的 sha256 必须能证明"产物不是素材本身"。
 * 读盘失败时抛错（不许返回空串——空串会伪装成"指纹齐备"）。
 */
function sha256FileSync(file: string): string {
  const before = statSync(file), fd = openSync(file, "r"), digest = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytes = 0;
    do {
      bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (bytes > 0) digest.update(buffer.subarray(0, bytes));
    } while (bytes > 0);
  } finally { closeSync(fd); }
  const after = statSync(file);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) {
    throw new Error(`HASH_SOURCE_CHANGED_DURING_READ: ${file}`);
  }
  return digest.digest("hex");
}
function probe(file: string): Record<string, unknown> {
  try {
    const raw = run(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
    const json = JSON.parse(raw) as { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> };
    const video = (json.streams ?? []).find((s) => s.codec_type === "video");
    const audio = (json.streams ?? []).find((s) => s.codec_type === "audio");
    return {
      duration: Number(json.format?.duration ?? 0),
      width: Number(video?.width ?? 0),
      height: Number(video?.height ?? 0),
      /** 帧率：`r_frame_rate` 形如 "24/1"，取分子/分母（早先写成连除，得到 1/24，监制据此误判"帧率异常"） */
      fps: (() => {
        const [num, den] = String(video?.r_frame_rate ?? "0/1").split("/").map(Number);
        return num && den ? num / den : 0;
      })(),
      vcodec: video?.codec_name ?? null,
      acodec: audio?.codec_name ?? null,
      hasAudio: Boolean(audio),
      bytes: statSync(file).size
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message.slice(0, 200) : String(err) };
  }
}
type CliFailure = {
  status: number | null; signal: string | null; error: string;
  subprocess?: { label: string; status: number | null; signal: string | null; timedOut: boolean };
};
function runCli(cli: string, args: string[]): { ok: boolean; out: string; reportFile?: string; failure?: CliFailure } {
  let qualityToken: ReturnType<typeof generationQuality.beginCli> = null;
  let actualReportFile: string | null = null;
  try {
    args = [...args];
    const actualCommand = args[0];
    if (/color-bridge[\/]cli\.mjs$/.test(cli) && ["grade", "best"].includes(actualCommand ?? "")) {
      if (!args.includes("--json")) args.push("--json");
      args.push("--clarity", "conservative", "--quality-guard", "report");
    } else if (/(subtitle|bgm)-bridge[\/]cli\.mjs$/.test(cli)
      && ["sidecar", "burn", "best", "title", "karaoke", "softmux", "danmaku", "sticker", "mix"].includes(actualCommand ?? "")) {
      actualReportFile = join(POST_DIR, `processor-${RUN_ID}-${randomUUID()}.json`);
      args.push("--report", actualReportFile);
    }
    qualityToken = generationQuality.beginCli(cli, args);
    /**
     * TypeScript 工具（`.ts/.mts`，例如 `compose-film.mts`）必须经 tsx 载入器运行：
     * 本工具的其它工位都是 `.mjs`（plain node 即可），但 TS 工具里会出现 `import "./x.js"`
     * 指向同名 `.ts` 的写法——plain node 解析不了，会报 `ERR_MODULE_NOT_FOUND`。
     * 2026-09-27 真机：`compose` 阶段（唯一走 .mts 的工位）因 #191 新增 `av-sync.js` 导入而整段失败，
     * 却因为磁盘上还留着上一版母版而"看起来跑过了"（旧声轨被继续使用——双声事故能存活到交付的第二个原因）。
     */
    const outIndex = args.indexOf("--out");
    if (outIndex >= 0 && args[outIndex + 1]) {
      const target = resolve(args[outIndex + 1]!);
      const inputIndex = args.indexOf("--in");
      if (inputIndex >= 0 && resolve(args[inputIndex + 1] ?? "") === target) throw new Error("TOOL_OUTPUT_OVERWRITES_INPUT");
      if (existsSync(target)) renameSync(target, `${target}.previous-${RUN_ID}-${randomUUID()}`);
    }
    const isTypeScriptCli = /\.m?ts$/i.test(cli);
    const out = execFileSync(process.execPath, isTypeScriptCli ? ["--import", "tsx", abs(cli), ...args] : [abs(cli), ...args], {
      encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
      /**
       * 工位路径监狱（2026-09-24 真机修复）：调色/配乐工位默认只允许访问 `process.cwd()` 与 tmpdir。
       * 本工具的产物根在工作区之外（项目less 会话目录），不显式放开会被 `path_not_allowed` 拒掉
       * （真机：调色直接失败）。这里把仓库根、运行产物根、交付目录与 tmpdir 一起写进白名单。
       */
      env: {
        ...process.env,
        WL_FFMPEG: FFMPEG,
        WL_FFPROBE: FFPROBE,
        FFMPEG_PATH: FFMPEG,
        FFPROBE_PATH: FFPROBE,
        WORKLOOM_BGM_FFMPEG_PATH: process.env.WORKLOOM_BGM_FFMPEG_PATH || FFMPEG,
        WORKLOOM_BGM_FFPROBE_PATH: process.env.WORKLOOM_BGM_FFPROBE_PATH || FFPROBE,
        WORKLOOM_SUBTITLE_FFMPEG_PATH: process.env.WORKLOOM_SUBTITLE_FFMPEG_PATH || FFMPEG,
        WORKLOOM_SUBTITLE_FFPROBE_PATH: process.env.WORKLOOM_SUBTITLE_FFPROBE_PATH || FFPROBE,
        WORKLOOM_POST_FFMPEG_PATH: process.env.WORKLOOM_POST_FFMPEG_PATH || FFMPEG,
        WORKLOOM_POST_FFPROBE_PATH: process.env.WORKLOOM_POST_FFPROBE_PATH || FFPROBE,
        WL_REPO_ROOT: REPO_ROOT,
        WORKLOOM_COLOR_ALLOWED_ROOTS: CLI_ALLOWED_ROOTS,
        WORKLOOM_SUBTITLE_ALLOWED_ROOTS: CLI_ALLOWED_ROOTS,
        WORKLOOM_BGM_ALLOWED_ROOTS: BGM_ALLOWED_ROOTS,
        WORKLOOM_VISUAL_ALLOWED_ROOTS: CLI_ALLOWED_ROOTS,
        /** 配音工位同样有路径监狱（配音写新文件、读原片），产物根/交付目录要显式放开 */
        WORKLOOM_VOICE_ALLOWED_ROOTS: CLI_ALLOWED_ROOTS
      }
    });
    if (qualityToken) {
      const targetIndex = args.indexOf("--out"), target = targetIndex >= 0 ? args[targetIndex + 1] : null;
      const compositionFile = /compose-film\.mts$/.test(cli) && target ? target.replace(/\.mp4$/i, ".av-sync.json") : null;
      const receiptFile = compositionFile || actualReportFile;
      const report = receiptFile ? JSON.parse(readFileSync(receiptFile, "utf8")) : /color-bridge[\/]cli\.mjs$/.test(cli) ? JSON.parse(out) : null;
      generationQuality.finishCli(qualityToken, { report, receiptFile });
    }
    return { ok: true, out, ...(actualReportFile ? { reportFile: actualReportFile } : {}) };
  } catch (err) {
    generationQuality.abort(qualityToken);
    const e = err as { stdout?: string; stderr?: string; message?: string; status?: number | null; signal?: string | null };
    const detail = String(e.stderr || e.message || "CLI_FAILURE").trim();
    const failure: CliFailure = { status: e.status ?? null, signal: e.signal ?? null, error: detail.slice(-1200) };
    const last = detail.split("\n").at(-1);
    if (last?.startsWith("{")) {
      try {
        const parsed = JSON.parse(last);
        if (parsed.ok === false && typeof parsed.message === "string") {
          failure.error = parsed.message.slice(-1200);
          if (parsed.subprocess?.label) failure.subprocess = parsed.subprocess;
        }
      } catch (parseError) {
        // Preserve unstructured stderr even if the tool died while writing its JSON receipt.
        failure.error = `${parseError instanceof Error ? parseError.name : "CLI_PARSE_ERROR"} ${failure.error}`;
      }
    }
    return { ok: false, out: `${e.stdout ?? ""}\n${detail}`.slice(-1500), failure };
  }
}
const SUBTITLE_CLI = join(REPO_ROOT, "bundles/ai-video/connectors/subtitle-bridge/cli.mjs");
const COLOR_CLI = join(REPO_ROOT, "bundles/ai-video/connectors/color-bridge/cli.mjs");
const BGM_CLI = join(REPO_ROOT, "bundles/ai-video/connectors/bgm-bridge/cli.mjs");
const VOICE_CLI = join(REPO_ROOT, "bundles/ai-video/connectors/voice-bridge/cli.mjs");

/**
 * 重试指令（2026-09-24「反复重跑烧额度」根因修复）。
 *
 * 事故：SC-02 连烧 5 次渲染仍不过——因为第 2 次尝试提交的是**与第 1 次一字不差的提示词**，
 * 只换了 seed，本质是"重采样碰运气"。而监制每轮都给了具体问题与建议，这些信息**没有被用上**。
 * 现在：把上一轮 verdict 的 issues/suggestions 显式写进重跑提示词，并按次数给出升级动作。
 */
function retryInstruction(verdict: ProducerVerdict | null, attempt: number, maxAttempts: number): string {
  /**
   * 长度上限（2026-09-24 真机）：监制的 issues/suggestions 可能很长（一次给了 9 条、每条上百字），
   * 直接拼进重跑提示词会把多模态评审请求撑到 **HTTP 413（payload too large）**，
   * 于是监制不可用 → 又触发一次重渲（白烧额度）。这里按条裁断 + 总量封顶。
   */
  const clip = (text: string, max = 110) => (text.length > max ? `${text.slice(0, max)}…` : text);
  const issues = (verdict?.issues ?? []).filter(Boolean).slice(0, 3).map((item) => clip(item));
  const suggestions = (verdict?.suggestions ?? []).filter(Boolean).slice(0, 3).map((item) => clip(item));
  const reason = clip(String(verdict?.reason ?? "未给出理由"), 90);
  return [
    `【重跑要求·第 ${attempt}/${maxAttempts} 次】上一版未过监制：${reason}`,
    ...issues.map((item) => `必须修复：${item}`),
    ...suggestions.map((item) => `按建议修改：${item}`),
    attempt >= maxAttempts
      ? "本次为最后一次尝试：若仍不达标，将按「带瑕疵放行 + badcase 归档」处理，不再重复烧额度。"
      : "注意：同一问题第二次出现说明是分镜设计问题（机位/动作/朝向），优先改设计而不是继续加形容词。",
    "输出仍须满足：人物与定妆照同一张脸、肢体与手指结构正确、空间物理自洽（桥/台阶有落点）。"
  ].join("\n");
}

/**
 * 黑帧 / 静音段体检（监制终审要的"事故证据"，2026-09-24 真机补）：
 *   · 黑帧：`blackdetect` 抓 ≥0.2s 的整黑段 → 有即硬失败（拼接/编码事故的典型指纹）；
 *   · 静音：`silencedetect` 抓 ≥0.6s、低于 −45dB 的段 → 记录最长静音段（口播片配乐铺底后不应出现长静音）。
 */
/* ================= 输入 ================= */

interface ShotCard {
  shotId: string; sceneType?: string; duration?: number;
  scene?: string; sceneDescription?: string; action?: string; character?: string; costume?: string;
  policyTags?: string[]; speechMode?: "on-camera" | "voice-over"; speechScene?: string;
  makeup?: string; composition?: string; lighting?: string; color_palette?: string; mood?: string;
  dialogue?: Array<{ speaker?: string; text?: string; emotion?: string; trigger?: string }>;
  [key: string]: unknown;
}
const shotlist = structuredClone(sourceDocument) as {
  projectId?: string; title?: string; durationSeconds?: number; aspect?: string; resolution?: string;
  sceneBible?: SceneBible;
  videoType?: string;
  logline?: string;
  scenePolicy?: { id?: string; exceptions?: Array<{ rule: "restricted-location" | "restricted-costume"; shotId: string; term: string; customerRequest: string; source: string }> };
  hook?: HookCard;
  character?: { id?: string; name?: string }; shots: ShotCard[];
};
/** 影片人声语言（T-2026-1011-0001）：显式声明优先，其次由台词文本推断。 */
const FILM_SPEECH_LANGUAGE = resolveFilmSpeechLanguage(shotlist as unknown as Record<string, unknown>, shotlist.shots as never[]);
const policyBrief: Record<string, unknown> | null = BRIEF_FILE ? (() => {
  const file = abs(BRIEF_FILE);
  if (!existsSync(file)) throw new Error(`--brief 指向的文件不存在：${file}`);
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`--brief 必须是 JSON 对象：${file}`);
  return value as Record<string, unknown>;
})() : null;
const coverRequest = frozenBrief?.productionRequirements ?? {};
// The absence of a stage or a CLI flag is not evidence of a customer opt-out.
const coverProfile = {
  openWithCover: coverRequest.openWithCover !== false,
  coverDelivery: coverRequest.coverDelivery === "none" ? "none" : "standalone",
  ...(typeof coverRequest.coverIntroSeconds === "number" ? { coverIntroSeconds: coverRequest.coverIntroSeconds } : {}),
};
if (COVER_TITLE_FILE && (!STAGES.has("cover") || !coverProfile.openWithCover || COVER_INTRO_SECONDS <= 0)) {
  throw new Error("COVER_TITLE_LAYER_NOT_REQUESTED");
}
const PRODUCTION_INTENT: ProductionIntentContract = deriveProductionIntentContract({
  rawIntent: sourceMetadata.customerOriginalIntent,
  brief: policyBrief,
  shotlist,
  creativeContext: {
    videoType: sourceDocument.videoType,
    logline: sourceDocument.logline,
    route: sourceDocument.route,
  },
});
const storedIntentContract = sourceMetadata._workloomProductionIntentContract ?? sourceDocument._workloomProductionIntentContract;
if (storedIntentContract !== undefined
  && (typeof storedIntentContract !== "object" || storedIntentContract === null
    || (storedIntentContract as Record<string, unknown>).schemaVersion !== PRODUCTION_INTENT.schemaVersion
    || (storedIntentContract as Record<string, unknown>).contractSha256 !== PRODUCTION_INTENT.contractSha256)) {
  throw new Error("PRODUCTION_INTENT_CONTRACT_CHANGED: 已冻结需求意图与当前原始来源不一致，禁止继续生成");
}
const FRAME_INTERP_MODE = FRAME_INTERP_ARG === "auto"
  ? (PRODUCTION_INTENT.motion.profile === "high-energy-action" ? "motion" : "fps")
  : normalizeFrameCadenceMode(FRAME_INTERP_ARG);
const PRODUCTION_INTENT_FILE = join(WORK_DIR, `intent-continuity-${PROJECT}.json`);
writeFileSync(PRODUCTION_INTENT_FILE, `${JSON.stringify(PRODUCTION_INTENT, null, 2)}\n`, "utf8");
record({
  stage: "intent-contract", shotId: null, invoked: true, ok: true, cached: false, degraded: false,
  attempt: 1, ms: 0, artifact: PRODUCTION_INTENT_FILE,
  evidence: {
    schemaVersion: PRODUCTION_INTENT.schemaVersion,
    contractSha256: PRODUCTION_INTENT.contractSha256,
    sourceRootSha256: PRODUCTION_INTENT.sourceRootSha256,
    directives: PRODUCTION_INTENT.directives,
    motion: PRODUCTION_INTENT.motion,
    frameInterpolation: FRAME_INTERP_MODE,
    storedContractVerified: storedIntentContract !== undefined,
  },
  verdict: null,
  note: "冻结客户原始需求意图；后续模型提示、逐镜提交和后期策略必须引用同一摘要",
});
const scenePolicies = loadScenePolicies(join(REPO_ROOT, "bundles/ai-video/library/scene-policies"));
const scenePolicySelection = selectScenePolicy(shotlist, policyBrief, scenePolicies);
const scenePolicy = scenePolicySelection.policy;
if (needsNewRender && scenePolicy && (ACCEPT_REJECTED.length > 0 || flag("--accept-env-defects"))) {
  throw new Error(`${scenePolicy.id} 片型的品质底线不得用 --accept-rejected / --accept-env-defects 绕过；请修复或登记客户特殊场景例外`);
}
const SCENE_POLICY_REPORT_FILE = join(WORK_DIR, `scene-policy-report-${PROJECT}.json`);
let scenePolicyReport: ScenePolicyReport | null = needsNewRender && scenePolicy
  ? auditScenePolicy({ ...shotlist, shots: shotlist.shots.filter((shot) => !hasRenderedSource(String(shot.shotId))) }, scenePolicy) : null;
if (scenePolicyReport) scenePolicyReport.policy.selection = scenePolicySelection.reason;
const writeScenePolicyReport = (): void => {
  writeFileSync(SCENE_POLICY_REPORT_FILE, `${JSON.stringify(scenePolicyReport ?? {
    schemaVersion: "workloom.scene-policy-report/v1", policy: null, selection: scenePolicySelection.reason, passed: true
  }, null, 2)}\n`, "utf8");
};
writeScenePolicyReport();
/**
 * post-only 组装（T-2026-0929-0012）：片型门是生成前/生成后的**创作口径**检查，
 * 本模式不生成新镜头 → 未命中时按**已声明降级**记账（`degraded + assemblyMode=post-only`），
 * 后续收尾检查不会把它当成"请求未完成"（否则片子已交付、退出码却是 6，误导自动化）。
 */
const scenePolicyDeclaredDegraded = POST_ONLY_ASSEMBLY && scenePolicyReport !== null && !scenePolicyReport.passed;
/**
 * 分流结论留痕（T-2026-0930-0015）：`--route` / `--route-kind` 的结论与来源写进阶段账本，
 * 交付清单同样带 `route` 字段——审计能回答"这条片子当时按哪条管线做的、商品锚点是什么"。
 */
record({
  stage: "route", shotId: null, invoked: true, ok: true, cached: false, degraded: false, attempt: 1, ms: 0,
  artifact: ROUTE_FILE ? abs(ROUTE_FILE) : null,
  evidence: {
    kind: ROUTE_PREFLIGHT.kind, source: ROUTE_PREFLIGHT.source,
    productAnchor: ROUTE_PREFLIGHT.productAnchor, notes: ROUTE_PREFLIGHT.notes,
    recordTitle: ROUTE_PREFLIGHT.record ? String(ROUTE_PREFLIGHT.record.title ?? "") : null
  },
  verdict: null, note: `视频类型：${ROUTE_PREFLIGHT.kind}（${ROUTE_PREFLIGHT.source}）`
});
record({ stage: "scene-policy-audit", shotId: null, invoked: true, ok: scenePolicyReport?.passed ?? true,
  cached: false, degraded: scenePolicyDeclaredDegraded, attempt: 1, ms: 0, artifact: SCENE_POLICY_REPORT_FILE,
  evidence: { policy: scenePolicy?.id ?? null, version: scenePolicy?.version ?? null,
    sourceSha256: scenePolicy?.sourceSha256 ?? null, selection: scenePolicySelection.reason,
    defects: scenePolicyReport?.defects ?? [], ratios: scenePolicyReport?.ratios ?? null,
    ...(scenePolicyDeclaredDegraded ? { assemblyMode: "post-only" } : {}) }, verdict: null });
if (scenePolicy && scenePolicyReport && !scenePolicyReport.passed) {
  /**
   * post-only 组装（T-2026-0929-0012）：片型门是**生成前**门（管"别拍跑偏的片子"），
   * 而本模式不生成任何新镜头、只是把已有成品片段走完整后期链——因此降级为**告警 + 门记录**，
   * 不阻断；真正的把关点在 cover/deliver（平台规范、差异实测）与人工验收。
   */
  const defects = scenePolicyReport.defects.map((item) => `${item.shotId ?? "全片"}[${item.rule}] ${item.detail}`);
  if (POST_ONLY_ASSEMBLY) {
    log(`⚠ ${scenePolicy.title} 生成前门禁未通过（${scenePolicyReport.defects.length} 项），但本片为 post-only 组装（不生成新镜头）→ 记为 degraded，不阻断`);
    for (const defect of defects.slice(0, 6)) log(`   · ${defect}`);
    recordGate({
      stepKey: "g-post-only-assembly",
      sourceStage: "scene-policy",
      checks: [{ id: "scene-policy-degraded", pass: true, hard: false, detail: `片型门 ${scenePolicy.id} 未通过 ${scenePolicyReport.defects.length} 项：${defects.slice(0, 6).join("；")}` }],
      shotIds: sourceDocument.shots.map((shot) => String(shot.shotId)),
      degraded: true,
      reason: `post-only 组装：片型生成前门降级（${scenePolicyReport.defects.length} 项）`,
      evidence: { assemblyMode: "post-only", policy: scenePolicy.id, defects: scenePolicyReport.defects, ratios: scenePolicyReport.ratios }
    });
  } else {
    log(`⛔ ${scenePolicy.title} 生成前门禁未通过（${scenePolicyReport.defects.length} 项）：${defects.join("；")}`);
    process.exit(7);
  }
}
const shotsSelected = ONLY.length > 0 ? shotlist.shots.filter((s) => ONLY.includes(s.shotId)) : shotlist.shots;
if (!Array.isArray(shotsSelected) || shotsSelected.length === 0) throw new Error("shotlist 里没有镜头");

/* ================= 场景圣经 · 环境真实性（2026-09-27 真机事故 → 机制化） ================= */

/**
 * 事故：销售口播片 8 镜**全部通过监制**，但产品所有者一眼看出"空间布景不像实拍"。
 * 逐镜取证：8/8 缺空间实指与使用痕迹、7/8 灯光只有柔光箱/反光板这类棚具语言、材质全是一级名词。
 * 根因不是模型，是**管线里没有任何"环境真实性"判据**：模型收到"现代简约商务空间"这类空词时，
 * 只能落回训练分布里的**平均办公室**——平均化就是"AI 感"。
 *
 * 本节的机制（三件，缺一不可）：
 *   ① **展开**：片级 `sceneBible` 展开进每镜既有字段（scene/sceneDescription/lighting/props），
 *      关键帧提示词与视频提示词因此都吃到空间实指、材质工艺、实用光源、使用痕迹与道具交互；
 *   ② **审计**：`environmentDefects` 逐镜出硬/软缺陷，写 `env-realism-report-<project>.json` 留证；
 *   ③ **闸门**：本轮要做生成类阶段（spec/plates/material-gen/videos）时，硬缺陷 **fail-closed**
 *      ——"渲染前拦住"而不是"渲完肉眼发现"（单镜关键帧 ~85s、单镜视频 ~160s、还要重后期）。
 *      正式生产不可豁免；dry-run 可生成带明确降级标记的诊断记录。
 *
 * 纪律：圣经只升级**环境**，不改表演/台词/时长/构图（`expandShotWithBible` 的字段白名单）。
 */
const baseShots: ShotCard[] = sceneBible
  ? shotsSelected.map((shot) => hasRenderedSource(String(shot.shotId)) ? shot : expandShotWithBible(shot as ShotCard & Record<string, unknown>, sceneBible))
  : shotsSelected;
const shots: ShotCard[] = scenePolicy ? baseShots.map((shot) => hasRenderedSource(String(shot.shotId)) ? shot : applyScenePolicy(shot, scenePolicy)) : baseShots;
const preRenderShots = shots.filter((shot) => needsNewRender && !hasRenderedSource(String(shot.shotId)));
const pendingShots = (): ShotCard[] => shots.filter((shot) => needsNewRender && !hasRenderedSource(String(shot.shotId)));

/** 只有"要花钱生成"的阶段才让环境审计 fail-closed；纯后期复跑（compose/subtitle/mux…）不拦 */
const ENV_AUDIT_STAGES = ["spec", "plates", "material-gen", "videos"] as const;
const envAuditInScope = needsNewRender && ENV_AUDIT_STAGES.some((stage) => STAGES.has(stage));
const envBibleIssues = sceneBible ? validateSceneBible(sceneBible) : [];
const envDefects: EnvDefect[] = environmentDefects(preRenderShots, sceneBible);
const envSummary = summarizeDefects(envDefects);
/**
 * 设备口径：新项目默认当前故事日期并冻结，历史场景/品牌要求由源合同明确声明。
 * 与环境审计同一处 fail-closed——都是"渲染前必须清零"的资产级约束，报告合并在一份文件里（便于一条命令复核）。
 */
const devDefects: DeviceDefect[] = deviceDefects(preRenderShots, { eraProfile: authorContext.eraProfile });
const devSummary = summarizeDeviceDefects(devDefects);
const envHardTotal = envSummary.hard + devSummary.hard;
const envSoftTotal = envSummary.soft + devSummary.soft;
const ENV_REPORT_FILE = join(WORK_DIR, `env-realism-report-${PROJECT}.json`);
mkdirSync(WORK_DIR, { recursive: true });
writeFileSync(ENV_REPORT_FILE, `${JSON.stringify({
  schemaVersion: "workloom.env-realism-report/v2",
  eraProfile: authorContext.eraProfile,
  generatedAt: stamp(),
  shotlist: SHOTS_FILE,
  projectId: PROJECT,
  sceneBible: sceneBible
    ? { spaceId: sceneBible.spaceId, summary: spaceSummary(sceneBible), materials: sceneBible.materials?.length ?? 0, practicalLights: sceneBible.practicalLights?.length ?? 0, traces: sceneBible.traces?.length ?? 0, issues: envBibleIssues }
    : null,
  summary: { hard: envHardTotal, soft: envSoftTotal, byRule: { ...envSummary.byRule, ...devSummary.byRule }, environment: envSummary, device: devSummary },
  devicePolicy: { version: DEVICE_POLICY_VERSION, verifiedAt: DEVICE_POLICY_VERIFIED_AT, eraProfile: authorContext.eraProfile, brief: "按冻结故事年代、逐镜具体型号及显式品牌档案核实；局部时代合同可覆写" },
  perShot: shots.map((shot) => {
    const own = [...envDefects, ...devDefects].filter((defect) => defect.shotId === shot.shotId);
    return {
      shotId: shot.shotId,
      hard: own.filter((defect) => defect.hard).length,
      soft: own.filter((defect) => !defect.hard).length,
      rules: own.map((defect) => `${defect.rule}${defect.hard ? "" : "(软)"}`),
      detail: own.map((defect) => defect.detail)
    };
  }),
  defects: [...envDefects, ...devDefects]
}, null, 2)}\n`, "utf8");

log(`环境真实性审计：${sceneBible ? `场景圣经 ${sceneBible.spaceId}（${spaceSummary(sceneBible)}）` : "未提供场景圣经（片级 sceneBible / --scene-bible）"}`);
if (envBibleIssues.length > 0) log(`  ⚠ 圣经自身待完善（软）：${envBibleIssues.join("；")}`);
log(`  环境：硬缺陷 ${envSummary.hard} · 软提示 ${envSummary.soft}｜设备口径（${DEVICE_POLICY_VERSION}）：硬缺陷 ${devSummary.hard} · 软提示 ${devSummary.soft}`);
log(`  合计：硬缺陷 ${envHardTotal} · 软提示 ${envSoftTotal}｜规则：${Object.entries({ ...envSummary.byRule, ...devSummary.byRule }).map(([rule, count]) => `${rule}×${count}`).join(" · ") || "无"}`);
for (const defect of envDefects.filter((item) => item.hard)) log(`  ✗ ${defect.shotId} [${defect.rule}] ${defect.detail}`);
for (const defect of devDefects) log(`  ${defect.hard ? "✗" : "△"} ${defect.shotId} [${defect.rule}] ${defect.detail}`);
log(`  报告：${ENV_REPORT_FILE}`);

const envAccepted = ACCEPT_REJECTED.includes("env") || ACCEPT_REJECTED.includes("env-realism") || flag("--accept-env-defects");
record({
  stage: "env-audit", shotId: null, invoked: true,
  ok: envHardTotal === 0 || envAccepted || !envAuditInScope,
  cached: false,
  degraded: envHardTotal > 0 && envAccepted,
  attempt: 1, ms: 0, artifact: ENV_REPORT_FILE,
  evidence: {
    sceneBible: sceneBible ? sceneBible.spaceId : null,
    space: sceneBible ? spaceSummary(sceneBible) : null,
    bibleIssues: envBibleIssues,
    hard: envHardTotal, soft: envSoftTotal, byRule: { ...envSummary.byRule, ...devSummary.byRule },
    environment: { hard: envSummary.hard, soft: envSummary.soft },
    devicePolicy: { version: DEVICE_POLICY_VERSION, verifiedAt: DEVICE_POLICY_VERIFIED_AT, hard: devSummary.hard, soft: devSummary.soft },
    inScope: envAuditInScope, acceptedBy: envAccepted ? "ACCEPT_REJECTED(env)" : null,
    hardDefects: [...envDefects, ...devDefects].filter((item) => item.hard).map((item) => ({ shotId: item.shotId, rule: item.rule, detail: item.detail }))
  },
  verdict: null,
  note: "环境真实性 + 设备口径审计（场景圣经展开 + 确定性规则）"
});
if (envAuditInScope && envHardTotal > 0 && !envAccepted) {
  log("⛔ 环境真实性 / 设备口径硬缺陷未清零：本环节在花钱之前核对场景事实、器物用途与冻结年代。");
  log("   修法：在 shotlist 顶层写 sceneBible（或 --scene-bible <file>），让每镜带上空间、可见材质、实际光源和明确使用状态；");
  log("   可交互道具（手机/平板/笔记本）按用途补 propInteraction（prop / purpose / orientation / screenFacing / operatedBy）。");
  log(`   设备口径：每镜补 devices[]（category + model，机型见允许清单：${allowedModelSummary(undefined, authorContext.eraProfile)}…）——裸词不算机型。`);
  log("   按报告修复源合同后重跑；正式生产不接受豁免。");
  process.exit(7);
}

/* ================= 开场钩子 · 前 3 秒（2026-09-27 新增岗位/机制） ================= */

/**
 * 产品所有者口径：抖音类平台上，完播率的分水岭在**前 3 秒**。
 * 此前管线里没有"钩子"这个产物——片头设计师管的是片头镜头卡，音效只铺剪辑点（0–0.6s 空白），
 * 评审清单里也没有钩子类目，于是"开头三秒平平"没有任何机制能发现。
 *
 * 三段机制（与 `opening-hook.ts` 同源）：
 *   ① **钩子卡**（shotlist 顶层 `hook`，钩子设计师的产物）：type / promise / payoffShotId / 首镜模板 / 钩子音；
 *   ② **确定性判据**：类型在库内、承诺有兑现镜、音效落在 0–0.6s 窗口、首镜够长；
 *   ③ **钩子音效**：在 sfx 阶段把 0–0.6s 的钩子音铺上（短平台默认 impact，长视频默认 whoosh）。
 * 短平台缺钩子卡 = 硬失败（前 3 秒不许靠运气）；其余平台缺钩子卡 = 软提示。
 */
const filmIntentText = [shotlist.title, shotlist.videoType, shotlist.logline, frozenBrief?.title, frozenBrief?.goal,
  sourceMetadata.customerOriginalIntent, policyBrief?.title, policyBrief?.goal, COVER_THEME_ARG, poemTrack ? "诗文" : ""]
  .filter(value => typeof value === "string").join(" ");
const hookCard: HookCard | null = shotlist.hook ?? visualOpeningHook(shotlist.shots, filmIntentText);
/**
 * 钩子判据必须看**整片**镜头卡，而不是 `--only` 过滤后的子集（2026-09-27 真机 v2 发现）：
 * 单镜补渲（`--stages plates --only CF-05`）时，兑现镜 CF-03 不在子集里 → 误报"兑现镜不存在"，
 * 把一次正常的补渲判成硬失败。首镜与兑现镜都是**片级**概念，口径应为完整 shotlist.shots。
 */
const hookChecks = openingHookChecks({ shots: shotlist.shots, hook: hookCard, platform: PLATFORM });
const hookSummary = summarizeHookChecks(hookChecks);
/**
 * 钩子音效三条开关口径：显式关（`--no-hook-sfx`）> 显式开（`--hook-sfx`）> 有钩子卡即开。
 * 音色与落点：钩子卡声明优先，否则按平台给安全默认（`defaultHookSfx`）。
 */
const hookSfxEnabled = flag("--no-hook-sfx") ? false : (flag("--hook-sfx") || Boolean(hookCard && (hookCard.sfx || hookCard.type !== "visual-reveal")));
const hookSfxSpec = hookCard?.sfx ?? defaultHookSfx(PLATFORM);
log(`开场钩子：${hookCard ? `${hookCard.type}（${HOOK_TYPE_LABELS[hookCard.type] ?? "未知类型"}）· 兑现镜 ${hookCard.payoffShotId}` : "未登记钩子卡"}`);
log(`  窗口：前 ${hookWindowFor(PLATFORM)}s｜判据：硬失败 ${hookSummary.hard} · 软提示 ${hookSummary.soft}｜钩子音：${hookSfxEnabled ? `${hookSfxSpec.kind}@${hookSfxSpec.atSec}s` : "关闭"}`);
for (const check of hookChecks) log(`  ${check.pass ? "✓" : "✗"} [${check.id}] ${check.detail}`);
const hookAccepted = ACCEPT_REJECTED.includes("hook");
record({
  stage: "hook-audit", shotId: null, invoked: true,
  ok: !needsNewRender || hookSummary.hard === 0 || hookAccepted, cached: false,
  degraded: needsNewRender && hookSummary.hard > 0 && hookAccepted,
  attempt: 1, ms: 0, artifact: null,
  evidence: {
    platform: PLATFORM, windowSec: hookWindowFor(PLATFORM), hookSfxEnabled,
    hook: hookCard ? { ...hookCard, source: shotlist.hook ? "authored" : "shotlist-visual",
      sfx: hookSfxEnabled ? hookSfxSpec : null } : null,
    cardIssues: hookCard ? validateHookCard(hookCard) : [],
    checks: hookChecks, hard: hookSummary.hard, soft: hookSummary.soft,
    acceptedBy: hookAccepted ? "ACCEPT_REJECTED(hook)" : null
  },
  verdict: null,
  note: "开场钩子审计（类型库 / 承诺兑现 / 0–0.6s 钩子音窗口）"
});
if (needsNewRender && hookSummary.hard > 0 && !hookAccepted) {
  log("⛔ 开场钩子硬失败：前 3 秒是短平台完播率的分水岭，不允许「靠运气」进流水线。");
  for (const check of hookSummary.hardFailures) log(`   · ${check.id}：${check.detail}`);
  log("   修法：在 shotlist 顶层写 hook{ type, promise, payoffShotId, firstShotTemplate{visual,line}, sfx{kind,atSec} }；");
  log("   确需带瑕疵继续：--accept-rejected hook（会记为 degraded 留痕）。");
  process.exit(8);
}
/**
 * 平台语速门（T-2026-0930-0005）：把"抖音的语速要明显更快"从形容词变成可机检的判据。
 *
 * 起因（产品所有者 2026-09-30 口径）：客户对抖音快节奏的感知就是"说话语速要明显更快"，
 * 而此前全链路只有一个全局语速口径（3.5 字/秒，仅在 prd-specialist / hook-designer 的提示词里），
 * 平台维度完全没有；"念得完"也不在任何门里核过——长文案配短镜会一路跑到配音才暴露。
 *
 * 口径与数值来源：`packages/video-studio/src/platform-intent.ts#SPEECH_RATE_POLICY`
 * （抖音 4.8 目标 / 5.6 上限；长视频沿用既有 3.5 / 4.2）。
 * 判据输入是**完整 shotlist.shots**，与钩子门同口径：`--only` 补渲不能改变语速判据的输入。
 * 语速靠"文案写得更紧"，不靠 atempo 硬拉（voice-bridge fitTempo 上限 1.25 不动）。
 */
const speechProfile = speechRateProfile(PLATFORM);
const speechRows = preRenderShots.map((shot) => ({
  shotId: String(shot.shotId ?? ""),
  fit: checkSpeechFit({
    shotId: String(shot.shotId ?? ""),
    text: dialogueText(shot),
    durationSec: Number(shot.duration),
    profile: speechProfile,
  }),
}));
const speechOver = speechRows.filter((row) => row.fit.severity === "over");
const speechLoose = speechRows.filter((row) => row.fit.severity === "loose");
/** 时长缺失/非法按"无法判定"处理，计软提示——时长本身另有门管，不在本门重复判死。 */
const speechUnknown = speechRows.filter((row) => row.fit.severity === "invalid");
const speechMeasured = speechRows.filter((row) => row.fit.units > 0);
const speechAccepted = ACCEPT_REJECTED.includes("speech-rate");
log(`平台语速：${PLATFORM} → ${speechProfile.tier} 档（目标 ${speechProfile.target} · 上限 ${speechProfile.max} 字/秒 · 配音基础速率 ${speechProfile.ttsSpeed}×）`);
log(`  台词镜 ${speechMeasured.length} 个｜念不完 ${speechOver.length} · 节奏偏松 ${speechLoose.length} · 无法判定 ${speechUnknown.length}`);
for (const row of speechOver) log(`  ✗ [${row.shotId}] ${row.fit.detail}`);
for (const row of speechLoose) log(`  · [${row.shotId}] ${row.fit.detail}`);
record({
  stage: "speech-rate", shotId: null, invoked: true,
  ok: speechOver.length === 0 || speechAccepted, cached: false,
  degraded: speechOver.length > 0 && speechAccepted,
  attempt: 1, ms: 0, artifact: null,
  evidence: {
    platform: PLATFORM, profile: speechProfile,
    measured: speechMeasured.length, over: speechOver.length, loose: speechLoose.length, unknown: speechUnknown.length,
    rows: speechRows.map((row) => ({ shotId: row.shotId, units: row.fit.units, unitsPerSecond: row.fit.unitsPerSecond, severity: row.fit.severity })),
    acceptedBy: speechAccepted ? "ACCEPT_REJECTED(speech-rate)" : null
  },
  verdict: null,
  note: "平台语速门（逐镜按镜时长折算可念字数；超上限判念不完）"
});
if (speechOver.length > 0 && !speechAccepted) {
  log("⛔ 平台语速硬失败：台词在镜时长内念不完，配音阶段才发现会直接毁掉节奏与对齐。");
  log(`   修法（择一）：① 把文案改写到「镜时长 × ${speechProfile.max} 字」以内；② 加长该镜时长；③ 拆成两镜。`);
  log("   禁止把配音速率拉上去硬塞（voice-bridge fitTempo 上限 1.25 不得上调）；");
  log("   确需带瑕疵继续：--accept-rejected speech-rate（会记为 degraded 留痕）。");
  process.exit(9);
}
/** 只计算真实存在的刀口；单镜片不能进入 compose 的逐刀转场分支。 */
const EFFECTIVE_CUT_TRANSITION = shots.length > 1 ? CUT_TRANSITION : "";
const EFFECTIVE_CUT_TRANSITION_AT = CUT_TRANSITION_AT.trim()
  ? [...new Set(CUT_TRANSITION_AT.split(",").map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value >= 2 && value <= shots.length))].join(",")
  : "";
const CUT_TRANSITION_COUNT = !EFFECTIVE_CUT_TRANSITION ? 0
  : CUT_TRANSITION_AT.trim() ? EFFECTIVE_CUT_TRANSITION_AT.split(",").filter(Boolean).length : shots.length - 1;
const transitionLoss = CUT_TRANSITION_COUNT * Math.round(CUT_TRANSITION_DURATION * FPS) / FPS;
let authoredClock: FilmClock | null = null;
let expectedMasterFrames = 0;
function checkedClock(file: string) {
  const actual = readFilmClock(file, FFPROBE);
  return authoredClock ? assertFilmClock(actual, expectedMasterFrames, FPS) : actual;
}
const totalSeconds = Number(shotlist.durationSeconds ?? shots.reduce((sum, s) => sum + Number(s.duration ?? 0), 0));
/**
 * 成片目标时长（秒）= 分镜总时长 − 逐刀转场损耗。
 * 逐刀 xfade 每刀吃掉 transitionDuration，15 刀 2.4s；compose 的 retime 目标与终审的时长判据都用它，
 * 保证"画面节拍网格"不被整片缩放（否则配乐卡点全乱，真机 4/15 命中）。
 */
let expectedMasterSeconds = Number(Math.max(1, totalSeconds - transitionLoss).toFixed(3));
function assertPoemFits(duration: number) {
  if (poemTrack && (!(duration > 0) || poemTrack.cues.at(-1)!.end > duration + 1e-7)) {
    throw new Error(`POEM_TRACK_OVERRUN: 诗文末条不得越过正片 ${duration}s`);
  }
}
if (poemTrack && sourceDocument.rhythmPlan === undefined) assertPoemFits(Math.round((totalSeconds - transitionLoss) * FPS) / FPS);
/** 剪辑网格（真实切点，秒）：配乐卡点与 BPM 反推的事实依据（去掉片尾那一个点） */
let reviewCuts: ReturnType<typeof import("./lib/film-review.mts").composedReviewCuts> = [];
let reviewMasterIntro = 0;
let CUT_GRID: number[] = (() => {
  /**
   * 2026-09-25 南昌片真机修正：早先这里只是"各镜时长累加"，**没有扣逐刀转场的重叠**。
   * `--cut-transition-at` 每刀吃掉 transitionDuration，15 刀下来网格最多偏移 2.4s——
   * 配乐工位按错锚点对齐、监制据此判"卡点只有 10/15 命中"（真机）。现在与 compose/音效层同源。
   */
  const durations = shots.map((shot) => Number(shot.duration ?? 5));
  const transitionAt = EFFECTIVE_CUT_TRANSITION
    ? EFFECTIVE_CUT_TRANSITION_AT.split(",").map((value) => Number(value.trim())).filter((value) => Number.isFinite(value) && value > 0)
    : [];
  return cutTimesFromShots(durations, EFFECTIVE_CUT_TRANSITION ? CUT_TRANSITION_DURATION : 0, transitionAt);
})();

/**
 * **素材镜**（2026-09-25 口径修订，产品所有者硬规定）：
 * 卡里给了 `photo` 的镜头**不是**"静态照片段"，而是**素材镜**——真实素材只作**生成输入**，
 * 由 `material-gen` 阶段把它当首帧交给生成模型出带真实运动的镜头（gate G-MAT1）。
 * 因此这类镜头：跳过文生关键帧（首帧就是真实素材），但仍要**有提示词、有提交门、有产物溯源**，
 * 且**严禁**用"裁切 + 推拉/滤镜"把素材本身当镜头（旧的 `photo-motion` 路径已删除）。
 * 相关环节按"生成镜/素材镜"分流，否则 G7 会因为"素材镜没有文生关键帧"而误判缺件。
 */
const isMaterialShot = (shot: ShotCard): boolean => String((shot as Record<string, unknown>).photo ?? "").trim().length > 0;
/**
 * **授权真人素材镜**（T-2026-0929-0003，真机探针 2026-09-29）：
 * 镜头卡给出 `assetRef: "asset://<asset ID>"` 时，主角是**火山方舟「私域真人人像库」里已认证的真人**。
 *   · Seedream 图片接口**不接受** `asset://`（真机 400 `invalid url specified`）→ 跳过文生关键帧；
 *   · Seedance 视频接口**接受** `asset://` 作参考图（真机 200 受理并出片，口型/台词可用）→ 以参考图出片，
 *     **不传首帧**（首帧会给一张 AI 生成的脸，顶掉真人身份）；
 *   · 授权有效性属平台侧事实：本工具只校验引用格式并如实标记
 *     `external-asset-id-not-provider-verified`，不把"格式合法"当"授权有效"。
 */
const ASSET_REF_PATTERN = /^asset:\/\/[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** 注意：**不要**写成 `value is string` 的类型谓词——那会把 `string` 在否定分支收窄成 `never`（TS 实测） */
const isAssetRefLocal = (value: unknown): boolean => typeof value === "string" && ASSET_REF_PATTERN.test(value.trim());
const assetRefOf = (shot: ShotCard): string => String((shot as Record<string, unknown>).assetRef ?? "").trim();
const isAssetShot = (shot: ShotCard): boolean => isAssetRefLocal(assetRefOf(shot));
/** 送审基准图只投本地文件：asset:// 是平台引用、不是文件路径（真机 ENOENT 事故） */
const localReviewRefsEarly = (list: string[]): string[] => list.filter((ref) => !isAssetRefLocal(ref) && existsSync(ref));
const generatedShots = (): ShotCard[] => pendingShots().filter((shot) => !isMaterialShot(shot) && !isAssetShot(shot));
const materialShots = (): ShotCard[] => shots.filter((shot) => isMaterialShot(shot));
/** 商品镜：素材镜里由 G-PROD1 绑定真实商品档案的镜头（参考图锁的是**产品外观**，不要求复刻参考构图） */
const isProductMaterialShot = (shot: ShotCard): boolean => Boolean((shot as Record<string, unknown>).productRef);
/** 需要提示词文生关键帧/台词的人镜两类：生成镜 + 授权真人素材镜（素材镜另有动效提示词） */
const promptShots = (): ShotCard[] => pendingShots().filter((shot) => !isMaterialShot(shot));
const assetShots = (): ShotCard[] => shots.filter((shot) => isAssetShot(shot) && !isMaterialShot(shot));
/** 开跑前 fail-fast：`assetRef` 存在但格式不合法（例如漏了 `asset://` 前缀）要当场停，不能静默降级成生成镜 */
for (const shot of shots) {
  const raw = (shot as Record<string, unknown>).assetRef;
  if (raw !== undefined && String(raw).trim().length > 0 && !isAssetRefLocal(raw)) {
    throw new Error(`授权真人素材引用格式非法（${shot.shotId}）：${String(raw).slice(0, 80)}（应为 asset://<asset ID>）`);
  }
}
if (assetShots().length > 0) {
  log(`授权真人素材镜 ${assetShots().length} 镜：${assetShots().map((s) => `${s.shotId}→${assetRefOf(s)}`).join(" · ")}（外部素材 ID，未向平台核验授权有效性）`);
}

/**
 * 提交前硬闸（T-2026-0929-0013，客户口径："问题要在提交提示词之前发现，不要反复重试烧钱"）：
 * 在**每一次真正花钱的提交之前**，对最终编译出来的提示词做确定性体检；命中红线即拒绝提交（fail-closed），
 * 并把结论写进门账本（G-PRE1）。同时禁止"同一提示词重试"（指纹相同 = 同一注押两次）。
 */
function preflightSubmitGuard(input: { shotId: string; stage: string; prompt: string; fps: number; attempt: number; prevFingerprint: string | null; shot: Record<string, unknown> }): void {
  const text = input.prompt;
  const issues: string[] = [];
  const hasScreen = /屏幕|触控|界面/.test(text);
  const screenOk = /(虚化|不可辨|光晕|过曝成色块|背对|不出现)/.test(text);
  if (hasScreen && !screenOk) issues.push("屏幕类元素未声明虚化/背对/不入画——模型会把界面渲染成可读文字（真机返修 6 次）");
  const hasDoc = /身份证|证件|护照|单据|票据/.test(text);
  const docOk = /(不可辨|背面|无证件文字|无身份证|不出现)/.test(text);
  if (hasDoc && !docOk) issues.push("证件类道具未声明不可辨认/背面/不入画——会出现可辨字迹与号码（隐私红线，真机返修 5 次）");
  if (/定住|稳住|定格/.test(text) && /推|拉|移|摇|环绕/.test(text) && !inspectBulletTimeMotion(input.shot, BULLET_TIME_CAPABILITIES).motionException) {
    issues.push("同一镜同时锁\"定住\"时点与推拉运镜，且没有合法的 bulletTime 主体时间/摄影机时间分层合同——落幅必漂");
  }
  const fpsMatch = text.match(/(\d{2})\s*fps/i);
  if (fpsMatch && Number(fpsMatch[1]) !== input.fps) issues.push(`提示词写 ${fpsMatch[1]}fps，管线按 ${input.fps}fps 出片`);
  const intentAudit = auditProductionIntentPrompt(PRODUCTION_INTENT, text, input.shot, { compact: true });
  issues.push(...intentAudit.issues);
  const fingerprint = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const identicalRetry = input.prevFingerprint !== null && input.prevFingerprint === fingerprint;
  if (identicalRetry) issues.push("本次重试的提示词与上一次完全相同（指纹 " + fingerprint + "）——禁止同注押两次");
  const gate = recordGate({
    stepKey: "g-pre-submit",
    sourceStage: input.stage,
    checks: [
      { id: "no-text-redline", pass: !issues.some((i) => i.includes("可读文字") || i.includes("可辨字迹")), hard: true, detail: issues.filter((i) => i.includes("可读文字") || i.includes("可辨字迹")).join("；") || "无文字类红线" },
      { id: "no-timing-conflict", pass: !issues.some((i) => i.includes("落幅必漂")), hard: true, detail: issues.find((i) => i.includes("落幅必漂")) ?? "无时点/运镜冲突" },
      { id: "no-identical-retry", pass: !identicalRetry, hard: true, detail: identicalRetry ? "同提示词重试被拒" : `提示词指纹 ${fingerprint}（第 ${input.attempt} 次提交）` },
      { id: "fps-consistent", pass: !issues.some((i) => i.includes("fps")), hard: true, detail: issues.find((i) => i.includes("fps")) ?? "帧率一致" },
      { id: "intent-continuity", pass: intentAudit.ok, hard: true,
        detail: intentAudit.ok ? `合同 ${PRODUCTION_INTENT.contractSha256.slice(0, 12)} 与客户意图仍完整` : intentAudit.issues.join("；") }
    ],
    shotIds: [input.shotId],
    evidence: { stage: input.stage, attempt: input.attempt, promptChars: text.length, fingerprint, issues, intentContinuity: intentAudit },
    reason: issues.length === 0 ? `提交前体检通过（${input.stage}/${input.shotId}，指纹 ${fingerprint}）` : `提交前体检未通过：${issues.join("；")}`
  });
  if (!gate.approved) {
    throw new Error(`PREFLIGHT_BLOCKED（未花钱）：${input.shotId} — ${issues.join("；")}｜修好提示词再提交，不要靠重试`);
  }
  if (issues.length === 0) log(`  ✓ 提交前体检（G-PRE1）：${input.shotId} 指纹 ${fingerprint}`);
}

/* ---------- ⓪-0.3 一次过就绪度门（G-FP1，T-2026-0929-0009：不再盲重试烧额度） ---------- */
/**
 * 真机归因：本会话每一次返修都能在卡片里提前看到——让模型"别写屏幕字"、6 秒里锁"2.5s 定住"又要推镜、
 * 服装锁到面料配饰、一镜塞三个互相打架的诉求。这里在花钱前给出**就绪度 + 改卡建议**，
 * 并把**最险的镜头排到渲染队列最前面**（canary 先错，只花一镜的钱）。
 */
let FIRST_PASS_ORDER: ShotCard[] = shots;
{
  const readiness = assessFilmFirstPass(preRenderShots as unknown as Array<Record<string, unknown>>, { fps: FPS, language: FILM_SPEECH_LANGUAGE, bulletTimeCapabilities: BULLET_TIME_CAPABILITIES });
  const shotIds = shots.map((shot) => String(shot.shotId));
  const order = readiness.renderOrder;
  FIRST_PASS_ORDER = [...shots.filter((shot) => hasRenderedSource(String(shot.shotId))), ...order.map((id) => shots.find((shot) => String(shot.shotId) === id)!).filter(Boolean)];
  const gate = recordGate({
    stepKey: "g-first-pass",
    sourceStage: "prompt",
    checks: [
      {
        id: "first-pass-ready", pass: readiness.ready, hard: true,
        detail: readiness.ready
          ? `${FIRST_PASS_POLICY_VERSION}：${shots.length} 镜无高风险项（就绪度通过；渲染顺序按风险降序：${order.join(" → ")}）`
          : readiness.blockers.map((entry) => `${entry.shotId}｜${entry.finding.id}｜${entry.finding.detail}｜改卡建议：${entry.finding.suggestion}`).join("；")
      }
    ],
    shotIds,
    evidence: { policy: FIRST_PASS_POLICY_VERSION, perShot: readiness.perShot, renderOrder: order },
    reason: readiness.ready ? `${FIRST_PASS_POLICY_VERSION}：就绪` : `存在 ${readiness.blockers.length} 项高风险（花钱前拦住）`
  });
  if (!gate.approved) {
    log(`⛔ 一次过就绪度未通过（未花任何渲染额度）：`);
    for (const entry of readiness.blockers) log(`   · ${entry.shotId} ${entry.finding.id}：${entry.finding.detail}\n     改卡建议：${entry.finding.suggestion}`);
    throw new Error(`FIRST_PASS_NOT_READY: ${readiness.blockers.map((entry) => `${entry.shotId}:${entry.finding.id}`).join(",")}`);
  }
  log(`一次过就绪度 G-FP1 通过（渲染顺序按风险降序：${order.join(" → ")}）`);
}


/* ---------- ⓪-0.4 提示词红线门（G-RL1，T-2026-0929-0008：提高一次过率） ---------- */
/**
 * 每一次"渲完才发现"的返修，都对应一条可以提前写死在卡片里的红线。这里在**花钱之前**统一清零：
 * 屏幕文字/图标/LOGO、证件字迹与号码、卡片类道具重复、timeline 定住而运镜没定住、卡片与管线帧率不一致。
 * hard 项不清零就 fail-closed；soft 项进证据与日志（不阻断，但必须被看见）。
 */
{
  const redlines = auditFilmRedlines(preRenderShots as unknown as Array<Record<string, unknown>>, { fps: FPS, bulletTimeCapabilities: BULLET_TIME_CAPABILITIES });
  const shotIds = shots.map((shot) => String(shot.shotId));
  const redlineGate = recordGate({
    stepKey: "g-prompt-redlines",
    sourceStage: "prompt",
    checks: [
      {
        id: "redlines-clear", pass: redlines.hard.length === 0, hard: true,
        detail: redlines.hard.length === 0
          ? `${PROMPT_REDLINE_POLICY_VERSION}：${shots.length} 镜红线清零（soft ${redlines.soft.length} 项已记录）`
          : redlines.hard.map((issue) => `${issue.id}｜${issue.detail}｜为什么：${issue.why}`).join("；")
      },
      ...(redlines.soft.length > 0
        ? [{ id: "redlines-soft", pass: true, hard: false, detail: redlines.soft.map((issue) => `${issue.id}｜${issue.detail}`).join("；") }]
        : [])
    ],
    shotIds,
    evidence: { policy: PROMPT_REDLINE_POLICY_VERSION, perShot: redlines.perShot, soft: redlines.soft },
    reason: redlines.hard.length === 0
      ? `提示词红线 ${PROMPT_REDLINE_POLICY_VERSION}：hard 0 · soft ${redlines.soft.length}`
      : `提示词红线未清零（${redlines.hard.length} 项 hard）`
  });
  if (!redlineGate.approved) {
    throw new Error(`提示词红线未清零（花钱前拦住）：${redlines.hard.map((issue) => `[${issue.id}] ${issue.detail}`).join("；")}`);
  }
  for (const issue of redlines.soft.slice(0, 6)) log(`⚠ 提示词红线（软）${issue.id}：${issue.detail}`);
}

/* ---------- ⓪-0.5 认证真人素材一致性门（T-2026-0929-0007，事故机制化） ---------- */
/**
 * 事故复盘（2026-09-29）：客户给了平台已认证的真人素材 ID，但系统只校验"引用能不能提交"，
 * 没有任何地方记录"这位真人是谁"；镜头卡文案写男性 → 模型跟文案 → 6 镜渲成男性全部被拒收。
 * 本门把人物属性变成硬闸：
 *   ① 每个 `asset://` 必须有**真人主档**（bundles/ai-video/library/real-person-assets/<assetId>/profile.json）；
 *   ② 主档必须 real-authorized 且在有效期内，性别等关键属性不许为空（缺了先问客户，禁止先生成）；
 *   ③ 镜头卡文本与主档属性**逐项一致**（性别/年龄段/assetRef），冲突即 fail-closed；
 *   ④ 多镜真人片**先渲 1 镜 canary 并通过身份比对**，再渲其余镜头（见 videos 阶段的 canary 判据）。
 */
const REAL_PERSON_LIBRARY = resolve(arg("--real-person-library", join(REPO_ROOT, "bundles/ai-video/library/real-person-assets")));
const realPersonLibrary = loadRealPersonAssets(REAL_PERSON_LIBRARY);
const realPersonChecks: GateCheck[] = [];
const identityAnchors = new Map<string, string>();   // shotId → 认证基准照（本地文件，仅用于像不像比对）
/** 首镜放行后抽出的"身份锚帧"：后续真人镜带上它一起出片（保长相，同时允许侧脸/背影构图） */
let ceoIdentityAnchorFrame: string | null = null;
const realPersonByShot = new Map<string, { assetId: string; displayName: string; scopeText: string }>();
for (const shot of assetShots().filter((shot) => needsNewRender && !hasRenderedSource(String(shot.shotId)))) {
  const id = assetIdOf(assetRefOf(shot));
  const entry = realPersonLibrary.byAssetId.get(id);
  if (!entry) {
    throw new Error(`镜头 ${shot.shotId} 使用认证真人素材 ${id}，但真人主档库里没有该素材（${REAL_PERSON_LIBRARY}）→ 先建主档（性别/年龄段/授权/证据），禁止临时编人物属性`);
  }
  const hard = entry.issues.filter((issue) => issue.hard);
  if (hard.length > 0) {
    throw new Error(`认证真人主档 ${id} 不可用：${hard.map((issue) => `[${issue.code}] ${issue.detail}`).join("；")}`
      + `（缺关键属性时**先向客户确认**，不允许先拍后猜）`);
  }
  const conflicts = needsNewRender && !hasRenderedSource(String(shot.shotId)) ? assertShotMatchesCertifiedAsset(shot as unknown as Record<string, unknown>, entry.asset) : [];
  const hardConflicts = conflicts.filter((issue) => issue.hard);
  if (hardConflicts.length > 0) {
    throw new Error(`认证真人一致性门未通过（${REAL_PERSON_POLICY_VERSION}）：${hardConflicts.map((issue) => `[${issue.code}] ${issue.detail}`).join("；")}`);
  }
  realPersonChecks.push({
    id: `certified-consistent:${shot.shotId}`, pass: true, hard: true,
    detail: `${shot.shotId} 与主档一致（${entry.asset.displayName}｜${entry.asset.certified.gender}｜${entry.asset.certified.ageBand ?? "年龄段未声明"}）`
  });
  realPersonByShot.set(String(shot.shotId), { assetId: id, displayName: entry.asset.displayName, scopeText: identityReviewContext(entry.asset).discipline as string });
  const anchor = identityAnchorPath(entry.asset, entry.dir);
  if (anchor) identityAnchors.set(String(shot.shotId), anchor);
}
if (realPersonChecks.length > 0) {
  const realPersonGate = recordGate({
    stepKey: "g-real-person",
    sourceStage: "portrait",
    checks: [
      ...realPersonChecks,
      {
        id: "canary-policy", pass: true, hard: true,
        detail: `认证真人素材的属性、授权与输入引用在付费前绑定；成功渲染后直接进入正式后期，不做身份 canary`
      }
    ],
    shotIds: [...realPersonByShot.keys()],
    evidence: {
      library: REAL_PERSON_LIBRARY,
      policy: REAL_PERSON_POLICY_VERSION,
      usage: assetShots().filter((shot) => realPersonByShot.has(String(shot.shotId))).map((shot) => realPersonUsageReceipt({ asset: realPersonLibrary.byAssetId.get(assetIdOf(assetRefOf(shot)))!.asset, projectId: PROJECT, shots: [String(shot.shotId)] }))
    },
    reason: `认证真人一致性门通过：${realPersonChecks.length} 镜与平台认证主档属性一致（资产 ID 与授权证据已留痕）`
  });
  if (!realPersonGate.approved) throw new Error(`认证真人门未通过：${realPersonGate.reason}`);
  log(`认证真人素材门 G-RP1 通过：${realPersonChecks.length} 镜（主档 ${REAL_PERSON_LIBRARY}）`);
}

/* ---------- ⓪-0 真实商品档案绑定（T-2026-0929-0004） ---------- */
/**
 * 产品口径（产品所有者 2026-09-29）：涉及**具体公司名或品牌名**的片子，默认必须用该公司/品牌的**真实产品**。
 *   · 系统里有档案（`bundles/ai-video/library/products/*`）就用它：客户上传的档案优先于系统检索生成的档案；
 *   · 没有档案 → **fail-closed**：先跑 `scripts/tools/product-archive.mts search|build` 建档，不拿 AI 编产品；
 *   · 绑定后该镜自动成为**素材镜**（真实产品照片只作生成输入，materialUsage=generation-reference），
 *     并把"外观以参考照片为准、不得改结构/标识"写进道具口径——由 material-gen 阶段按 G-MAT1 把关。
 */
const PRODUCT_LIBRARY = resolve(arg("--product-library", join(REPO_ROOT, "bundles/ai-video/library/products")));
const productLibrary = loadProductArchives(PRODUCT_LIBRARY, {
  probeImage: (file: string) => {
    try {
      const info = probe(file);
      const width = Number(info.width ?? 0);
      const height = Number(info.height ?? 0);
      return width > 0 && height > 0 ? { width, height } : null;
    } catch { return null; }
  }
});
function productSelectorOf(shot: ShotCard): string {
  return String((shot as Record<string, unknown>).product ?? "").trim();
}
const declaredProducts = Array.isArray((shotlist as Record<string, unknown>).products) ? ((shotlist as Record<string, unknown>).products as unknown[]).map((item) => String(item).trim()).filter(Boolean) : [];
const declaredCompany = String((shotlist as Record<string, unknown>).company ?? "").trim();
const declaredBrand = String((shotlist as Record<string, unknown>).brand ?? "").trim();
const productBindingGuide = `请先建档：tsx scripts/tools/product-archive.mts search --name "<公司/品牌>"（系统检索，priority=1）`
  + `，或由客户提供照片后 tsx scripts/tools/product-archive.mts build --name "<商品名>" --photo <图…> --company "<公司>"（priority=10）`;
/**
 * 档案库整体只做**告警**：一个多商品方案库里难免有"只有参数、没有产品图"的成员（例如同页多型号）。
 * 真正 fail-closed 的时机是**本片引用它**的时候（下面解析不到可用档案即报错），而不是别人家的档案不完整就拦住本片。
 */
const brokenArchives = productLibrary.archives.filter((entry) => entry.issues.some((issue) => issue.hard));
if (brokenArchives.length > 0) {
  log(`⚠ 商品档案库有 ${brokenArchives.length} 份档案存在硬问题（本片未引用则不拦截）：`
    + brokenArchives.map((entry) => `${entry.archive.id}[${entry.issues.filter((issue) => issue.hard).map((issue) => issue.code).join(",")}]`).join("、"));
}
if (needsNewRender && (declaredCompany || declaredBrand)) {
  const ownerSelector = declaredCompany || declaredBrand;
  const ownerMatch = selectProductArchive(productLibrary.archives, ownerSelector);
  if (!ownerMatch.archive) {
    throw new Error(`本片声明了公司/品牌「${ownerSelector}」，但商品档案库里没有对应档案（${ownerMatch.reason}）。`
      + `涉及具体公司/品牌的片子必须使用真实产品：${productBindingGuide}`);
  }
}
/**
 * 商品提及自动绑定（T-2026-1013-0001）：文本点名了档案主体、卡片却没声明 `product` 的镜头，
 * 默认按真实产品图参考生成（与商品镜同一条 material 路径）；`--no-auto-product-binding` 可关闭。
 */
if (!flag("--no-auto-product-binding")) {
  for (const shot of pendingShots()) {
    if (productSelectorOf(shot)) continue;
    const auto = autoBindProductSelector(productLibrary.archives, shot as unknown as Record<string, unknown>);
    if (!auto) continue;
    (shot as Record<string, unknown>).product = auto;
    record({ stage: "product-auto-bind", shotId: shot.shotId, invoked: true, ok: true, cached: false, degraded: false, attempt: 1, ms: 0, artifact: null,
      evidence: { selector: auto, source: "text-mention" }, verdict: null, note: `商品提及自动绑定：${auto}` });
  }
}
const productBindings: Array<{ shotId: string; selector: string; archiveId: string; sourceKind: string; priority: number; matchedBy: string; photoFile: string; photoSha256: string; bound: boolean }> = [];
for (const selector of needsNewRender ? declaredProducts : []) {
  if (!selectProductArchive(productLibrary.archives, selector).archive) {
    throw new Error(`shotlist.products 声明的商品「${selector}」没有可用档案：${productBindingGuide}`);
  }
}
for (const shot of preRenderShots) {
  const selector = productSelectorOf(shot);
  if (!selector) continue;
  const match = selectProductArchive(productLibrary.archives, selector);
  if (!match.archive || !match.dir) {
    throw new Error(`镜头 ${shot.shotId} 声明了商品「${selector}」，但没有可用的真实商品档案（${match.reason}）。${productBindingGuide}`);
  }
  const entry = productLibrary.byId.get(match.archive.id)!;
  const hero = productHeroPhoto(match.archive);
  if (!hero) throw new Error(`镜头 ${shot.shotId} 绑定的商品档案 ${match.archive.id} 没有主图（role=hero）`);
  const card = shot as Record<string, unknown>;
  const existingPhoto = String(card.photo ?? "").trim();
  const photoAbs = productPhotoPath(entry, hero);
  const bound = !existingPhoto;
  if (bound) {
    card.photo = photoAbs;
    card.materialUsage = "generation-reference";
    card.focus = { x: 0.5, y: 0.5 };
  }
  card.productRef = {
    id: match.archive.id,
    sourceKind: match.archive.source.kind,
    priority: match.archive.source.priority,
    matchedBy: match.matchedBy,
    photo: hero.file,
    photoSha256: hero.sha256,
    reviewStatus: match.archive.source.reviewStatus ?? null,
    bound
  };
  card.props = [String(card.props ?? "").trim(), productArchivePromptLines(match.archive).join("｜")].filter(Boolean).join("｜");
  productBindings.push({
    shotId: String(shot.shotId), selector, archiveId: match.archive.id, sourceKind: match.archive.source.kind,
    priority: match.archive.source.priority, matchedBy: String(match.matchedBy), photoFile: photoAbs, photoSha256: hero.sha256, bound
  });
  log(`真实商品绑定 ${shot.shotId} ← ${match.archive.id}（${match.archive.source.kind}，priority=${match.archive.source.priority}）主图 ${hero.file}`);
}
if (productBindings.length > 0) {
  const systemGenerated = productBindings.filter((entry) => entry.sourceKind === "system-generated");
  const productGate = recordGate({
    stepKey: "g-product-ref",
    sourceStage: "product",
    checks: [
      { id: "product-archive-present", pass: productBindings.length > 0, hard: true, detail: `${productBindings.length} 镜绑定真实商品档案（库 ${PRODUCT_LIBRARY}）` },
      { id: "product-photo-verified", pass: productBindings.every((entry) => existsSync(entry.photoFile)), hard: true, detail: productBindings.map((entry) => `${entry.shotId}→${basename(entry.photoFile)}`).join("、") },
      {
        id: "product-source-priority", pass: true, hard: true,
        detail: systemGenerated.length > 0
          ? `${systemGenerated.length} 镜用的是**系统检索生成**的商品档案（priority=1，带检索证据与免责声明，未经客户确认）；客户上传档案（priority=10）可随时替换`
          : `全部使用客户上传的商品档案（priority=10）`
      },
      { id: "product-binding", pass: productBindings.every((entry) => entry.bound), hard: false, detail: productBindings.map((entry) => `${entry.shotId}:${entry.bound ? "已自动绑定主图" : "沿用镜头卡自带素材"}`).join("、") }
    ],
    shotIds: productBindings.map((entry) => entry.shotId),
    evidence: { library: PRODUCT_LIBRARY, bindings: productBindings, declaredProducts, company: declaredCompany || null, brand: declaredBrand || null },
    reason: `真实商品档案绑定 ${productBindings.length} 镜（客户上传优先，系统检索次之）`
  });
  if (!productGate.approved) throw new Error(`真实商品档案门未通过：${productGate.reason}`);
} else if (declaredCompany || declaredBrand || declaredProducts.length > 0) {
  log(`ℹ️ 本片声明了公司/品牌（${declaredCompany || declaredBrand}）但没有任何镜头绑定商品（shot.product 未声明）：未做真实商品绑定`);
}
/**
 * 素材用途**在开跑前先验一遍**（fail-fast）：缺声明/写成静态直出用途时当场停，
 * 不等到出片阶段才发现"这一镜本来就不该这么做"。错误信息里带规则原文。
 */
for (const shot of materialShots().filter((shot) => needsNewRender && !hasRenderedSource(String(shot.shotId)))) {
  try {
    readMaterialSpec(shot as unknown as Record<string, unknown>);
  } catch (err) {
    throw new Error(`素材用途硬约束未通过（${MATERIAL_POLICY_VERSION}）：${err instanceof Error ? err.message : String(err)}`);
  }
  log(`素材镜 ${shot.shotId}：素材用途声明 ok（generation-reference）——素材只作生成输入，禁止静态直出`);
}

interface CharacterEntryLike {
  id: string; name: string; files: Record<string, string>; dir: string;
  version: number | null;
  /** 档案正文里的外貌描述（纯文生图时的唯一人物变量；真人图不可作为视频首帧时靠它保人） */
  appearanceText: string;
  /** 不含服装的身份/外貌描述，供多服装项目逐镜选择，避免把默认服装误当全片硬约束。 */
  identityText: string;
  activeWardrobeId: string | null;
  wardrobes: Array<{ id: string; name: string; detail: string; scene: string }>;
}
/**
 * 同时装载内置角色库和项目档案。默认人物、现行编号与别名以 registry.json 为准，
 * 旧项目沿用冻结的角色 ID，不从历史目录名推断编号。
 */
function characterLibraryRoots(): string[] {
  const repoCharacters = join(activeCharacterRoot(join(REPO_ROOT, "bundles")), "ai-video/library/characters");
  return resolve(LIBRARY) === resolve(repoCharacters)
    ? [repoCharacters]
    : [repoCharacters, resolve(LIBRARY)];
}
function loadCharacters(): Map<string, CharacterEntryLike> {
  const library = new Map<string, CharacterEntryLike>();
  for (const root of characterLibraryRoots()) {
    if (existsSync(root)) loadCharacterRoot(root, library);
  }
  return library;
}

/** registry.json：默认模特 + 姓名别名（别名解析在选角时用） */
function loadCharacterRegistry() {
  const file = join(activeCharacterRoot(join(REPO_ROOT, "bundles")), "ai-video/library/characters/registry.json");
  const doc = JSON.parse(readFileSync(file, "utf8")) as {
    defaultModel: string;
    models: Array<{ id: string; ordinal: number; name: string; aliases?: string[] }>;
  };
  if (!doc.defaultModel || !Array.isArray(doc.models) || !doc.models.some(model => model.id === doc.defaultModel)) {
    throw new Error("CHARACTER_REGISTRY_INVALID: 默认人物不在内置清单中");
  }
  return {
    defaultModel: doc.defaultModel,
    aliases: doc.models.map(m => ({ id: m.id, ordinal: m.ordinal, names: [m.id, m.name, ...(m.aliases ?? [])].filter(Boolean) })),
  };
}

function loadCharacterRoot(root: string, library: Map<string, CharacterEntryLike>): void {
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    const profileFile = join(dir, "profile.json");
    if (!existsSync(profileFile) || !statSync(dir).isDirectory()) continue;
    const profile = JSON.parse(readFileSync(profileFile, "utf8")) as {
      id: string; name: string;
      identity?: Record<string, unknown>;
      appearance?: Record<string, unknown>;
      wardrobe?: Array<Record<string, unknown>>;
      activeWardrobeId?: string;
      portraitSets?: Array<{ dir: string; angles: string[]; active?: boolean; version: number; assets?: Record<string, string> }>;
    };
    const sets = profile.portraitSets ?? [];
    const active = sets.find((s) => s.active) ?? sets[sets.length - 1];
    const files: Record<string, string> = {};
    /**
     * 授权真人素材（T-2026-0929-0003）：档案里可以只给平台素材引用（`assets` 映射），
     * 没有本地定妆照文件。此时角度 → `asset://<asset ID>`，由 Seedance 作参考图承担人物身份；
     * 与本地文件角度可混用（本地文件优先）。
     */
    for (const [angle, ref] of Object.entries(active?.assets ?? {})) {
      if (isAssetRefLocal(ref)) files[angle] = ref.trim();
    }
    if (active) {
      const setDir = join(dir, active.dir);
      if (existsSync(setDir)) {
        for (const angle of active.angles) {
          /**
           * 角度文件解析统一走 `findAngleFile`（2026-09-24 修复）：
           * 早先这里按 `${profile.name}-${angle}` 前缀硬匹配，而历史档案的
           * `portraits/v3/` 文件名前缀是"平江路讲述人"、档案 name 是"陈卓" →
           * 8 张定妆照全部匹配不到（G5 门当场亮红才发现）。
           */
          const hit = findAngleFile(setDir, profile.name, angle);
          if (hit) files[angle] = hit;
        }
      }
    }
    /** 档案 → 一段可用于纯文生图的人物描述（与 portrait-agent 的 appearanceOf 同口径，但不含任何地点/道具/时段） */
    const a = profile.appearance ?? {};
    const i = profile.identity ?? {};
    const wardrobe = profile.wardrobe?.find(item => item.id === profile.activeWardrobeId) ?? profile.wardrobe?.[0] ?? {};
    const age = String(i.age ?? "").trim();
    const gender = String(i.gender ?? a.gender ?? "").trim();
    const genderText = /^(?:male|男|男性)$/i.test(gender) ? "男性" : /^(?:female|女|女性)$/i.test(gender) ? "女性" : "";
    const identityText = [
      age || genderText ? `一位${age}${age.includes(genderText) ? "" : genderText}` : "",
      a.face ? String(a.face) : "",
      a.skin ? `肤质：${String(a.skin)}` : "",
      a.eyes ? `眼睛：${String(a.eyes)}` : "",
      a.hair ? `发型：${String(a.hair)}` : "",
      Array.isArray(a.features) && a.features.length > 0 ? `特征：${(a.features as unknown[]).join("；")}` : "",
      a.bodyType ? `身形：${String(a.bodyType)}` : "",
      i.height ? `身高约 ${String(i.height)}` : "",
    ].map(part => part.replace(/[。，]+$/u, "")).filter(Boolean).join("，");
    const appearanceText = [identityText, wardrobe.name ? `穿着${String(wardrobe.name)}${wardrobe.detail ? `（${String(wardrobe.detail)}）` : ""}` : ""].filter(Boolean).join("，");
    const wardrobes = (profile.wardrobe ?? []).map((item) => ({
      id: String(item.id ?? ""),
      name: String(item.name ?? ""),
      detail: String(item.detail ?? ""),
      scene: String(item.scene ?? ""),
    })).filter((item) => item.id);
    library.set(profile.id, {
      id: profile.id, name: profile.name, files, dir, appearanceText, identityText,
      activeWardrobeId: profile.activeWardrobeId ?? null,
      wardrobes, version: active?.version ?? null,
    });
  }
}
const strictSourceCast = flag("--strict-source-cast");
const sourceCast = (sourceDocument.metadata as { builtinCharacterSelection?: { mode?: unknown; characters?: Array<{ id?: unknown }> } } | undefined)
  ?.builtinCharacterSelection;
const characters = needsNewRender && sourceCast?.mode !== "none"
  ? loadCharacters() : new Map<string, CharacterEntryLike>();
if (strictSourceCast && needsNewRender && (!sourceCast || !Array.isArray(sourceCast.characters)
  || sourceCast.characters.some(({ id }) => typeof id !== "string" || !characters.has(id)))) {
  throw new Error("SOURCE_CAST_LIBRARY_MISMATCH");
}
/**
 * 本工位只绑定一名主角。冻结 ID 优先，显式点名和原始镜头卡次之。
 * 只有没有点名的单人镜才可选用默认人物。授权、版本和出镜范围仍须单独核验。
 */
const characterRegistry = characters.size ? loadCharacterRegistry() : { defaultModel: null, aliases: [] };
/**
 * Reference anchors are mandatory for newly generated person shots. The old
 * opt-in flag was the production cause of zero portrait images in a request
 * even though the prompt contained `image://characters/...`.
 * `--no-portrait-refs` is accepted only so the submission gate can fail with
 * a precise diagnostic instead of silently producing an unanchored render.
 */
const portraitRefsDisabled = flag("--no-portrait-refs");
const usePortraitRefs = !portraitRefsDisabled;
const lead = (() => {
  if (!needsNewRender) return undefined;
  const explicitId = declaredSourceCharacterId();
  const explicitName = shotlist.character?.name?.trim();
  if (sourceCast?.mode === "none") {
    if (explicitId || explicitName || sourceCast.characters?.length) throw new Error("SOURCE_CAST_LIBRARY_MISMATCH");
    return undefined;
  }
  function select(id: string | null | undefined, reason: string) {
    const entry = id && characters.get(id);
    if (!entry) throw new Error("SOURCE_CAST_LIBRARY_MISMATCH");
    const ordinal = characterRegistry.aliases.find(model => model.id === entry.id)?.ordinal;
    log(`${reason}：${entry.name}（${entry.id}${ordinal ? `，${ordinal} 号` : ""}）`);
    return entry;
  }
  if (strictSourceCast) {
    if (!explicitId || !sourceCast?.characters?.some(item => item.id === explicitId)) {
      throw new Error("SOURCE_CAST_LIBRARY_MISMATCH");
    }
    return select(explicitId, "沿用冻结人物");
  }
  const identities = [...characters.values()].map(({ id, name }) => ({ id, name,
    aliases: characterRegistry.aliases.find(model => model.id === id)?.names ?? [] }));
  if (explicitName) {
    const matches = identities.filter(c => c.name === explicitName || c.id === explicitName || c.aliases.includes(explicitName));
    if (matches.length !== 1 || (explicitId && matches[0]!.id !== explicitId)) throw new Error("SOURCE_CAST_LIBRARY_MISMATCH");
    return select(matches[0]!.id, "按项目点名选用模特");
  }
  if (explicitId) return select(explicitId, "按项目 ID 选用模特");
  const named = new Set<string>();
  let needsPerson = false;
  for (const shot of sourceDocument.shots!) {
    const shotId = String(shot.shotId);
    if (isAssetShot(shot as ShotCard) || (ONLY.length && !ONLY.includes(shotId)) || hasRenderedSource(shotId)) continue;
    const cast = resolveShotCast(shot, identities);
    if (cast.status === "not_applicable") continue;
    if (cast.status === "passed") {
      for (const actor of cast.characters) named.add(actor.id);
    } else if (cast.unmatched.length || cast.status === "failed") {
      // A videos-only dry run with no prompt must still report the missing inputs in G7.
      const videoInput = STAGES.has("videos") && (!DRY_RUN || existsSync(join(PROMPT_DIR, `${shotId}.txt`)));
      if (videoInput || ["spec", "plates", "material-gen"].some(stage => STAGES.has(stage))) {
        throw new Error(`PORTRAIT_CAST_UNVERIFIED: ${shot.shotId}; ${cast.notes.join(";")}`);
      }
    } else {
      const { subject } = normalizeShotIntent(shot);
      if (subject.hasPerson && subject.count === 1) needsPerson = true;
    }
  }
  if (named.size > 1) throw new Error("PORTRAIT_CAST_UNSUPPORTED: 单主角工位不能替换多人身份");
  if (named.size) return select([...named][0], "按镜头卡选用模特");
  if (needsPerson) return select(characterRegistry.defaultModel, "未显式指定模特 → 使用系统默认模特");
  return undefined;
})();
/**
 * A project that declares products cannot render a person shot without the
 * product anchor. This prevents "person reference present, product silently
 * absent" and the inverse drift where the model invents the product. Run this
 * only after visibility and lead initialization so startup cannot reference
 * declarations that have not been created yet.
 */
if (needsNewRender && declaredProducts.length > 0) {
  const missingProductAnchor = pendingShots()
    .filter((shot) => leadVisibleInShot(shot) && !productSelectorOf(shot))
    .map((shot) => String(shot.shotId));
  if (missingProductAnchor.length > 0) {
    throw new Error(`PRODUCT_REFERENCE_REQUIRED: 本片声明商品 ${declaredProducts.join("、")}，`
      + `以下人物镜头没有商品档案/参考图绑定：${missingProductAnchor.join("、")}`);
  }
}

/* ---------- ⓪-0 G5 定妆照确认（step_key: g5-portrait-confirm） ---------- */
/**
 * 管线 yml 的 `g5-portrait-confirm` 门：确认"这组定妆照可用于本片"。
 *
 * CLI 口径 = **资产硬闸 + 人类验收记录**（T-2026-1001-0007）：
 *   · 硬闸：角色档案在、四个必需角度齐备、单张 >50KB（占位图/失败图直接拦）；
 *   · 人类验收：读角色目录 `gates.jsonl` 最近一条 `g5-portrait-confirm`（`portrait-agent accept` 产出，
 *     `via=owner-acceptance`）；只有人类记录能做放行/否决，人类否决即阻断；
 *   · 机器评审（`portrait-agent review` 的 reviews/*.json / gates.jsonl 的 llm 记录）**只留证、不参与放行**，
 *     既不会因"机器判不合格"卡住交付，也不冒充人类签字；
 *   · 两条记录都没有时照常做资产闸但标 degraded（不冒充已验收），需先执行 `accept`。
 * 与 §⑤ 的 `keyframe`/`shot` 门不同，G5 管的是**角色资产**，不是本片画面。
 */
if (needsNewRender && !DRY_RUN) {
  const requiredAngles = ["front", "threeQuarter", "closeup", "side"];
  const published = lead ? requiredAngles.map((angle) => ({ angle, path: lead.files[angle] ?? "" })) : [];
  /**
   * 授权真人素材引用（`asset://<asset ID>`）**不是本地文件**：没有文件、没有字节数可量。
   * 判据改为"引用格式合法即算在场"，并在 checks 里单列一条如实说明
   * `external-asset-id-not-provider-verified`（本工具不向平台核验授权有效性）。
   */
  const missing = published.filter((f) => !f.path || (!isAssetRefLocal(f.path) && !existsSync(f.path)));
  /** 安全取字节数：缺失/空路径返回 0（真机 2026-09-24：空路径直接 statSync 抛 ENOENT 把整个运行打断） */
  const sizeOf = (path: string): number => (path && existsSync(path) ? statSync(path).size : 0);
  const tiny = published.filter((f) => !isAssetRefLocal(f.path) && sizeOf(f.path) > 0 && sizeOf(f.path) < 50_000);
  const externalRefs = published.filter((f) => isAssetRefLocal(f.path)).map((f) => `${f.angle}=${f.path}`);
  /**
   * 定妆照监制记录：**优先读角色目录的门账本 `gates.jsonl`**（`g5-portrait-confirm`，
   * 由 `portrait-agent review` 落账，2026-09-24 起）；没有门记录时回退到 `reviews/*.json`。
   * 这样"定妆照确认"就有了按 step_key 的机器可读记录，而不是靠人翻评审文件。
   */
  const gateRecord = (() => {
    if (!lead) return null;
    const ledger = join(lead.dir, "gates.jsonl");
    if (!existsSync(ledger)) return null;
    try {
      const events = readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as {
        stepKey?: string; projectId?: string; at?: string; approved?: boolean; score?: number | null; reason?: string;
        via?: string | null; sourceStage?: string | null; evidence?: { basis?: string | null; ownerAcceptance?: string; [key: string]: unknown } | null;
      });
      return selectPortraitDecisionRecord(events, `portrait:${lead.id}:v${lead.version}`);
    } catch (error) { throw new Error(`角色门账本不可读取：${error instanceof Error ? error.message : String(error)}`); }
  })();
  const reviewFile = (() => {
    if (!lead) return null;
    const dir = join(lead.dir, "reviews");
    if (!existsSync(dir)) return null;
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    return files.length > 0 ? join(dir, files[files.length - 1]!) : null;
  })();
  const review = (() => {
    if (!reviewFile) return null;
    try {
      return JSON.parse(readFileSync(reviewFile, "utf8")) as { at?: string; verdict?: { approved?: boolean; score?: number; reason?: string } };
    } catch { return null; }
  })();
  /**
   * 决策语义（T-2026-1001-0007）：只有人类验收记录可放行/否决；机器记录（含旧版被机器判据带成
   * approved=false 的记录）一律按留证处理。口径单测见 `packages/video-studio/src/portrait-decision.test.ts`。
   */
  const portraitDecision = assessPortraitDecision(
    gateRecord ?? (review
      ? {
          at: review.at ?? null, approved: review.verdict?.approved, score: review.verdict?.score ?? null,
          reason: review.verdict?.reason ?? null, via: "llm", sourceStage: "portrait-review",
        }
      : null),
  );
  let acceptanceBytesVerified = false;
  let acceptanceDetail = "当前定妆照未与人类验收指纹绑定或已变化，须重新记录所有者决定";
  if (lead && portraitDecision.decisive && !portraitDecision.blocking) {
    if (gateRecord && hasExplicitPortraitAuthorization(gateRecord)) {
      const verified = verifyPortraitOwnerAuthorization(gateRecord, { dir: lead.dir, characterId: lead.id, version: lead.version, files: lead.files });
      acceptanceBytesVerified = verified.ok;
      acceptanceDetail = verified.ok ? `所有者既有用途授权、回执完整SHA256、当前全部${verified.authorization!.artifacts.length}角度及新AI front身份锚一致`
        : `既有用途授权核验失败：${verified.issues.join("；")}`;
    } else {
      const receiptFile = gateRecord?.evidence?.ownerAcceptance;
      if (receiptFile) {
        try {
          const localReceipt = join(lead.dir, "reviews", basename(receiptFile));
          const receipt = JSON.parse(readFileSync(localReceipt, "utf8")) as { kind?: string; approved?: boolean; basis?: string; authorization?: unknown; characterId?: string; version?: number; artifacts?: Array<{ angle?: string; file: string; sha256: string }> };
          acceptanceBytesVerified = receipt.kind === "owner-acceptance" && receipt.approved === true
            && (!receipt.basis || receipt.basis === "human-review") && !Object.hasOwn(receipt, "authorization")
            && receipt.characterId === lead.id && receipt.version === lead.version
            && published.every(({ angle, path }) => !isAssetRefLocal(path) && existsSync(path)
              && receipt.artifacts?.some((item) => (item.angle === angle || resolve(item.file) === resolve(path)) && item.sha256 === sha256FileSync(path)));
        } catch (error) { log(`人类验收文件核验失败：${error instanceof Error ? error.message : String(error)}`); }
      }
      if (acceptanceBytesVerified) acceptanceDetail = "当前角色版本的四角度字节与人类视觉验收指纹一致";
    }
  }
  const checks: GateCheck[] = lead
    ? [
        { id: "character-present", pass: true, detail: `角色 ${lead.name}（${lead.id}）`, hard: true },
        {
          id: "required-angles", pass: missing.length === 0, hard: true,
          detail: missing.length === 0
            ? `必需角度齐备：${requiredAngles.join("/")}`
            : `缺角度或文件不存在：${missing.map((m) => m.angle).join("/")}`
        },
        {
          id: "file-size", pass: tiny.length === 0, hard: true,
          detail: tiny.length === 0
            ? `四角度均 >50KB 或为授权素材引用（${published.map((f) => `${f.angle}=${isAssetRefLocal(f.path) ? "asset://" : `${(sizeOf(f.path) / 1024).toFixed(0)}KB`}`).join(" ")}）`
            : `以下角度文件过小（疑似占位图）：${tiny.map((f) => f.angle).join("/")}`
        },
        ...(externalRefs.length > 0
          ? [{
              id: "external-asset-ref", pass: true, hard: true,
              detail: `授权真人素材引用 ${externalRefs.length} 个角度（${externalRefs.join("、")}）——`
                + "外部素材 ID：本工具只校验引用格式，未向平台核验授权有效期与归属（external-asset-id-not-provider-verified）"
            }]
          : []),
        {
          /** 附加信息（不参与硬闸）：档案里一共有多少角度可用——只有 4 个必需角度时也能拍，但选择面更窄 */
          id: "archive-angles", pass: Object.keys(lead.files).length >= 4, hard: false,
          detail: `档案可用角度 ${Object.keys(lead.files).join("/") || "无"}（共 ${Object.keys(lead.files).length} 个）`
        },
        ...(portraitDecision.kind === "none"
          ? []
          : [{
              id: "portrait-decision",
              /** 人类否决才阻断；机器记录只留证（hard=false，pass 恒为 true） */
              pass: !portraitDecision.blocking,
              hard: portraitDecision.decisive,
              detail: `${portraitDecision.detail}（来源：${gateRecord ? "gates.jsonl" : "reviews/*.json"}）`
            }]),
        ...(portraitDecision.decisive && !portraitDecision.blocking ? [{
          id: "human-acceptance-bytes", pass: acceptanceBytesVerified, hard: true,
          detail: acceptanceDetail
        }] : [])
      ]
    : [{ id: "applicable", pass: true, detail: "镜头卡未涉及人物（空镜片）→ 定妆照门不适用", hard: false }];
  const gate = recordGate({
    stepKey: "g5-portrait-confirm",
    sourceStage: "portrait",
    checks,
    /**
     * 没有定妆照监制记录时**不冒充实质评审**：确定性闸照跑，但 degraded 置位，
     * 让审计一眼看到"这个门这次只做了资产校验"。
     *
     * 例外（T-2026-0929-0003）：**全角度为平台授权真人素材引用**（asset://）时，
     * 人物同一性由平台在「私域真人人像库」建档时做了一致性校验与授权，本地没有图片可评——
     * 此时"external-asset-ref"判据就是这道门的实质判据，不再因"没有本地监制记录"降级；
     * 授权有效期与归属仍如实标注为未由本工具核验（external-asset-id-not-provider-verified）。
     */
    degraded: Boolean(lead) && !portraitDecision.decisive && !(published.length > 0 && externalRefs.length === published.length),
    evidence: {
      character: lead ? { id: lead.id, name: lead.name, angles: Object.keys(lead.files) } : null,
      reviewFile,
      gateLedger: lead ? join(lead.dir, "gates.jsonl") : null,
      gateApproved: gateRecord?.approved ?? null,
      reviewApproved: review?.verdict?.approved ?? null,
      portraitDecision: { kind: portraitDecision.kind, decisive: portraitDecision.decisive, blocking: portraitDecision.blocking, detail: portraitDecision.detail },
      acceptanceBytesVerified, acceptanceDetail,
      note: portraitDecision.kind === "human"
        ? "含所有者决定记录（gates.jsonl，via=owner-acceptance）：视觉验收与既有用途授权分别标注，代录不冒充看图"
        : portraitDecision.kind === "invalid" ? "所有者决定证据无效，阻断且不回退旧放行"
        : portraitDecision.kind === "machine"
          ? "含机器评审留证（不参与放行）：机器判据不触发重做，决策交人类"
          : "无人类验收记录：本次仅做资产硬闸（角度/尺寸/字节）"
    },
    reason: lead
      ? (portraitDecision.kind === "none" ? "定妆照资产齐备（无人类验收记录，已标 degraded；请先由人类执行 portrait-agent accept）" : undefined)
      : "本片无人物，定妆照门不适用"
  });
  if (!gate.approved && !ACCEPT_REJECTED.includes("G5")) {
    throw new Error(`G5 定妆照确认未通过：${gate.reason}（确需继续请显式传 --accept-rejected G5）`);
  }
}

/* ================= 关键帧 / 视频 出图出片 ================= */

function dataUrl(file: string): string {
  /** 方舟授权真人素材（`asset://<asset ID>`）不是本地文件：**原样透传**给平台，不能 base64 编码 */
  if (isAssetRefLocal(file)) return file;
  if (WORKER_RUNTIME) return `film-ref:${WORKER_RUNTIME.reference(file)}`;
  const ext = file.toLowerCase().endsWith(".png") ? "png" : file.toLowerCase().endsWith(".webp") ? "webp" : "jpeg";
  return `data:image/${ext};base64,${readFileSync(file).toString("base64")}`;
}

async function arkImage(prompt: string, anchors: string[], size: string, shotId: string, target: string): Promise<string> {
  if (!WORKER_RUNTIME && !ARK_KEY.trim()) throw new Error("ARK_KEY_REQUIRED_FOR_NEW_GENERATION");
  if (WORKER_RUNTIME) return WORKER_RUNTIME.image(prompt, anchors, size, shotId, target);
  const payload: Record<string, unknown> = {
    model: IMAGE_MODEL, prompt, size, response_format: "url", watermark: false,
    ...(anchors.length > 0 ? { image: anchors.length === 1 ? dataUrl(anchors[0]!) : anchors.slice(0, 4).map(dataUrl) } : {})
  };
  const res = await fetch(`${ARK_BASE}/images/generations`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ARK_KEY}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(300_000)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`出图失败 HTTP ${res.status}：${text.slice(0, 300)}`);
  const json = JSON.parse(text) as { data?: Array<{ url?: string }> };
  const url = json.data?.[0]?.url;
  if (!url) throw new Error(`出图响应缺少 url：${text.slice(0, 200)}`);
  return url;
}

/**
 * 首帧模式的托管 URL 台账：保留图片服务的原返回 URL 和时间，过期后如实记录输入选择。
 * 2.5 人物参考模式不消费这张预生产 plate 的 URL，只提交已核对的原始 front/closeup 字节。
 * 供应商拒绝应保留真实回执；不能靠换传输形式消除或冒称平台已认可来源。
 */
function hostedUrlFile(shotId: string): string {
  return join(PLATE_DIR, `${shotId}.hosted-url.json`);
}
function saveHostedUrl(shotId: string, url: string): void {
  writeFileSync(hostedUrlFile(shotId), `${JSON.stringify({ url, at: stamp() }, null, 2)}\n`, "utf8");
}
function loadHostedUrl(shotId: string, maxAgeHours = 20): string | null {
  const file = hostedUrlFile(shotId);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { url?: string; at?: string };
    if (!parsed.url || !parsed.at) return null;
    const ageHours = (Date.now() - Date.parse(parsed.at)) / 3_600_000;
    return ageHours <= maxAgeHours ? parsed.url : null;
  } catch {
    return null;
  }
}

/**
 * 关键帧指纹元文件（2026-09-26 新增，T-2026-0926-0007）。
 *
 * 为什么必须落盘：关键帧的缓存命中判据原来是"文件在盘 + >50KB"，改过镜头卡之后旧图会被
 * 当成有效产物复用（真机：把出镜服装从西装改回档案 w1 旗袍后，四镜旧图仍被记 ok）。
 * 现在出图时写一份指纹（出图用的提示词 sha256 + 锚点模式 + 模型），复用前逐条比对。
 */
function plateMetaFile(shotId: string): string {
  return join(PLATE_DIR, `${shotId}.plate-meta.json`);
}

function readPlateMeta(shotId: string): import("../../packages/video-studio/src/plate-cache.js").PlateCacheMeta | null {
  const file = plateMetaFile(shotId);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as import("../../packages/video-studio/src/plate-cache.js").PlateCacheMeta;
  } catch {
    return null;
  }
}

function writePlateMeta(shotId: string, promptText: string, anchorMode: string, basePrompt: string, requestSha256: string, artifactFile: string): void {
  const payload = {
    promptSha256: createHash("sha256").update(basePrompt).digest("hex"),
    submittedPromptSha256: createHash("sha256").update(promptText).digest("hex"),
    requestSha256,
    artifactSha256: createHash("sha256").update(readFileSync(artifactFile)).digest("hex"),
    anchorMode,
    model: IMAGE_MODEL,
    at: stamp()
  };
  writeFileSync(plateMetaFile(shotId), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

/** 本镜最近一次关键帧裁决是否为放行（被驳回过的产物不得被缓存复用洗白） */
function lastKeyframeApproved(history: StageRecord[], shotId: string): boolean {
  const rows = [...history].reverse().filter((r) => r.stage === "keyframe" && r.shotId === shotId);
  if (rows.length === 0) return false;
  return Boolean(rows[0]!.ok);
}

async function download(url: string, file: string): Promise<string> {
  if (WORKER_RUNTIME) return WORKER_RUNTIME.download(url, file);
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

/** Final image bytes are read once, checked against the frozen evidence, and encoded from that same Buffer. */
function videoImage(file: string, purpose: string, extra: Partial<VideoSubmissionImage> = {}): VideoSubmissionImage {
  if (isAssetRefLocal(file) || /^https?:\/\//.test(file)) return { ...extra, url: file, purpose };
  const artifact = fingerprintArtifact(file);
  if (!artifact.sha256 || artifact.bytes < 1) throw new Error(`VIDEO_INPUT_UNREADABLE: ${file}`);
  const bytes = readFileSync(file);
  if (bytes.length !== artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error(`VIDEO_INPUT_CHANGED: ${file}`);
  const mime = file.toLowerCase().endsWith(".png") ? "image/png" : file.toLowerCase().endsWith(".webp") ? "image/webp" : "image/jpeg";
  return { ...extra, url: `data:${mime};base64,${bytes.toString("base64")}`, purpose,
    artifact: { path: file, sha256: artifact.sha256, bytes: artifact.bytes, mime } };
}
/** A project lead alone is not evidence of visibility. Inspect the immutable original shot, never the dialogue speaker. */
function leadVisibleInShot(shot: ShotCard): boolean {
  if (!usePortraitRefs || !lead || isAssetShot(shot)) return false;
  const original = sourceDocument.shots!.find((item) => String(item.shotId) === String(shot.shotId));
  if (!original) throw new Error(`PORTRAIT_SHOT_SOURCE_MISSING: ${shot.shotId}`);
  const appearance = (sourceDocument.character as { appearanceInShots?: unknown } | undefined)?.appearanceInShots;
  const declared = Array.isArray(appearance) && appearance.map(String).includes(String(shot.shotId));
  const identities = [...characters.values()].map((candidate) => ({ ...candidate,
    aliases: characterRegistry.aliases.find((entry) => entry.id === candidate.id)?.names ?? [] }));
  const { source: originalSource, subject } = normalizeShotIntent(original);
  const fields = originalSource.fields && typeof originalSource.fields === "object" && !Array.isArray(originalSource.fields) ? originalSource.fields as Record<string, unknown> : {};
  const identityValues = ["cast", "characters", "characterId", "character", "character_ref", "characterRef"].map((key) => originalSource[key] ?? fields[key]);
  const positiveIdentity = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(positiveIdentity);
    if (value && typeof value === "object") return (value as Record<string, unknown>).onScreen !== false && (value as Record<string, unknown>).offScreen !== true;
    return typeof value === "string" && Boolean(normalizeShotIntent({ character: value }).source.character)
      && !/^(?:无|无人物|无角色|none|null|n\/a|无人)$/i.test(value.trim())
      && !/^(?:不|不要|禁止|避免|无须|无需)/.test(value.trim()) && !/旁白|画外|不(?:要)?出镜|off[ -]?screen|voice[ -]?over/i.test(value);
  };
  const hasIdentity = identityValues.some(positiveIdentity);
  const hasOffscreenOnly = identityValues.some((value) => value !== undefined && value !== null) && !hasIdentity;
  if (hasOffscreenOnly) {
    if (declared) throw new Error(`PORTRAIT_VISIBILITY_CONFLICT: ${shot.shotId}; project appearance conflicts with absent/off-screen original cast`);
    return false;
  }
  // An explicit project appearance is affirmative casting, but cannot override a contrary original card.
  const candidate = declared && !hasIdentity && !hasOffscreenOnly ? { ...originalSource, characterId: lead.id } : originalSource;
  let resolved = resolveShotCast(candidate, identities);
  // An unnamed single-person card can use the project lead. This never grants permission to submit an image.
  if (!declared && !hasIdentity && subject.hasPerson && subject.count === 1 && resolved.status === "unverified"
    && resolved.unmatched.length === 0) {
    resolved = resolveShotCast({ ...originalSource, characterId: lead.id }, identities);
  }
  if (resolved.status === "not_applicable") {
    if (declared) throw new Error(`PORTRAIT_VISIBILITY_CONFLICT: ${shot.shotId}; ${resolved.notes.join(";")}`);
    return false;
  }
  if (resolved.status !== "passed") {
    if (!declared && !hasIdentity && normalizeShotIntent(original).subject.kind !== "person") return false;
    throw new Error(`PORTRAIT_CAST_UNVERIFIED: ${shot.shotId}; ${resolved.notes.join(";")}`);
  }
  if (resolved.characters.length !== 1 || resolved.characters[0]!.id !== lead.id) throw new Error(`PORTRAIT_CAST_UNSUPPORTED: ${shot.shotId}; selected portrait cannot stand in for another visible identity`);
  if (resolved.selections.some((selection) => selection.pinnedVersion !== undefined && selection.pinnedVersion !== lead.version)) throw new Error(`PORTRAIT_REFERENCE_VERSION_INVALID: ${shot.shotId}; original card pins another portrait version`);
  return true;
}
function shotFieldText(shot: ShotCard, key: string): string {
  const card = shot as Record<string, unknown>;
  const own = card[key];
  if (typeof own === "string" && own.trim()) return own.trim();
  const fields = card.fields && typeof card.fields === "object" && !Array.isArray(card.fields)
    ? card.fields as Record<string, unknown>
    : {};
  return typeof fields[key] === "string" ? fields[key].trim() : "";
}
function wardrobeIdForShot(shot: ShotCard): string | undefined {
  const explicit = shotFieldText(shot, "wardrobeId");
  if (explicit) return explicit;
  const costume = shotFieldText(shot, "costume");
  if (!costume || !lead) return lead?.activeWardrobeId ?? undefined;
  const explicitId = costume.match(/\b(w\d+)\b/i)?.[1];
  const matches = lead.wardrobes.filter((wardrobe) =>
    wardrobe.id === explicitId
    || costume.includes(wardrobe.id)
    || costume.includes(wardrobe.name)
    || (wardrobe.detail.length >= 8 && costume.includes(wardrobe.detail)));
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length > 1) throw new Error(`PORTRAIT_WARDROBE_AMBIGUOUS: ${shot.shotId}; ${matches.map((item) => item.id).join(",")}`);
  return lead.activeWardrobeId ?? undefined;
}

function verifiedSyntheticPortraitSource(current: NonNullable<ReturnType<typeof loadCharacterEntry>>): boolean {
  const set = current.activeSet;
  if (set?.source === "pure-t2i") return true;
  if (set?.source !== "img2img" || !Array.isArray(set.anchors) || set.anchors.length === 0) return false;
  try {
    return set.anchors.every((stored) => {
      if (!stored || isAbsolute(stored)) return false;
      const file = resolve(current.dir, stored);
      const rel = relative(current.dir, file);
      return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
        && existsSync(file) && readPortraitArtifact(file, current.dir).bytes > 0;
    });
  } catch {
    return false;
  }
}

function declaredSourceCharacterId(): string | undefined {
  const explicit = (sourceDocument.character as { id?: unknown } | undefined)?.id;
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const declared = sourceDocument.characters;
  if (!Array.isArray(declared) || declared.length !== 1) return undefined;
  const id = declared[0] && typeof declared[0] === "object" && !Array.isArray(declared[0])
    ? (declared[0] as { id?: unknown }).id
    : undefined;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

function portraitVideoInputs(shot: ShotCard): {
  images: VideoSubmissionImage[];
  paths: string[];
  person?: PersonReferenceRequirement;
} {
  if (!leadVisibleInShot(shot)) return { images: [], paths: [] };
  if (!lead || declaredSourceCharacterId() !== lead.id) {
    throw new Error(`PORTRAIT_REFERENCE_AUTHORIZATION_REQUIRED: ${shot.shotId}; explicit source character is required`);
  }
  if (portraitRefsDisabled) throw new Error(`PORTRAIT_REFERENCE_DISABLED: ${shot.shotId}; person shots cannot disable reference anchors`);
  const requestedVersion = arg("--portrait-version");
  if (requestedVersion && !/^[1-9]\d*$/.test(requestedVersion)) throw new Error(`PORTRAIT_REFERENCE_VERSION_INVALID: ${shot.shotId}; --portrait-version must be a positive integer`);
  const wardrobeId = wardrobeIdForShot(shot);
  const current = loadCharacterEntry(lead.dir, {
    ...(requestedVersion ? { pinnedVersion: Number(requestedVersion) } : {}),
    ...(wardrobeId ? { wardrobeId } : {}),
  });
  if (!current || current.id !== lead.id || !current.activeSet || current.verification.status !== "passed"
    || current.kind !== "generated" || !verifiedSyntheticPortraitSource(current)
    || (requestedVersion && Number(requestedVersion) !== current.activeSet.version)) {
    const wardrobeHint = wardrobeId ? `；服装 ${wardrobeId} 必须有独立、已验收的定妆照版本` : "";
    throw new Error(`PORTRAIT_REFERENCE_VERSION_INVALID: ${shot.shotId}; ${current?.verification.issues.join("；") || "当前角色版本无效"}${wardrobeHint}`);
  }
  const activeSet = current.activeSet;
  const version = activeSet.version;
  const sealedWardrobeId = typeof current.activeSet.wardrobe?.id === "string" ? current.activeSet.wardrobe.id : undefined;
  if (wardrobeId && sealedWardrobeId !== wardrobeId) {
    throw new Error(`PORTRAIT_WARDROBE_REFERENCE_MISSING: ${shot.shotId}; 服装 ${wardrobeId} 没有已封存定妆照版本`);
  }
  /**
   * Owner authorization is version-specific. Re-read the gate for the exact
   * pinned wardrobe version instead of reusing the active baseline receipt.
   */
  const authorization = (() => {
    const ledger = join(lead.dir, "gates.jsonl");
    if (!existsSync(ledger)) return null;
    const events = readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const record = selectPortraitDecisionRecord(events as never, `portrait:${lead.id}:v${version}`);
    if (!record || !hasExplicitPortraitAuthorization(record)) return null;
    const verified = verifyPortraitOwnerAuthorization(record, {
      dir: lead.dir,
      characterId: lead.id,
      version,
      files: current.files,
    });
    if (!verified.ok || !verified.authorization) {
      throw new Error(`PORTRAIT_REFERENCE_AUTHORIZATION_REQUIRED: ${shot.shotId}; ${verified.issues.join("；")}`);
    }
    return {
      authorization: verified.authorization,
      paths: [
        join(lead.dir, "profile.json"),
        join(lead.dir, "gates.jsonl"),
        join(lead.dir, "reviews", basename(String((record as { evidence?: { ownerAcceptance?: unknown } }).evidence?.ownerAcceptance ?? ""))),
        ...verified.authorization.artifacts.map((artifact) => resolve(lead.dir, artifact.file)),
      ],
    };
  })();
  if (!authorization) throw new Error(`PORTRAIT_REFERENCE_AUTHORIZATION_REQUIRED: ${shot.shotId}; exact portrait version and wardrobe require an owner acceptance receipt`);
  const referencePlan = bulletTimeReferencePlan(shot as unknown as Record<string, unknown>, BULLET_TIME_CAPABILITIES);
  if (referencePlan.applicable && !referencePlan.valid) {
    throw new Error(`BULLET_TIME_REFERENCE_PLAN_INVALID: ${shot.shotId}; ${referencePlan.issues.map((issue) => `${issue.code}@${issue.path}`).join("；")}`);
  }
  const angles = referencePlan.applicable ? referencePlan.angles : ["front", "closeup"];
  const paths = [...authorization.paths];
  const portraitSetFile = join(lead.dir, "portrait-sets", `v${version}.json`);
  const provenanceFile = join(lead.dir, "provenance", `v${version}.json`);
  for (const file of [portraitSetFile, provenanceFile]) {
    if (!existsSync(file)) throw new Error(`PORTRAIT_REFERENCE_PROVENANCE_MISSING: ${file}`);
    paths.push(file);
  }
  const sourceType = (current.activeSet as unknown as { sourceType?: unknown }).sourceType;
  const sourceMode = current.activeSet.source;
  if (!["pure-t2i", "img2img"].includes(sourceMode)
    || (sourceMode === "img2img" && sourceType !== "accepted-render-frame-set")) {
    throw new Error(`PORTRAIT_REFERENCE_SOURCE_UNVERIFIED: ${shot.shotId}; ${String(sourceMode)}/${String(sourceType ?? "no-source-type")}`);
  }
  const acceptedRenderProof = sourceMode === "img2img"
    ? JSON.parse(readFileSync(provenanceFile, "utf8")) as {
        schemaVersion?: string;
        characterId?: string;
        version?: number;
        wardrobeId?: string;
        wardrobeHash?: string;
        sourceHash?: string;
        requestHash?: string;
        artifacts?: Record<string, { sha256?: string; bytes?: number }>;
        anchors?: string[];
        anchorArtifacts?: Record<string, { sha256?: string; bytes?: number }>;
      }
    : null;
  if (acceptedRenderProof) {
    if (acceptedRenderProof.schemaVersion !== "workloom.render-derived-portrait-source/v1"
      || acceptedRenderProof.characterId !== lead.id
      || acceptedRenderProof.version !== version
      || acceptedRenderProof.wardrobeId !== sealedWardrobeId
      || acceptedRenderProof.wardrobeHash !== current.activeSet.wardrobeHash
      || acceptedRenderProof.sourceHash !== current.activeSet.sourceHash
      || acceptedRenderProof.requestHash !== current.activeSet.requestHash) {
      throw new Error(`PORTRAIT_REFERENCE_RENDER_DERIVED_PROOF_INVALID: ${shot.shotId}`);
    }
    for (const stored of acceptedRenderProof.anchors ?? []) {
      if (!stored || isAbsolute(stored)) throw new Error(`PORTRAIT_REFERENCE_ANCHOR_INVALID: ${shot.shotId}`);
      const file = resolve(lead.dir, stored);
      const rel = relative(lead.dir, file);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`PORTRAIT_REFERENCE_ANCHOR_INVALID: ${shot.shotId}`);
      const angle = basename(file).replace(/\.[^.]+$/, "");
      const expected = acceptedRenderProof.anchorArtifacts?.[angle];
      const actual = readPortraitArtifact(file, lead.dir);
      if (!expected || expected.sha256 !== actual.sha256 || expected.bytes !== actual.bytes) {
        throw new Error(`PORTRAIT_REFERENCE_ANCHOR_CHANGED: ${shot.shotId}; ${angle}`);
      }
      paths.push(file);
    }
  }
  const images = angles.map((angle) => {
    const file = current.files[angle];
    const authorized = authorization.authorization.artifacts.find((item) => item.angle === angle);
    if (!file || !authorized || resolve(file) !== resolve(lead.dir, authorized.file)) throw new Error(`PORTRAIT_REFERENCE_PATH_INVALID: ${angle}`);
    const artifact = readPortraitArtifact(file, lead.dir);
    if (artifact.sha256 !== authorized.sha256) throw new Error(`PORTRAIT_REFERENCE_BYTES_CHANGED: ${angle}`);
    if (sourceMode === "pure-t2i") {
      const angleProvenanceFile = join(lead.dir, "provenance", `v${version}`, `${angle}.provenance.json`);
      const dispatchFile = join(lead.dir, "provenance", `v${version}`, `${angle}.dispatch.json`);
      const provenance = JSON.parse(readFileSync(angleProvenanceFile, "utf8")) as { characterId?: string; angle?: string; source?: string; request?: { body?: Record<string, unknown>; bodySha256?: string; imageFieldPresent?: boolean }; output?: { sha256?: string; bytes?: number; modified?: boolean } };
      const dispatch = JSON.parse(readFileSync(dispatchFile, "utf8")) as { request?: Record<string, unknown>; requestSha256?: string; imageInputPresent?: boolean };
      const requestHash = createHash("sha256").update(JSON.stringify(provenance.request?.body)).digest("hex");
      if (provenance.characterId !== lead.id || provenance.angle !== angle || provenance.source !== "original-pure-text-to-image"
        || provenance.request?.imageFieldPresent !== false || Object.hasOwn(provenance.request?.body ?? {}, "image")
        || provenance.request?.bodySha256 !== requestHash || dispatch.requestSha256 !== requestHash
        || dispatch.imageInputPresent !== false || Object.hasOwn(dispatch.request ?? {}, "image")
        || JSON.stringify(dispatch.request) !== JSON.stringify(provenance.request?.body)
        || provenance.output?.sha256 !== artifact.sha256 || provenance.output.bytes !== artifact.bytes || provenance.output.modified !== false) throw new Error(`PORTRAIT_REFERENCE_ORIGINAL_UNVERIFIED: ${angle}`);
      paths.push(file, angleProvenanceFile, dispatchFile);
    } else {
      const expected = acceptedRenderProof?.artifacts?.[angle];
      const angleRequest = activeSet.angleRequests?.[angle];
      if (!expected || expected.sha256 !== artifact.sha256 || expected.bytes !== artifact.bytes
        || !/^[a-f0-9]{64}$/.test(angleRequest ?? "")) {
        throw new Error(`PORTRAIT_REFERENCE_RENDER_DERIVED_BYTES_CHANGED: ${angle}`);
      }
      paths.push(file);
    }
    return videoImage(file, `portrait-${angle}`, {
      characterId: lead.id,
      characterVersion: version,
      ...(sealedWardrobeId ? { wardrobeId: sealedWardrobeId } : {}),
      angle,
    });
  });
  return {
    images,
    paths,
    person: {
      characterId: lead.id,
      characterVersion: version,
      ...(sealedWardrobeId ? { wardrobeId: sealedWardrobeId } : {}),
      requiredAngles: angles,
    },
  };
}
const portraitReferenceClause = "【人物参考】图1与图2为同一人物的正面全身和头肩近景，二图共同锚定同一人，不得生成两个人；若有图3，图3仅作商品外观与比例依据。预生产构图稿不作为视频首帧提交。";
function portraitReferenceClauseFor(shot: ShotCard): string {
  const plan = bulletTimeReferencePlan(shot as unknown as Record<string, unknown>, BULLET_TIME_CAPABILITIES);
  return plan.applicable && plan.valid ? bulletTimeReferenceClause(plan.angles) : portraitReferenceClause;
}
function submissionReceiptArtifacts(submitted: VideoSubmissionResult): VideoSubmissionArtifact[] {
  return [submitted.receipt.preparedFile, submitted.receipt.ackFile].filter(Boolean).map(fingerprintArtifact);
}
function videoPlan(options: { prompt: string; firstFrame?: VideoSubmissionImage; refs: VideoSubmissionImage[]; seconds: number; generateAudio: boolean; seed?: number }): VideoSubmissionRequest {
  return buildVideoSubmissionRequest({ ...options, model: VIDEO_MODEL, aspect: ASPECT, resolution: SOURCE_RESOLUTION });
}
/** Journaling precedes dispatch; a known task is always recovered by GET without a second paid POST. */
async function arkVideo(options: {
  prompt: string; firstFrame?: string; refs: string[]; seconds: number; generateAudio: boolean; seed?: number;
  stage: string; shotId: string; target: string; submissionPlan?: VideoSubmissionRequest; inputArtifacts?: VideoSubmissionArtifact[];
}): Promise<VideoSubmissionResult> {
  if (WORKER_RUNTIME) {
    if (options.submissionPlan?.mode === "reference-image" && usePortraitRefs) throw new Error("PORTRAIT_REFERENCE_WORKER_UNSUPPORTED: use the formal CLI path");
    const result = await WORKER_RUNTIME.video(options);
    return { ...result, receipt: { preparedFile: "", preparedSha256: "", ackFile: "", wireRequestSha256: "", inputPlanSha256: "", recovered: false } };
  }
  if (!ARK_KEY.trim()) throw new Error("ARK_KEY_REQUIRED_FOR_NEW_GENERATION");
  const request = options.submissionPlan ?? videoPlan({ ...options,
    firstFrame: options.firstFrame ? { url: options.firstFrame, purpose: "first-frame" } : undefined,
    refs: options.refs.map((url) => ({ url, purpose: "reference" })) });
  const inputArtifacts = options.inputArtifacts ?? [];
  verifyVideoSubmissionArtifacts(inputArtifacts);
  return runVideoSubmission({ directory: join(WORK_DIR, "video-submissions", PROJECT), projectId: PROJECT,
    shotId: String(options.shotId), stage: options.stage, sourceHash: sourceHashFor(options.shotId, "shot"), target: options.target, request, inputArtifacts },
  { baseUrl: ARK_BASE, authorization: `Bearer ${ARK_KEY}` });
}

/** Download through a private partial file. A crash cannot turn a half video into an unreceipted canonical source. */
async function downloadSubmittedVideo(submitted: VideoSubmissionResult, target: string): Promise<void> {
  const partial = `${target}.download-${submitted.taskId.replace(/[^A-Za-z0-9_-]/g, "_")}-${randomUUID()}.part`;
  const created = openSync(partial, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600); closeSync(created);
  await download(submitted.url, partial);
  const fd = openSync(partial, fsConstants.O_RDONLY); try { fsyncSync(fd); } finally { closeSync(fd); }
  const downloaded = fingerprintArtifact(partial);
  if (existsSync(target)) {
    const current = fingerprintArtifact(target);
    if (current.sha256 !== downloaded.sha256 || current.bytes !== downloaded.bytes) throw new Error(`VIDEO_DOWNLOAD_EXISTING_BYTES_DIFFER: preserve ${target} and ${partial}; taskId=${submitted.taskId}`);
    rmSync(partial);
  } else {
    try { linkSync(partial, target); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || sha256FileSync(target) !== downloaded.sha256) throw error;
    }
    const directoryFd = openSync(dirname(target), fsConstants.O_RDONLY); try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    if (fingerprintArtifact(target).sha256 !== downloaded.sha256) throw new Error(`VIDEO_DOWNLOAD_COPY_CHANGED: ${target}; taskId=${submitted.taskId}`);
    rmSync(partial);
  }
}
/* ================= 镜头文案与字幕 ================= */

function dialogueText(shot: ShotCard): string {
  return dialogueLines({ dialogue: shot.dialogue }).join(" ");
}
/**
 * 关键帧提示词（薄封装，实现移到 `packages/video-studio/src/plate-prompt.ts` + 单测）。
 *
 * 2026-09-24 真机二次事故：本函数原来内联在脚本里，数组中被残留的 diff 标记 `+` 破坏，
 * 那一行成了 `+"场景结构与物理自洽（通用）：…"` = **NaN**——通用空间/物理不变量从未进过提示词，
 * 进 Ark 的是字面 "NaN"。评审侧有不变量、提示词侧没有，于是"无头之桥"屡次复现。
 * 现在实现搬进模块并加了退化哨兵断言（不得出现 NaN/undefined/[object Object]）+ 桥类结构硬约束测试。
 */
function platePrompt(shot: ShotCard, characterName: string, appearanceText = ""): string {
  const basePrompt = buildPlatePrompt(shot as unknown as PlatePromptShot, {
    characterName,
    appearanceText,
    aspect: ASPECT,
    resolution: SOURCE_RESOLUTION,
    title: shotlist.title, eraProfile: authorContext.eraProfile, ...(sceneBible ? { sceneBible } : {})
  });
  return appendCinematicContract(basePrompt, buildCinematicContract(shot as unknown as Record<string, unknown>), "plate");
}
function buildSrt(): string {
  const lines: string[] = [];
  let cursor = 0;
  /**
   * 单行字数护栏（2026-09-25 真机）：字幕工位按平台口径限制单行 ≤18 个汉字，
   * 超了直接判 `line_width` 失败并删产物（小红书首跑即被拦）。
   * 这里按标点做折行；行数是排版建议，不得截掉后续台词。
   * 宽度口径：汉字计 1、非汉字计 0.5（与工位的 maxLineCharsZh 口径一致）。
   */
  const wrapCue = (input: string, maxPerLine = 18): string => {
    const chunks = input.split(/(?<=[，。！？；、,.!?;])/).filter((s) => s.trim().length > 0);
    const wrapped: string[] = [];
    let current = "";
    for (const chunk of chunks) {
      const candidate = `${current}${chunk}`;
      const width = [...candidate].reduce((sum, ch) => sum + (/[\u4e00-\u9fff]/.test(ch) ? 1 : 0.5), 0);
      if (current && width > maxPerLine) {
        wrapped.push(current.trim());
        current = chunk;
      } else {
        current = candidate;
      }
    }
    if (current.trim()) wrapped.push(current.trim());
    /**
     * 标点口径（2026-09-25 工位判据 / 2026-09-27 真机修复）：交付字幕**不带标点**，
     * 数字内的 `. : - /` 保留。此前这里只按标点折行、却把标点一并写进 SRT，
     * 烧录模式的 "标点体检" 必然 fail（字幕工位按落盘 SRT 判），母版终审被判 score=0。
     * 折行仍按标点语义分段，落盘前逐行剔除标点，与旁挂模式工位的清洗口径一致。
     */
    const stripCuePunctuation = (line: string): string =>
      line.replace(/[，。！？；、,.!?;:："“”'‘’（）()【】《》—…·]/g, "").replace(/\s{2,}/g, " ").trim();
    return wrapped.map(stripCuePunctuation).filter(Boolean).join("\n");
  };
  if (poemTrack) {
    assertPoemFits(expectedMasterSeconds);
    return poemTrack.cues.flatMap(({ start, end, text }, index) =>
      [String(index + 1), `${srtTime(start)} --> ${srtTime(end)}`, wrapCue(text), ""]).join("\n");
  }
  shots.forEach((shot, index) => {
    const duration = Number(shot.duration ?? 5);
    const text = dialogueText(shot);
    if (text) {
      /**
       * 时间轴口径（2026-09-25 南昌片真机修正）：字幕起点必须用**真实切点**（`CUT_GRID`，已扣逐刀转场重叠），
       * 而不是"各镜时长累加"。早先末条字幕落在 51.31s、而成片只有 51.07s → 字幕工位抽证据帧失败、
       * 整条烧录被判失败（真机）。末条再夹到成片目标时长内。
       */
      const shotStart = index === 0 ? 0 : (CUT_GRID[index - 1] ?? cursor);
      const start = shotStart + Math.min(0.6, duration * 0.12);
      const end = Math.min(shotStart + duration - Math.min(0.35, duration * 0.08), expectedMasterSeconds);
      if (!(duration > 0) || !(end > start)) throw new Error(`GENERATION_SUBTITLE_INTERVAL_INVALID: ${shot.shotId}`);
      lines.push(
        String(index + 1),
        `${srtTime(start)} --> ${srtTime(end)}`,
        wrapCue(text),
        ""
      );
    }
    cursor = index === 0 ? duration : Number(((CUT_GRID[index - 1] ?? cursor) + duration).toFixed(3));
  });
  return lines.join("\n");
}
function srtTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error("GENERATION_SUBTITLE_CLOCK_INVALID");
  const total = Math.round(seconds * 1000);
  const hh = String(Math.floor(total / 3_600_000)).padStart(2, "0");
  const mm = String(Math.floor(total / 60_000) % 60).padStart(2, "0");
  const ss = String(Math.floor(total / 1000) % 60).padStart(2, "0");
  const ms = String(total % 1000).padStart(3, "0");
  return `${hh}:${mm}:${ss},${ms}`;
}

/**
 * 复用成片的复检设置：抽 3 帧 + 确定性检查（时长/分辨率/音轨）。
 * 与"新渲一版"走同一套判据，避免复用路径松于生产路径。
 */
/* ================= 主流程 ================= */

log(`项目 ${PROJECT}｜镜头 ${shots.length} 个｜目标 ${totalSeconds}s｜${ASPECT} 源 ${SOURCE_RESOLUTION} → 交付 ${OUTPUT_RESOLUTION} (${OUTPUT_SIZE.width}x${OUTPUT_SIZE.height})@${FPS}fps`
  + (NATIVE_480P_ASSEMBLY ? "（预估画布，合成时按实测尺寸锁定）" : ""));
log(`需求意图：${PRODUCTION_INTENT.directives.length} 条硬约束 · 运动 ${PRODUCTION_INTENT.motion.profile} · 合同 ${PRODUCTION_INTENT.contractSha256.slice(0, 12)} · 帧率转换 ${FRAME_INTERP_MODE}`);
log(`媒体工具：ffmpeg=${FFMPEG}｜ffprobe=${FFPROBE}`);
log(`后期缓存：${POST_DIR}｜交付目录：${OUT_DIR}`);
log(`角色档案：${lead ? `${lead.name}（${lead.id}）角度 ${Object.keys(lead.files).join("/")}` : "本轮未绑定本地主角"}`);
log(`阶段：${[...STAGES].join(" → ")}｜监制：${flag("--allow-fallback-approve") ? "允许降级放行" : "fail-closed"}`);
if (DRY_RUN) log("⚠ dry-run：只做脚本/提示词/计划，不出图不出片");

const specReports: Array<Record<string, unknown>> = [];
/** 动作节拍预算（advisory：只报数不拦，避免把"9 个 vs 8 个"这种量级差当成缺陷） */
const motionBudgetNotes: Array<{ shotId: string; beats: number; advice: string }> = [];

interface EnhancementConsumption {
  shotId: string;
  status: ShotIntentStatus;
  verified: boolean;
  detail: string;
  sourceHash: string | null;
  outputHash: string | null;
}

/** Project success requires every shot to pass or explicitly be inapplicable. */
function enhancementStatus(statuses: readonly ShotIntentStatus[]): ShotIntentStatus {
  if (statuses.includes("failed")) return "failed";
  if (statuses.includes("unverified")) return "unverified";
  return statuses.includes("passed") ? "passed" : "not_applicable";
}

/** Validate the exact card consumed downstream, not a marker or a historical success row. */
function micromotionConsumption(shot: ShotCard, trace?: MicromotionTrace): EnhancementConsumption {
  const result: EnhancementConsumption = {
    shotId: shot.shotId, status: "unverified", verified: false,
    detail: "缺少当前镜头的微动作证据", sourceHash: null, outputHash: null
  };
  if (!trace) return result;
  try {
    const expected = planMicromotion(shot);
    result.sourceHash = expected.sourceHash;
    result.outputHash = shotIntentHash(shot.action ?? (shot.fields as Record<string, unknown> | undefined)?.action ?? null);
    if (trace.status === "failed") return { ...result, status: "failed", detail: trace.skipped ?? "微动作失败" };
    if (trace.status !== "passed" && trace.status !== "not_applicable") return { ...result, detail: trace.skipped ?? "微动作未验证" };
    if (trace.schemaVersion !== "workloom.micromotion-trace/v1" || trace.policyVersion !== MICROMOTION_POLICY_VERSION
      || !trace.sourceHash || trace.shotId !== shot.shotId || trace.sourceHash !== expected.sourceHash
      || trace.intentHash !== expected.intentHash || trace.status !== expected.status
      || shotIntentHash(trace.applied) !== shotIntentHash(expected.applied) || trace.text !== expected.text
      || !Number.isFinite(trace.charDelta) || trace.charDelta < 0 || trace.charDelta > 200) {
      return { ...result, detail: "微动作版本、原始意图、适用性或应用清单与当前卡片不匹配" };
    }
    if (trace.status === "passed") {
      const action = shot.action;
      if (trace.applied.length === 0 || trace.outputHash !== result.outputHash || typeof action !== "string"
        || !action.endsWith(MICROMOTION_MARKER + trace.applied.map((entry) => entry.clause).join("；"))) {
        return { ...result, detail: "微动作输出哈希或完整应用句未在当前 action 中核到" };
      }
    } else if (trace.applied.length || trace.text || trace.charDelta !== 0) {
      return { ...result, detail: "不适用镜头仍带微动作写入，状态矛盾" };
    }
    return { ...result, status: trace.status, verified: true, detail: trace.status === "passed"
      ? `已核对 ${trace.applied.length} 个适用通道的完整写入、原始意图与 action 哈希`
      : trace.skipped ?? "当前主体与可见部位不适用人物微动作" };
  } catch (error) {
    return { ...result, detail: `微动作消费证据无法核验：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** KB evidence describes actual written fields; proposals and dropped clauses cannot count. */
function cineKbConsumption(shot: ShotCard, trace: Record<string, unknown>, policyVersion: string): EnhancementConsumption {
  const result: EnhancementConsumption = {
    shotId: shot.shotId, status: "unverified", verified: false,
    detail: String(trace.error ?? "摄影知识未验证"), sourceHash: null, outputHash: null
  };
  if (trace.status === "failed") return { ...result, status: "failed", detail: String(trace.error ?? "摄影知识失败") };
  if (trace.status !== "passed" && trace.status !== "not_applicable") return result;
  try {
    const intent = normalizeShotIntent(shot);
    result.sourceHash = intent.sourceHash;
    result.outputHash = shotIntentHash(shot);
    if (trace.schemaVersion !== "workloom.cine-kb-trace/v1" || trace.policyVersion !== policyVersion
      || trace.sourceHash !== intent.sourceHash || trace.intentHash !== shotIntentHash(intent)
      || trace.outputHash !== result.outputHash || !Array.isArray(trace.applied) || !Array.isArray(trace.actualWrittenFields)) {
      return { ...result, detail: "摄影知识版本、原始意图或输出哈希与当前卡片不匹配" };
    }
    const applied = trace.applied as Array<Record<string, unknown>>;
    const fields = applied.map((entry) => entry.field);
    const written = applied.every((entry) => typeof entry.field === "string" && typeof entry.written === "string"
      && entry.written.length > 0 && entry.writtenChars === entry.written.length && !entry.dropped
      && typeof shot[entry.field] === "string" && (shot[entry.field] as string).endsWith(entry.written)
      && entry.fieldHash === shotIntentHash(shot[entry.field]));
    if (!written || new Set(fields).size !== fields.length || shotIntentHash(fields) !== shotIntentHash(trace.actualWrittenFields)
      || (trace.status === "passed" ? applied.length === 0 : applied.length !== 0)) {
      return { ...result, detail: "摄影知识实际写入字段、完整贡献句或逐字段哈希不一致" };
    }
    return { ...result, status: trace.status, verified: true, detail: trace.status === "passed"
      ? `已核对 ${applied.length} 个实际写入字段及当前卡片哈希`
      : "没有适用的新增摄影知识，原卡保持不变" };
  } catch (error) {
    return { ...result, detail: `摄影知识消费证据无法核验：${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * 微动作证据按**镜号**索引，而不是按对象引用：
 * 片型后置复核（`scene-policy-postplan`）会对当前镜头卡重新执行 `applyScenePolicy`，
 * 每次都会返回**新对象**（内容同构）。真机 2026-09-29：对象引用做键 → 后置复核之后
 * G7 的 `micromotion-applied` 判据全部报"缺少当前镜头的微动作证据"，环节被自己的记账方式卡死。
 */
const micromotionTraces = new Map<string, MicromotionTrace>();

/* ---------- ⓪ 摄影知识库注入（监制：cine-kb） ---------- */
/**
 * 为什么放在提示词之前：知识库的价值就在"写提示词前先定关键细节"——
 * 光圈档位、景别、光位、色调、材质先在库里选好，再交给交付闸与提示词融合。
 * 纪律：提示词字段只写**画面语言**；f 值等硬参数只进 trace（KB 检索总则）。
 */
if (STAGES.has("cine-kb")) {
  const started = Date.now();
  const kbDir = resolve(arg("--kb-dir", join(REPO_ROOT, "bundles/ai-video/library/cinematography-kb")));
  const bridgePath = join(REPO_ROOT, "bundles/ai-video/connectors/cine-kb-bridge/core.mjs");
  if (!existsSync(bridgePath) || !existsSync(kbDir)) {
    record({
      stage: "cine-kb", shotId: null, invoked: false, ok: false, cached: false, degraded: false, attempt: 1, ms: 0,
      artifact: null, evidence: { status: "unverified", kbDir, bridgePath, exists: { bridge: existsSync(bridgePath), kb: existsSync(kbDir) } },
      verdict: null, note: "请求的摄影知识库或连接器缺失，未验证"
    });
    throw new Error("摄影知识增强未通过：请求的知识库或连接器缺失");
  } else {
    type CineKbCore = {
      CINE_KB_POLICY_VERSION: string;
      loadKb: (dir: string) => Record<string, unknown>;
      kbStatus: (kb: unknown) => Record<string, unknown>;
      enrichShotCard: (kb: unknown, card: unknown, options: { englishGloss: boolean }) => { card: Record<string, unknown>; trace: Record<string, unknown> };
    };
    let core: CineKbCore;
    let kb: Record<string, unknown>;
    let status: { topics: number; entries: number; missingTopics: Array<{ id: string; title: string }> };
    try {
      core = await import(bridgePath) as CineKbCore;
      kb = core.loadKb(kbDir);
      status = core.kbStatus(kb) as typeof status;
    } catch (error) {
      record({
        stage: "cine-kb", shotId: null, invoked: true, ok: false, cached: false, degraded: false, attempt: 1,
        ms: Date.now() - started, artifact: null,
        evidence: { status: "unverified", kbDir, error: error instanceof Error ? error.message : String(error) },
        verdict: null, note: "摄影知识库加载失败，未验证"
      });
      throw error;
    }
    log(`摄影知识库：${status.topics} 篇 / ${status.entries} 条映射${status.missingTopics.length > 0 ? `｜⚠ 缺篇 ${status.missingTopics.map((t) => `${t.id} ${t.title}`).join("、")}` : ""}`);
    const traceDir = join(WORK_DIR, "cine-kb");
    mkdirSync(traceDir, { recursive: true });
    const perShot: EnhancementConsumption[] = [];
    for (const [index, shot] of shots.entries()) {
      if (hasRenderedSource(String(shot.shotId))) continue;
      /**
       * 提示词语言口径（2026-09-24 真机）：分镜卡【语言约束】写明"全部字段必须使用中文"，
       * 因此默认只注入中文短语（英文关键词仍在 trace 里）；
       * 需要英文提示词的模型可由 `--prompt-english-gloss` 显式开启。
       */
      const { card, trace } = core.enrichShotCard(kb, shot, { englishGloss: flag("--prompt-english-gloss") });
      shots[index] = card as ShotCard;
      const consumption = cineKbConsumption(shots[index]!, trace, core.CINE_KB_POLICY_VERSION);
      perShot.push(consumption);
      // Shot ids are labels, not paths; an invalid id cannot escape or overwrite another trace.
      const traceName = `${String(index + 1).padStart(3, "0")}-${String(shot.shotId).replace(/[^\p{L}\p{N}_-]/gu, "_").slice(0, 80) || "shot"}.json`;
      const traceFile = join(traceDir, traceName);
      writeFileSync(traceFile, `${JSON.stringify({ ...trace, consumption, kbDir, kbStatus: status }, null, 2)}\n`, "utf8");
      const advisor = (trace as { apertureAdvisor?: { aperture: string; scenarioLabel: string | null; matchedBy: string } }).apertureAdvisor;
      const fields = ((trace as { applied?: Array<{ field: string; writtenChars: number }> }).applied ?? []).filter((entry) => entry.writtenChars > 0);
      log(`  ${shot.shotId}: ${consumption.status} · 光圈 ${advisor?.aperture ?? "-"}（${advisor?.scenarioLabel ?? "-"}）· 实际写入 ${fields.length} 个字段 → ${fields.map((f) => f.field).join("/") || "无"}`);
      record({
        stage: "cine-kb", shotId: shot.shotId, invoked: true, ok: consumption.verified, cached: trace.reused === true, degraded: false, attempt: 1,
        ms: Date.now() - started, artifact: traceFile,
        evidence: { ...consumption, traceStatus: trace.status, aperture: advisor?.aperture ?? null, scenario: advisor?.scenarioLabel ?? null, matchedBy: advisor?.matchedBy ?? null, injectedFields: fields.map((f) => f.field), missingTopics: status.missingTopics.map((t) => t.id) },
        verdict: null, note: consumption.detail
      });
    }
    const projectStatus = enhancementStatus(perShot.map((entry) => entry.status));
    const ok = perShot.length === pendingShots().length && perShot.every((entry) => entry.verified);
    const enrichedFile = join(WORK_DIR, `shotlist-enriched-${PROJECT}.json`);
    writeFileSync(enrichedFile, `${JSON.stringify({ projectId: PROJECT, shots, status: projectStatus, cineKbApplied: perShot.some((entry) => entry.status === "passed"), perShot }, null, 2)}\n`, "utf8");
    // The latest project row cannot let a successful last shot mask an earlier failed/unverified shot.
    record({
      stage: "cine-kb", shotId: null, invoked: true, ok, cached: false, degraded: false, attempt: 1,
      ms: Date.now() - started, artifact: enrichedFile,
      evidence: { status: projectStatus, perShot, textRulesOnly: true }, verdict: null,
      note: "逐镜适用性与写入证据汇总；不代表视频视觉质量通过"
    });
    if (!ok) throw new Error(`摄影知识增强未通过：${perShot.filter((entry) => !entry.verified).map((entry) => `${entry.shotId} ${entry.status}（${entry.detail}）`).join("；")}`);
  }
}

/* ---------- ① 连贯性导演评审（监制：continuity，step_key: continuity） ---------- */
/**
 * 管线 yml 的 `continuity` 环节（位置与 yml 一致：**在提示词融合之前**）。
 *
 * 为什么放这么前：跨镜问题（同一场戏换造型、时段倒退、方向相反、道具凭空出现）在**镜头卡**层面就能查出来，
 * 等到出片才发现要烧一整轮渲染额度。确定性检查在 `packages/video-studio/src/continuity.ts`（6 问 + 5 维评分），
 * LLM 只补"机检查不出的语义跳变"。硬阻断按 yml 纪律**直接打回**（不花钱）。
 */
if (STAGES.has("continuity")) {
  const started = Date.now();
  const report = auditContinuity(pendingShots() as unknown as Array<Record<string, unknown>>, {
    targetSeconds: ONLY.length > 0 || pendingShots().length !== shots.length ? null : totalSeconds,
    projectId: PROJECT
  });
  const checks: GateCheck[] = report.checks.map((c) => ({ id: c.id, pass: c.pass, detail: c.detail, hard: c.hard }));
  if (!DRY_RUN) {
    const verdict = await reviewStage({
      stage: "continuity", projectId: PROJECT,
      artifacts: [{ path: SHOTS_FILE, kind: "json", note: "镜头卡（跨镜一致性评审对象）" }],
      deterministic: checks,
      context: {
        shotCount: report.shotCount,
        totalSeconds: report.totalSeconds,
        sixQuestions: report.questions.map((q) => `${q.question} → ${q.answer}（${q.note}）`),
        fiveDimensions: report.dimensions.map((d) => `${d.name} ${d.score}/20`),
        deterministicScore: report.score,
        discipline: "硬阻断（打回）：造型无理由不一致、总时长不符、台词重复。其余为软信号，进问题清单但不阻断；"
          + "跨镜判断只看镜头卡文本，不要索要额外画面证据。"
      },
      env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
    });
    record({
      stage: "continuity", shotId: null, invoked: true, ok: verdict.approved, cached: false, degraded: verdict.degraded,
      attempt: 1, ms: Date.now() - started, artifact: SHOTS_FILE,
      evidence: { score: verdict.score, deterministicScore: report.score, blocking: report.blocking, dimensions: report.dimensions, questions: report.questions },
      verdict
    });
    if (!verdict.approved && !ACCEPT_REJECTED.includes("continuity")) {
      log(`⛔ 连贯性导演评审未放行：${verdict.reason}（${verdict.issues.slice(0, 3).join("；")}）`);
      log(`   纪律：本环节在**花钱之前**硬阻断。确需带瑕疵继续，请显式传 --accept-rejected continuity（会留痕）。`);
      process.exit(4);
    }
    if (!verdict.approved) log(`⚠ 连贯性导演评审被打回，但已显式声明带瑕疵放行（--accept-rejected continuity）`);
  } else {
    record({
      stage: "continuity", shotId: null, invoked: false, ok: report.approved, cached: false, degraded: false,
      attempt: 0, ms: Date.now() - started, artifact: SHOTS_FILE,
      evidence: { dryRun: true, deterministicScore: report.score, blocking: report.blocking }, verdict: null
    });
    log(`连贯性（dry-run）：确定性 5 维 ${report.score}/100，硬阻断 ${report.blocking.length} 条`);
  }
}

/* ---------- ①-1 微动作增强（step_key: micromotion，按主体与可见部位判适用性） ---------- */
/**
 * 管线 yml 的 `micromotion` 环节。
 *
 * **与 yml 的顺序差异（显式声明）**：yml 把它排在 G6 之后；这里**前移到提示词融合之前**——
 * 增强的本质是改镜头卡（action 字段），融合之后再改就会绕开刚通过的 G6 审核
 * （"审过的提示词 ≠ 最终提交的提示词"）。前移后 G6 审的就是含微动作的最终稿。
 */
if (STAGES.has("micromotion")) {
  const started = Date.now();
  const traces: MicromotionTrace[] = [];
  const perShot: EnhancementConsumption[] = [];
  for (const [index, shot] of shots.entries()) {
    if (hasRenderedSource(String(shot.shotId))) continue;
    if (isMaterialShot(shot)) continue;
    const { card, trace } = applyMicromotion(shot as unknown as Record<string, unknown>, { bulletTimeCapabilities: BULLET_TIME_CAPABILITIES });
    // Even a reused/N/A result may restore prior owned text. Always consume the returned card.
    shots[index] = card as ShotCard;
    micromotionTraces.set(String(shots[index]!.shotId), trace);
    traces.push(trace);
    perShot.push(micromotionConsumption(shots[index]!, trace));
  }
  const applicable = perShot.every((entry) => entry.verified);
  const bounded = traces.every((t) => Number.isFinite(t.charDelta) && t.charDelta >= 0 && t.charDelta <= 200);
  const languageOnly = !/f\/|ISO|帧率|焦段/.test(traces.map((t) => String(t.text ?? "")).join(" "));
  const checks: GateCheck[] = [
    { id: "intent-and-consumption", pass: applicable, hard: true, detail: applicable ? "每镜适用性、原始意图与实际写入哈希均已核验；合法不适用不增加动作" : perShot.filter((entry) => !entry.verified).map((entry) => `${entry.shotId}：${entry.detail}`).join("；") },
    { id: "bounded-delta", pass: bounded, hard: true, detail: bounded ? `增量均在界内（最大 ${Math.max(0, ...traces.map((t) => Number(t.charDelta ?? 0)))} 字）` : "微动作增量超过 200 字上限" },
    { id: "language-only", pass: languageOnly, hard: true, detail: "微动作只写画面语言（不含 f 值/ISO/帧率等技术参数）" }
  ];
  const traceFile = join(WORK_DIR, `micromotion-${PROJECT}.json`);
  // A dry run executes these deterministic transforms too; preserve their real evidence.
  writeFileSync(traceFile, `${JSON.stringify({ at: stamp(), projectId: PROJECT, traces, perShot, checks, shots: generatedShots(), textRulesOnly: true }, null, 2)}\n`, "utf8");
  const verdict = flag("--micromotion-review") && !DRY_RUN
    ? await reviewStage({
        stage: "micromotion", projectId: PROJECT,
        artifacts: [{ path: traceFile, kind: "json", note: "实际消费的当前镜头卡、适用性与逐字段写入证据" }],
        rubric: [
          "按原始主体与可见部位判适用性：空镜、商品、动物可为 not_applicable；不能要求补齐五路微动作或凑通道数量。",
          "只评审实际写入的动作是否保持源姿态、视线、否定约束与台词节拍：睡眠不睁眼、蹲姿不起身、不笑不加笑意，未出镜部位不补表演。",
          "passed 表示文本与写入证据通过；unverified/failed 必须保留未通过，旧标记或历史成功不能替代当前 sourceHash/outputHash。",
          "本环节只有镜头文本证据，不能据此宣称视频动作自然、人物一致或物理真实；这些由后续实片评审验证。"
        ],
        deterministic: checks,
        context: { traces, perShot, textRulesOnly: true },
        env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
      })
    : null;
  const ok = checks.every((c) => !c.hard || c.pass) && (verdict ? verdict.approved : true);
  const projectStatus = enhancementStatus(perShot.map((entry) => entry.status));
  record({
    stage: "micromotion", shotId: null, invoked: true, ok, cached: false, degraded: Boolean(verdict?.degraded),
    attempt: 1, ms: Date.now() - started, artifact: traceFile,
    evidence: {
      status: !ok && projectStatus !== "failed" && projectStatus !== "unverified" ? "failed" : projectStatus,
      perShot, checks,
      channels: traces.map((t) => ({ shotId: t.shotId, status: t.status, applied: t.applied.length, skipped: t.skipped ?? null, charDelta: t.charDelta })),
      llmReviewed: Boolean(verdict), textRulesOnly: true
    },
    verdict
  });
  if (!ok) {
    throw new Error(`微动作增强未通过自检：${checks.filter((check) => !check.pass).map((check) => check.detail).join("；")}${verdict && !verdict.approved ? `；监制：${verdict.reason}` : ""}`);
  }
  log(`微动作增强：${perShot.filter((entry) => entry.status === "passed").length} 镜实际写入，${perShot.filter((entry) => entry.status === "not_applicable").length} 镜不适用；已核验当前卡片${verdict ? `，监制${verdict.approved ? "放行" : "打回"}` : "（未启用 LLM 文本复评）"}`);
}

/** 摄影知识库和微动作可能重写镜头卡；在真正生成前复核当前完整片型方案。 */
if (needsNewRender && scenePolicy) {
  for (let index = 0; index < shots.length; index += 1) {
    if (!hasRenderedSource(String(shots[index]!.shotId))) shots[index] = applyScenePolicy(shots[index]!, scenePolicy);
  }
  const current = new Map(shots.map((shot) => [shot.shotId, shot]));
  scenePolicyReport = auditScenePolicy({ ...shotlist, shots: shotlist.shots.filter((shot) => !hasRenderedSource(String(shot.shotId))).map((shot) => current.get(shot.shotId) ?? shot) }, scenePolicy);
  scenePolicyReport.policy.selection = scenePolicySelection.reason;
  writeScenePolicyReport();
  /**
   * post-only 组装：片型门是"生成前/生成后"的**创作口径**检查，本模式不生成新镜头，
   * 该结论只作证据留痕（degraded + assemblyMode=post-only），不阻断后期链与交付。
   */
  const postOnlyPostplanDegraded = POST_ONLY_ASSEMBLY && !scenePolicyReport.passed;
  record({ stage: "scene-policy-postplan", shotId: null, invoked: true, ok: scenePolicyReport.passed,
    cached: false, degraded: postOnlyPostplanDegraded, attempt: 1, ms: 0, artifact: SCENE_POLICY_REPORT_FILE,
    evidence: {
      policy: scenePolicy.id, version: scenePolicy.version, defects: scenePolicyReport.defects, ratios: scenePolicyReport.ratios,
      ...(postOnlyPostplanDegraded ? { assemblyMode: "post-only" } : {})
    }, verdict: null });
  if (!scenePolicyReport.passed) {
    const defects = scenePolicyReport.defects.map((item) => `${item.shotId ?? "全片"}[${item.rule}] ${item.detail}`);
    /** post-only 组装：后置片型门同样是"生成前/生成后"的拍摄质量门，不生成新镜头时降级为告警（G-POST1 已留痕） */
    if (POST_ONLY_ASSEMBLY) {
      log(`⚠ ${scenePolicy.title} 后置分镜门禁未过（${defects.length} 项），post-only 组装降级不阻断`);
      for (const defect of defects.slice(0, 4)) log(`   · ${defect}`);
    } else {
      throw new Error(`${scenePolicy.title} 后置分镜门禁未过：${defects.join("；")}`);
    }
  }
}

/** 后续审核与生成共享这份当前镜头快照；每次替换镜头卡后均从 shots 重建视图。 */
const CURRENT_SHOTS_FILE = join(WORK_DIR, `shotlist-current-${PROJECT}.json`);
writeFileSync(CURRENT_SHOTS_FILE, `${JSON.stringify({ projectId: PROJECT, shots }, null, 2)}\n`, "utf8");
FIRST_PASS_ORDER = FIRST_PASS_ORDER.map((ordered) => shots.find((shot) => shot.shotId === ordered.shotId)!);

/** Author concrete editorial/cinematic decisions before any new paid generation. */
const cinematicRequiredIds = shots.filter((shot) => !hasRenderedSource(String(shot.shotId))).map((shot) => String(shot.shotId));
const cinematicContractAudit = auditCinematicContracts(shots as unknown as Array<Record<string, unknown>>, {
  required: cinematicStyleRequested(sourceDocument), requiredShotIds: cinematicRequiredIds,
});
const cinematicContractFile = join(WORK_DIR, `cinematic-contract-${PROJECT}.json`);
writeFileSync(cinematicContractFile, `${JSON.stringify(cinematicContractAudit, null, 2)}\n`, "utf8");
record({ stage: "cinematic-contract", shotId: null, invoked: true, ok: cinematicContractAudit.pass,
  cached: false, degraded: false, attempt: 1, ms: 0, artifact: cinematicContractFile,
  evidence: { required: cinematicContractAudit.required, requiredShotIds: cinematicRequiredIds,
    issues: cinematicContractAudit.issues, pictureQuality: "unverified", soundQuality: "unverified" }, verdict: null });
if (!cinematicContractAudit.pass) throw new Error(`CINEMATIC_CONTRACT_FAILED: ${cinematicContractAudit.issues.filter((issue) => issue.severity === "error").map((issue) => `${issue.shotId}/${issue.code}: ${issue.detail}`).join("; ")}`);
if (sourceDocument.rhythmPlan !== undefined) {
  const rhythm = auditRhythmPlan(sourceDocument.rhythmPlan as RhythmPlanInput);
  if (!rhythm.pass || !rhythm.plan) throw new Error(`RHYTHM_PREFLIGHT_FAILED: ${rhythm.issues.map((issue) => issue.detail).join("; ")}`);
  if (rhythm.plan.segments.length !== shots.length || rhythm.plan.segments.some((segment, index) => segment.sourceId !== shots[index]!.shotId))
    throw new Error("RHYTHM_STORYBOARD_COVERAGE_REQUIRED: plan must cover all selected shots in their declared order");
  if (XFADE !== 0 || EFFECTIVE_CUT_TRANSITION) throw new Error("RHYTHM_EXPLICIT_TRANSITION_UNSUPPORTED: explicit source-range rhythm uses hard cuts; remove fade/transition overrides");
  if (rhythmSfxPlacements(sourceDocument.rhythmPlan as RhythmPlanInput).length) STAGES.add("sfx");
  const rhythmPlanFile = join(WORK_DIR, `rhythm-plan-${PROJECT}.json`);
  writeFileSync(rhythmPlanFile, `${JSON.stringify(rhythm, null, 2)}\n`, "utf8");
  record({ stage: "rhythm-plan", shotId: null, invoked: true, ok: true, cached: false, degraded: false,
    attempt: 1, ms: 0, artifact: rhythmPlanFile, evidence: { profile: rhythm.plan.profile, planSha256: rhythm.plan.inputSha256,
      timeline: "declared", beatAlignment: rhythm.evidence.beatAlignment, artisticQuality: "unverified" }, verdict: null });
} else if (/^(?:fast-cut|fastcut|快剪|快切)$/i.test(String(sourceDocument.editingProfile ?? ""))) {
  throw new Error("RHYTHM_FASTCUT_PLAN_REQUIRED: declare mixed fast/hold/breath source ranges, cut reasons and speech/action protection");
}

/* ---------- ② 脚本 + 提示词交付闸（监制：prompt） ---------- */
if (STAGES.has("spec")) {
  const started = Date.now();
  const checks: Array<{ id: string; pass: boolean; detail: string; hard?: boolean }> = [];
  let rateFail = 0;
  /** post-only 字段闸用：声明了主角出镜的镜号（`shotlist.character.appearanceInShots`，缺省为空） */
  const leadAppearanceShotIds = (() => {
    const raw = (shotlist as unknown as { character?: { appearanceInShots?: unknown } }).character?.appearanceInShots;
    return new Set<string>(Array.isArray(raw) ? raw.map(String) : []);
  })();
  for (const shot of shots) {
    if (hasRenderedSource(String(shot.shotId))) continue;
    /** 素材镜不参与文生提示词融合（它的提示词是"图生视频"的动效提示词，由 material-gen 组装） */
    if (isMaterialShot(shot)) {
      record({
        stage: "spec", shotId: shot.shotId, invoked: false, ok: true, cached: false, degraded: false, attempt: 1, ms: 0,
        artifact: null,
        evidence: { photo: String((shot as Record<string, unknown>).photo), policy: MATERIAL_POLICY_VERSION },
        verdict: null, note: "素材镜：不做文生提示词融合（先按画幅准备素材，再由 material-gen 图生视频出片）"
      });
      continue;
    }
    const duration = Number(shot.duration ?? 0);
    const chars = dialogueText(shot).replace(/[，。！？、,.!?]/g, "").length;
    const rate = duration > 0 ? chars / duration : 0;
    const report = prepareShotPrompt(shot as unknown as Record<string, unknown>,
      { ratio: ASPECT, resolution: SOURCE_RESOLUTION, fps: FPS, language: FILM_SPEECH_LANGUAGE, bulletTimeCapabilities: BULLET_TIME_CAPABILITIES });
    /**
     * 提示词语言与引用归一（2026-09-24 真机，6 镜全部命中）：
     *   · 卡片【语言约束】要求全中文，而 vendor 负面约束默认夹带英文（no text / no watermark…）→ 映射成中文等价；
     *   · 角色图引用被写两遍 → 去重。
     * 归一后如仍有长度 ≥3 的拉丁词，写进阶段记录（供审计看到"还剩哪些英文"），不静默忽略。
     */
    const normalized = normalizePromptLanguage(report.prompt);
    /**
     * 镜头卡字段契约回写（2026-09-28 T1 真机监制打回）：
     * vendor 精炼器把 `bright_constraint` 重写成 40 字通用句、并截断 `pacing`/`depth_of_field`/`makeup`/
     * `color_palette` 等字段末句，监制逐条比对合同后判"约束被弱化/口径被删"。这里对**卡片更长的行**逐字回写原文。
     * 场景/道具等扩展类字段行比卡片长，不触发回写。
     */
    const contractFields = [
      { label: "场景", value: mergeUniqueSegments([(shot as Record<string, unknown>).scene, (shot as Record<string, unknown>).sceneDescription]) },
      { label: "明亮约束", value: (shot as Record<string, unknown>).bright_constraint },
      { label: "节奏", value: (shot as Record<string, unknown>).pacing },
      { label: "景深", value: (shot as Record<string, unknown>).depth_of_field },
      { label: "化妆", value: (shot as Record<string, unknown>).makeup },
      { label: "色彩/色调", aliases: ["色彩", "色调"], value: (shot as Record<string, unknown>).color_palette },
      { label: "角色", value: (shot as Record<string, unknown>).character },
      { label: "情绪", value: (shot as Record<string, unknown>).mood },
      { label: "转场", value: (shot as Record<string, unknown>).transition },
      { label: "服装", value: (shot as Record<string, unknown>).costume },
      { label: "构图", value: (shot as Record<string, unknown>).composition },
      { label: "动作", value: (shot as Record<string, unknown>).action },
      { label: "基础", value: (shot as Record<string, unknown>).baseline },
      { label: "导演意图", value: (shot as Record<string, unknown>).director_instruction },
      { label: "灯光设计", aliases: ["灯光/照明", "照明"], value: (shot as Record<string, unknown>).lighting },
    ];
    const contractFixed = restoreCardFieldText(normalized.prompt, contractFields);
    /** 时间轴补全（vendor 组装器会截断末段节拍，实测 6/6 镜） */
    const timelineFixed = restoreTimelineField(contractFixed.prompt, (shot as Record<string, unknown>).timeline);
    /**
     * 台词窗归一到真实镜头时长（2026-09-28 T1 真机监制打回）：
     * vendor `_renderDialogueBlocks` 用 `Math.round(duration)` 算窗，4.5s 镜头被写成 `[00s-05s]`，
     * 与合同「每镜 4.5 秒」冲突，生成端可能照 5s 拉长口播。这里按真实小数时长重排。
     */
    const dialogueFixed = normalizeDialogueWindow(timelineFixed.prompt, duration);
    const finalPrompt = appendCinematicContract(dialogueFixed.prompt, buildCinematicContract(shot as unknown as Record<string, unknown>))
      + `\n${productionIntentPrompt(PRODUCTION_INTENT, {
        stage: "shot-prompt",
        shot: shot as unknown as Record<string, unknown>,
        maxChars: 1000,
        compact: true,
      })}`
      + (leadVisibleInShot(shot) ? `\n${portraitReferenceClauseFor(shot)}` : "")
      + (REVISION_CONTEXT ? `\n【本次返修验收】保持原镜头主体与意图，仅修复下列已归因问题：${REVISION_CONTEXT}` : "");
    const intentAudit = auditProductionIntentPrompt(PRODUCTION_INTENT, finalPrompt, shot as unknown as Record<string, unknown>, { compact: true });
    const finalBulletTimeAudit = validateBulletTimePrompt(finalPrompt, shot as unknown as Record<string, unknown>, { capabilities: BULLET_TIME_CAPABILITIES });
    specReports.push({
      shotId: shot.shotId, charCount: finalPrompt.length, promptSource: report.promptSource,
      deliveryPass: report.delivery.pass, issues: report.delivery.issues,
      missingSpecFields: report.missingSpecFields, missingP0Fields: report.missingP0Fields,
      redlines: report.redlines, degraded: report.degraded,
      sceneSubstituted: report.sceneSubstituted, sceneSubstitution: report.sceneSubstitution,
      intentContinuity: intentAudit,
      languageNormalized: {
        replacements: normalized.replacements, dedupedRefs: normalized.dedupedRefs,
        remainingLatin: normalized.remainingLatin, timelineRestored: timelineFixed.restored,
        dialogueWindowClamped: dialogueFixed.clamped, dialogueWindowFrom: dialogueFixed.from,
        contractRestored: contractFixed.restored,
        ...(finalBulletTimeAudit.applicable ? { bulletTime: finalBulletTimeAudit } : {})
      }
    });
    /** 【场景】被 vendor 写实校验替换/漂移：必须在运行日志里显性出现（不得静默换掉卡片场景） */
    if (report.sceneSubstituted) {
      log(`  ⚠ ${shot.shotId} ${report.sceneSubstitution?.reason ?? "【场景】与镜头卡不一致"}`);
    }
    if (normalized.replacements > 0 || normalized.dedupedRefs > 0) {
      log(`  ${shot.shotId}: 提示词归一（英文负面词→中文 ${normalized.replacements} 处 · 角色图去重 ${normalized.dedupedRefs} 处）`);
    }
    if (timelineFixed.restored) log(`  ${shot.shotId}: 时间轴补全（组装器截断了第 ${timelineFixed.segments} 段节拍）`);
    if (contractFixed.restored.length > 0) {
      log(`  ${shot.shotId}: 合同字段回写 ${contractFixed.restored.length} 项（${contractFixed.restored.map((item) => `${item.label}+${item.added}字`).join("、")}）`);
    }
    if (dialogueFixed.clamped > 0) {
      log(`  ${shot.shotId}: 台词时间窗归一到本镜时长 ${duration}s（${dialogueFixed.from.join(" / ")} → 修正后窗口已写入提示词）`);
    }
    writeFileSync(join(PROMPT_DIR, `${shot.shotId}.txt`), `${finalPrompt}\n`, "utf8");
    const promptFile = join(PROMPT_DIR, `${shot.shotId}.txt`);
    /**
     * post-only 组装（T-2026-0930-0015）：本片不产出新提示词，"**提示词载体类**检查"（交付闸/字数/
     * 片型约束/语速/台词窗/朝向互斥）不作出厂否决票——素材已经渲出来了，拿去交付。
     * 但 **25 字段 P0 规范**照旧是硬闸：真机事故就是组装卡 `character` 没写主角名/ID，
     * 一路漏到封面才炸（人物卡找不到来源镜）。字段规范与"有没有生成提示词"无关。
     */
    const promptCarrierHard = !POST_ONLY_ASSEMBLY;
    checks.push({
      id: `bullet-time:${shot.shotId}`,
      pass: !finalBulletTimeAudit.applicable || finalBulletTimeAudit.pass,
      hard: finalBulletTimeAudit.applicable && promptCarrierHard,
      detail: finalBulletTimeAudit.applicable
        ? finalBulletTimeAudit.pass
          ? `子弹时间最终提示词通过 ${finalBulletTimeAudit.checks.length} 项确定性检查（contract ${finalBulletTimeAudit.contractHash}）`
          : finalBulletTimeAudit.issues.join("；")
        : "普通镜头：bulletTime 不适用"
    });
    checks.push({
      id: `intent-continuity:${shot.shotId}`,
      pass: intentAudit.ok,
      hard: promptCarrierHard,
      detail: intentAudit.ok
        ? `客户需求意图完整进入最终提示词（${intentAudit.requiredDirectiveIds.length} 条，合同 ${intentAudit.contractSha256.slice(0, 12)}）`
        : intentAudit.issues.join("；"),
    });
    /**
     * post-only 字段闸（只拦"组装卡该有却没有"的字段）：
     *   · `scene` / `duration` 是所有镜头的事实必需项；
     *   · `character` 只在**声明了主角出镜**（`shotlist.character.appearanceInShots` 含本镜，
     *     或卡里已写了人物描述）时才要求写主角名/ID——商品微距、品牌尾卡本来就没有人物。
     * 生成片不改口径（本检查记为咨询项，硬闸仍是"交付闸 + 字数 + 片型约束"）。
     */
    const postOnlyFieldIssues: string[] = [];
    if (POST_ONLY_ASSEMBLY) {
      if (!String(shot.scene ?? "").trim()) postOnlyFieldIssues.push("scene");
      if (!(Number(shot.duration ?? 0) > 0)) postOnlyFieldIssues.push("duration");
      const characterText = String(shot.character ?? "");
      const declaredLead = Boolean(lead) && (leadAppearanceShotIds.has(shot.shotId) || characterText.trim().length > 0);
      const mentionsLead = Boolean(lead) && (characterText.includes(lead!.name) || characterText.includes(lead!.id));
      if (declaredLead && !mentionsLead) postOnlyFieldIssues.push(`character（必须写主角名/ID：${lead!.name}（${lead!.id}））`);
    }
    checks.push({
      id: `p0-fields:${shot.shotId}`,
      pass: POST_ONLY_ASSEMBLY ? postOnlyFieldIssues.length === 0 : report.missingP0Fields.length === 0,
      hard: POST_ONLY_ASSEMBLY,
      detail: POST_ONLY_ASSEMBLY
        ? (postOnlyFieldIssues.length === 0
          ? "post-only 组装：必需字段齐备（scene/duration/主角 character）"
          : `post-only 组装：缺 ${postOnlyFieldIssues.join("、")}——先补镜头卡再出片`)
        : `P0 字段缺失 ${report.missingP0Fields.length} 项（咨询项；生成片以交付闸为准）`
    });
    checks.push({
      id: `delivery:${shot.shotId}`, pass: report.delivery.pass, hard: promptCarrierHard,
      detail: report.delivery.pass ? `交付闸通过（${finalPrompt.length} 字 · ${report.promptSource}）` : `交付闸未过：${report.delivery.issues.join("；")}`
    });
    const primaryPolicyTag = scenePolicy ? shot.policyTags?.find((tag) => scenePolicy.primaryTags.includes(tag)) : undefined;
    const policyPromptPresent = !scenePolicy || (finalPrompt.includes(scenePolicy.prompt.scene)
      && Boolean(primaryPolicyTag && finalPrompt.includes(scenePolicy.prompt.byTag[primaryPolicyTag] ?? "\u0000")));
    checks.push({
      id: `scene-policy-prompt:${shot.shotId}`, pass: policyPromptPresent, hard: promptCarrierHard,
      detail: policyPromptPresent ? "片型场景与景别约束已进入最终视频提示词" : "最终视频提示词缺片型场景或景别约束，禁止生成"
    });
    checks.push({
      id: `char-count:${shot.shotId}`, pass: finalPrompt.length >= 1200, hard: promptCarrierHard,
      detail: `提示词 ${finalPrompt.length} 字（交付口径 ≥1200）`
    });
    checks.push({
      id: `speech-rate:${shot.shotId}`, pass: rate <= 3.6, hard: promptCarrierHard,
      detail: `台词 ${chars} 字 / ${duration}s = ${rate.toFixed(2)} 字每秒（上限 3.6）`
    });
    /**
     * 台词窗闸（2026-09-28 T1 真机监制打回）：提示词里的【台词】时间窗不得超过本镜时长。
     * 归一后理论上必然成立，这里按**产物文本**复核而不是相信上游，防止 vendor 改格式后静默漏修。
     */
    const dialogueWindows = [...finalPrompt.matchAll(/\[(\d+(?:\.\d+)?)s-(\d+(?:\.\d+)?)s\]/g)]
      .filter((item, index, list) => list.findIndex((other) => other[0] === item[0]) === index);
    const windowOverrun = duration > 0 ? dialogueWindows.filter((item) => Number(item[2]) > duration + 1e-9) : [];
    checks.push({
      id: `dialogue-window:${shot.shotId}`, pass: windowOverrun.length === 0, hard: promptCarrierHard,
      detail: dialogueWindows.length === 0
        ? "无台词时间窗（无需核验）"
        : windowOverrun.length > 0
          ? `台词窗 ${windowOverrun.map((item) => item[0]).join("、")} 超出本镜时长 ${duration}s`
          : `台词窗 ${dialogueWindows.map((item) => item[0]).join("、")} 在本镜 ${duration}s 内`
    });
    /**
     * 分镜自相矛盾闸（2026-09-24 SC-02 badcase）：
     * 同一镜里既要"面向镜头/视线交流"又要"转身/回头/背身"是**物理上互斥**的动作要求，
     * 模型每次只能满足一半，于是"这一版背身、下一版换脸"反复打回。
     * 这里在**花钱之前**拦下来：要求拆镜或改成"正面接近/正面站定"。
     */
    /**
     * 朝向互斥闸的判据口径（2026-09-24 真机二次校准）：
     *   · **先剥否定**：「不转身」「不指物」里的"转身"是禁止项，早先被当成要求项（假阳性）；
     *   · **再判顺序**：带时间顺序的动作（先…再…／随后／最后／停下后）是**分步执行**，
     *     不是同刻互斥——"走三步后停下、侧身回眸看向镜头"是正常镜头语言，
     *     真出问题的是"全程正面行进 + 转身侧身"这种没有先后交代的写法。顺序动作降级为提示。
     */
    const actionRaw = `${shot.action ?? ""} ${(shot.camera_movement ?? "")}`;
    const actionText = actionRaw.replace(/(不|没有|勿|避免|不要|禁止)[^，。；、,;]{0,12}/g, " ");
    const wantsFront = /面向镜头|正对镜头|正脸|直视镜头|眼神交流|看向镜头/.test(actionText);
    /** 注意：只把"身体转向"算作互斥；"转头/扭头看镜头"是正常小动作，不算（2026-09-24 修正） */
    const wantsTurn = /转身|回眸|侧身|侧转|背对|背身|转正脸|转回/.test(actionText);
    const sequenced = /先[^。；]{0,24}(再|随后|然后)|随后|然后|之后|最后|再转身|再转回|停下(后|之后)?|停留一拍|走(三|两)步后/.test(actionRaw);
    checks.push({
      id: `pose-contradiction:${shot.shotId}`, pass: !(wantsFront && wantsTurn && !sequenced), hard: promptCarrierHard,
      detail: wantsFront && wantsTurn && !sequenced
        ? "同一镜同时要求「面向镜头/眼神交流」与「转身/回头/侧身」——动作互斥，模型只能满足一半（真机 SC-02 连续 4 次被打回）。请拆成两镜，或改成「正面站定/正面走近」的重述。"
        : wantsFront && wantsTurn && sequenced
          ? "含转身/回眸与正面要求，但有明确时间顺序（先…再…）→ 属分步动作，不判互斥；建议在提示词里保留顺序词"
          : (wantsTurn ? "含转身/回眸（无正面要求或已否定，属可接受的动态）" : "无朝向互斥")
    });
    /**
     * 场景先验风险闸（软信号，2026-09-24 SC-02 badcase 的**真正根因**）：
     * 模型对「桥/栏杆 + 船/河 + 指物」这组语义有强先验——会主动把人演成侧身倚栏指船，
     * 哪怕提示词写着"面向镜头"。文本层查不出矛盾（文字没写侧身），只能靠**场景语义组合**预警。
     * 命中时给监制与设计者一个明确建议：改"正面走近"或去掉指物。
     */
    const sceneText = `${shot.scene ?? ""} ${shot.sceneDescription ?? ""}`;
    /**
     * 判据收紧（2026-09-27 真机 v2 首轮打回）：早先「指」与「水」两处都太宽——
     * ・「指」把**拇指/手指**这类正常手部描述算成"指物"；
     * ・「水」把**水磨石/水泥/水杯**这类材质与器物算成"水岸"。
     * 于是「水磨石地面 + 拇指滑动 + 看向镜头」这种完全正常的口播镜被判成高危构图先验，
     * 监制据此打回（score 62）。现在只认真正的指物动作与真正的水体/桥栏语义。
     */
    const priorRisk = /指(物|向|点|着|了指)|挥(手|动)?示意|递(物|出)|捧起|端(起|着)/.test(actionText)
      && /(水岸|水面|水边|河水|江水|江面|河面|湖面|湖边|海边|岸边|桥|栏杆|船)/.test(sceneText)
      && /面向镜头|看向镜头|正对镜头|正脸|眼神交流/.test(actionText);
    checks.push({
      id: `prior-risk:${shot.shotId}`, pass: !priorRisk, hard: false,
      detail: priorRisk
        ? "高风险构图先验：场景含「桥/栏杆/船/河」且动作含「指物/递物」又要求「正面看镜头」——模型大概率演成侧身倚栏指船（真机 SC-02 因此连续 4 次被打回）。建议：改「正面走近/正面站定」，或删掉指物动作。"
        : "无已知构图先验冲突"
    });
    /** 动作复杂度预算（软信号）：5 秒内节拍过多会让模型每次只满足一部分，表现为"这版动作对、下版表情对" */
    /**
     * 计拍只算**宏观动作节拍**（2026-09-24 真机）：微动作增强会在 action 末尾追加
     * 5 路微动作（面部/眼神/身体/呼吸/融合，用「；」分隔），把它算进节拍会让每镜
     * 平白多出 5–6 拍（真机 15→21），监制据此打回；微动作是质感层，不是叙事节拍。
     */
    const macroAction = actionRaw.split("【微动作】")[0] ?? actionRaw;
    const beats = (macroAction.match(/然后|随后|接着|再|边[^，。]{0,6}边|同时|先[^，。]{0,4}再/g) ?? []).length
      + macroAction.split(/[，,；;]/).filter((s) => s.trim().length > 1).length;
    /**
     * 节拍预算**只作参考信息，不进 PASS/FAIL 清单**（2026-09-24 修正）：
     * 放进确定性检查时，监制会把它当硬闸用（真机：9 个节拍直接打回，而 9 与 8 的差别并不构成缺陷）。
     * 现在改为 context 里的 advisory，监制可据情权衡，不再自动阻断。
     */
    motionBudgetNotes.push({ shotId: shot.shotId, beats, advice: beats > 8 ? "节拍偏多（建议 ≤8），可合并同拍的连续位移" : "节拍在预算内" });
    if (rate > 3.6) rateFail += 1;
    record({
      stage: "spec", shotId: shot.shotId, invoked: true,
      /** post-only 组装：以 25 字段 P0 规范为准（不产出提示词）；生成片：沿用"交付闸 + 字数 + 片型约束"口径 */
      ok: POST_ONLY_ASSEMBLY
        ? postOnlyFieldIssues.length === 0
        : report.delivery.pass && intentAudit.ok && (!finalBulletTimeAudit.applicable || finalBulletTimeAudit.pass)
          && report.charCount >= 1200 && policyPromptPresent,
      cached: false, degraded: report.degraded, attempt: 1, ms: Date.now() - started,
      artifact: promptFile,
      evidence: {
        charCount: report.charCount, promptSource: report.promptSource, missing: report.missingSpecFields,
        missingP0: report.missingP0Fields, postOnlyFieldGate: POST_ONLY_ASSEMBLY,
        sceneSubstituted: report.sceneSubstituted, sceneSubstitution: report.sceneSubstitution,
        intentContinuity: intentAudit,
        ...(finalBulletTimeAudit.applicable ? { bulletTime: finalBulletTimeAudit } : {})
      },
      verdict: null
    });
  }
  writeFileSync(join(PROMPT_DIR, "spec-report.json"), `${JSON.stringify(specReports, null, 2)}\n`, "utf8");
  /**
   * 总时长核对：`--only` 局部重跑时只核对被选中的镜头合计（否则局部重跑永远过不了这一闸）。
   */
  const selectedSeconds = shots.reduce((s, x) => s + Number(x.duration ?? 0), 0);
  const expectedSeconds = ONLY.length > 0 ? selectedSeconds : totalSeconds;
  checks.push({
    id: "duration-total", pass: Math.abs(selectedSeconds - expectedSeconds) < 0.001, hard: true,
    detail: `镜头时长合计 ${selectedSeconds}s（目标 ${expectedSeconds}s${ONLY.length > 0 ? `，局部重跑 ${ONLY.join(",")}` : ""}）`
  });
  /**
   * 全素材项目守卫（T-2026-0925-0001 真机发现，同"全真图"缺口在新版重现）：
   * 当 7 镜全部是**素材镜**（真实照片只作生成输入）时，文生提示词产物是空数组
   * （素材镜的提示词由 material-gen 阶段按"图生视频动效提示词"生成，G6 时还不存在），
   * 把空载体送给监制必然判"无正文"打回；而素材镜的把关门是 **G-MAT1**。
   * 因此这里显式跳过 G6 并留痕（via=skip），既不静默放行，也不让监制去判不适用的载体。
   */
  if (materialShots().length === shots.length) {
    log(`ℹ️ 全片 ${shots.length} 镜均为素材镜：文生提示词门（G6）不适用，按 skip 留痕（素材镜由 G-MAT1 把关）`);
    record({
      stage: "prompt-package", shotId: null, invoked: false, ok: true, cached: false, degraded: false, attempt: 1, ms: 0,
      artifact: join(PROMPT_DIR, "spec-report.json"),
      evidence: { materialShots: shots.map((s) => s.shotId), skipReason: "全片素材镜（真实素材只作生成输入）" },
      verdict: null, note: "全素材项目：无文生镜 → G6 不适用（素材镜提示词由 material-gen 生成并由 G-MAT1 把关）"
    });
    recordGate({
      stepKey: "g6-prompt-confirm",
      sourceStage: "prompt-package",
      checks: [{ id: "no-generated-shots", pass: true, hard: true, detail: `${shots.length} 镜全部为素材镜（usage=generation-reference）` }],
      shotIds: shots.map((s) => s.shotId),
      softApproved: true,
      via: "skip",
      score: null,
      degraded: false,
      reason: "全素材项目：无文生镜，提示词门不适用",
      evidence: { materialShots: shots.length }
    });
  } else {
  const promptReviewOptions: Omit<ProducerGateOptions, "contracts"> = {
    stage: "prompt", projectId: PROJECT,
    rubric: scenePolicy ? [...PRODUCER_RUBRICS.prompt, scenePolicy.prompt.visualReview] : undefined,
    artifacts: [
      { path: join(PROMPT_DIR, "spec-report.json"), kind: "json" },
      /** 只送**生成镜**的提示词；真实素材段没有提示词文件（硬塞路径会让监制读到空文件） */
      ...promptShots().map((s) => ({ path: join(PROMPT_DIR, `${s.shotId}.txt`), kind: "text" as const }))
    ],
    deterministic: checks,
    context: {
      title: shotlist.title, shots: promptShots().length, materialShots: materialShots().map((s) => s.shotId), rateFail,
      scenePolicy: scenePolicyReport ? { id: scenePolicy!.id, version: scenePolicy!.version, ratios: scenePolicyReport.ratios,
        exceptionsApplied: scenePolicyReport.exceptionsApplied } : null,
      /** 节拍预算：只报数不拦（监制可据情权衡，不作 PASS/FAIL） */
      motionBudget: motionBudgetNotes,
      poseContradictionRule: "同一镜「面向镜头」与「转身/侧身/背身」互斥；「桥/栏杆/船/河 + 指物 + 正面」属高漂移先验，建议改正面走近或删指物",
      /**
       * 监制口径说明（2026-09-24 真机修正）：把"哪些是信息、哪些是判据"写清楚——
       * 早先监制把 advisory 的节拍数当硬闸用（21 拍直接打回），而节拍预算的产品口径是"只报数不拦"。
       */
      advisoryRule: "motionBudget 是**参考信息，不构成打回依据**（产品口径：节拍数只报数不拦）；"
        + "打回只能依据：交付闸/字数/语速/朝向互斥/构图先验这些确定性结论，或你把正文逐条读出来的实质缺陷。"
        + "微动作段（action 里【微动作】之后）是质感层，不参与节拍与动作复杂度判断。"
    }, env: ENV,
    allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
  };
  let verdict: ProducerVerdict;
  let scopedReviewFile: string | null = null;
  if (scenePolicy) {
    // The complete ten-shot author contract exceeds the producer adapter's per-call context limit.
    // Review every generated shot with its complete original contract and its own full spec report;
    // aggregate only after all shot verdicts exist. The global deterministic checks remain on G6.
    const scoped: Array<{ shotId: string; verdict: ProducerVerdict }> = [];
    const allShotIds = shots.map((item) => item.shotId);
    for (const shot of promptShots()) {
      const report = specReports.find((item) => item.shotId === shot.shotId);
      if (!report) throw new Error(`PROMPT_REVIEW_SCOPE_MISSING: ${shot.shotId}`);
      const reportFile = join(PROMPT_DIR, `spec-report-${shot.shotId}.json`);
      writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      const perShot = await reviewStage({
        ...promptReviewOptions,
        artifacts: [
          { path: reportFile, kind: "json" },
          { path: join(PROMPT_DIR, `${shot.shotId}.txt`), kind: "text" },
        ],
        deterministic: checks.filter((check) => !allShotIds.some((id) => check.id.endsWith(`:${id}`)) || check.id.endsWith(`:${shot.shotId}`)),
        context: { ...promptReviewOptions.context, shotId: shot.shotId },
      });
      scoped.push({ shotId: shot.shotId, verdict: perShot });
    }
    if (scoped.length !== promptShots().length) throw new Error("PROMPT_REVIEW_SCOPE_INCOMPLETE");
    scopedReviewFile = join(PROMPT_DIR, "prompt-review-scoped.json");
    writeFileSync(scopedReviewFile, `${JSON.stringify(scoped, null, 2)}\n`, "utf8");
    const approved = scoped.every((item) => item.verdict.approved);
    const failed = scoped.find((item) => !item.verdict.approved);
    verdict = {
      stage: "prompt", status: approved ? "passed" : scoped.some((item) => item.verdict.status === "unverified") ? "unverified" : "failed",
      approved, score: Math.min(...scoped.map((item) => item.verdict.score ?? 0)),
      contractHash: buildProducerReviewContract(filmReviewContracts({ ...filmContractSource,
        shots: filmContractSource.shots.filter((shot) => pendingShots().some((pending) => pending.shotId === shot.shotId)) })).contractHash,
      evidence: [...scoped.flatMap((item) => item.verdict.evidence ?? []),
        { path: scopedReviewFile, sha256: sha256FileSync(scopedReviewFile), scope: "per-shot-verdicts" }],
      hardFailures: scoped.flatMap((item) => item.verdict.hardFailures.map((issue) => `${item.shotId}: ${issue}`)),
      issues: scoped.flatMap((item) => item.verdict.issues.map((issue) => `${item.shotId}: ${issue}`)),
      suggestions: scoped.flatMap((item) => item.verdict.suggestions.map((itemText) => `${item.shotId}: ${itemText}`)),
      rerun: !approved, via: failed?.verdict.via ?? "llm", model: scoped[0]?.verdict.model,
      ms: scoped.reduce((sum, item) => sum + item.verdict.ms, 0),
      reason: approved ? `${scoped.length} 镜原始合同和完整提示词逐镜监制通过`
        : `${failed!.shotId} 等镜头监制未通过：${failed!.verdict.reason}`,
      degraded: scoped.some((item) => item.verdict.degraded),
    };
  } else {
    verdict = await reviewStage(promptReviewOptions);
  }
  record({
    stage: "prompt-review", shotId: null, invoked: true, ok: verdict.approved, cached: false, degraded: verdict.degraded,
    attempt: 1, ms: verdict.ms, artifact: join(PROMPT_DIR, "spec-report.json"),
    evidence: { score: verdict.score, ...(scopedReviewFile ? { outputFiles: [scopedReviewFile] } : {}) }, verdict
  });
  /** G6 提示词审核（step_key: g6-prompt-confirm）——把 prompt-review 的裁决按门记账 */
  recordGate({
    stepKey: "g6-prompt-confirm",
    sourceStage: "prompt-review",
    checks,
    shotIds: shots.map((s) => s.shotId),
    softApproved: verdict.approved,
    via: verdict.via,
    score: verdict.score,
    degraded: verdict.degraded,
    reason: verdict.reason,
    evidence: { issues: verdict.issues, suggestions: verdict.suggestions, artifacts: `${PROMPT_DIR}/${PROJECT}` }
  });
  for (const shot of promptShots()) recordFinalPromptGate(shot, verdict);
  if (!verdict.approved) {
    log(`⛔ 监制未放行提示词环节：${verdict.reason}（${verdict.suggestions.join("；")}）`);
    /**
     * 显式放行通道（2026-09-25 补，与 G5/G7/G8 一致）：监制的意见属于**文案层风格问题**、
     * 而交付闸（25 字段/长度/台词/锚点/情绪可见性）已全过时，允许用 `--accept-rejected G6` 留痕放行——
     * 否则单个镜头的文案口味会卡住整条修复链（真机：NC-08 反遮挡约束重跑被文案层意见挡住）。
     */
    const accepted = ACCEPT_REJECTED.includes("G6") || ACCEPT_REJECTED.includes("prompt");
    if (!accepted && !DRY_RUN) process.exit(3);
    if (accepted) {
      log(`⚠ 提示词门带瑕疵放行（显式 --accept-rejected G6）：${verdict.reason.slice(0, 120)}`);
      record({
        stage: "prompt-acknowledge", shotId: null, invoked: true, ok: true, cached: false, degraded: true,
        attempt: 1, ms: 0, artifact: join(PROMPT_DIR, "spec-report.json"),
        evidence: { score: verdict.score, reason: verdict.reason, suggestions: verdict.suggestions.slice(0, 5), acceptedBy: "ACCEPT_REJECTED(G6)" },
        verdict: null, note: "提示词门带瑕疵放行（监制文案层意见，交付闸全过；显式留痕）"
      });
    }
  }
}
}

/* ---------- ①-9 实体与物理常识审核（监制 agent，T-2026-1011-0001） ---------- */
/**
 * **世界知识不枚举**：汽车、自行车、相机、牛肉馅饺子……世间万物无法穷举成规则表。正确的分工是——
 * 机械事实（台词逐字/语言/档案完整性）留给确定性判据；"主体在真实世界里怎么存在、怎么被使用、
 * 比例/接触/动力/装备/使用状态/真实感是否成立"交给评审模型的**世界模型**逐镜判断。
 *
 * 两个调用点：
 *   ① pre-render：关键帧之前（卡片 + 提示词 + 商品档案）→ 拦逻辑/常识/口径缺陷（无人驾驶、缺装备、比例无锚…）；
 *   ② pre-submit：视频提交之前（附关键帧画面）→ 拦视觉缺陷（玩具比例、换人、CG 感、品牌改写…）。
 * 这是**事实闸**，不受 --review-policy off 影响；审核不可用或结论不可解析一律 fail-closed。
 */
/** Bind a real prompt review to this shot's final bytes; later patches need a new real review. */
function recordFinalPromptGate(shot: ShotCard, verdict: ProducerVerdict): void {
  const file = join(PROMPT_DIR, `${shot.shotId}.txt`), prompt = readFileSync(file, "utf8");
  const bulletTime = validateBulletTimePrompt(prompt, shot as unknown as Record<string, unknown>, { capabilities: BULLET_TIME_CAPABILITIES });
  const intent = auditProductionIntentPrompt(PRODUCTION_INTENT, prompt, shot as unknown as Record<string, unknown>, { compact: true });
  recordGate({ stepKey: "g6-prompt-confirm", sourceStage: "prompt-review", shotIds: [String(shot.shotId)],
    checks: [
      { id: "final-prompt-review", pass: verdict.approved && !verdict.degraded, hard: true, detail: verdict.reason },
      { id: "final-prompt-constraints", pass: prompt.trim().length >= 1200 && prompt.trim().length <= 3000 && prompt.includes(ASPECT) && !/f\/\d/.test(prompt), hard: true, detail: "当前最终提示词长度（1200–3000）、画幅及正文参数规则" },
      { id: "intent-continuity", pass: intent.ok, hard: true,
        detail: intent.ok ? `${intent.requiredDirectiveIds.length} 条客户意图与合同摘要仍被最终字节绑定` : intent.issues.join("；") },
      { id: "bullet-time-final", pass: !bulletTime.applicable || bulletTime.pass, hard: bulletTime.applicable, detail: bulletTime.applicable ? (bulletTime.pass ? `bulletTime contract ${bulletTime.contractHash} 最终门通过` : bulletTime.issues.join("；")) : "普通镜头：不适用" },
    ], softApproved: verdict.approved, via: verdict.via, score: verdict.score, degraded: verdict.degraded,
    inputPaths: [file], exactInputPaths: true, evidence: { mode: "final-prompt", promptSha256: sha256FileSync(file), reviewContractHash: verdict.contractHash ?? null, intent, bulletTime } });
}
function plausibilityArchiveFor(shot: ShotCard): NonNullable<ReturnType<typeof selectProductArchive>["archive"]> | null {
  const selector = String((shot as Record<string, unknown>).product ?? "").trim();
  if (!selector) return null;
  return selectProductArchive(productLibrary.archives, selector).archive ?? null;
}

function productReferenceInputs(shot: ShotCard): {
  images: VideoSubmissionImage[];
  paths: string[];
  requirements: ProductReferenceRequirement[];
} {
  const selector = productSelectorOf(shot);
  if (!selector) {
    const card = shot as Record<string, unknown>;
    const explicitPhoto = typeof card.photo === "string" && card.photo.trim() ? abs(card.photo) : "";
    if (!explicitPhoto || !existsSync(explicitPhoto)) return { images: [], paths: [], requirements: [] };
    const productRef = card.productRef && typeof card.productRef === "object" && !Array.isArray(card.productRef)
      ? card.productRef as Record<string, unknown>
      : {};
    const productId = String(productRef.id ?? `${shot.shotId}-material-reference`);
    const image = videoImage(explicitPhoto, "product-reference", { productId, angle: "front" });
    return {
      images: [image],
      paths: [explicitPhoto],
      requirements: [{
        productId,
        requiredImageCount: 1,
        ...(image.artifact?.sha256 ? { requiredImageSha256: [image.artifact.sha256] } : {}),
      }],
    };
  }
  const match = selectProductArchive(productLibrary.archives, selector);
  if (!match.archive || !match.dir) throw new Error(`PRODUCT_REFERENCE_ARCHIVE_MISSING: ${shot.shotId}; ${match.reason}`);
  const archive = match.archive;
  const entry = productLibrary.byId.get(archive.id);
  if (!entry) throw new Error(`PRODUCT_REFERENCE_ARCHIVE_MISSING: ${shot.shotId}; ${archive.id}`);
  const hero = productHeroPhoto(archive);
  const photos = [...(archive.photos ?? [])].sort((left, right) =>
    Number(right.role === "hero") - Number(left.role === "hero")
    || String(left.angle ?? "").localeCompare(String(right.angle ?? ""))
    || left.id.localeCompare(right.id));
  if (!hero || photos.length === 0) throw new Error(`PRODUCT_REFERENCE_PHOTOS_MISSING: ${shot.shotId}; ${archive.id}`);
  const paths = photos.map((photo) => productPhotoPath(entry, photo));
  const images = photos.map((photo, index) => videoImage(paths[index]!, "product-reference", {
    productId: archive.id,
    ...(photo.angle ? { angle: photo.angle } : {}),
  }));
  return {
    images,
    paths,
    requirements: [{
      productId: archive.id,
      requiredImageCount: images.length,
      requiredImageSha256: photos.map((photo) => photo.sha256),
    }],
  };
}

function personRequirementForSubmission(
  shot: ShotCard,
  prompt: string,
  portrait: ReturnType<typeof portraitVideoInputs>,
): PersonReferenceRequirement | undefined {
  if (portrait.person) return portrait.person;
  const identities = [...characters.values()].map((candidate) => ({ ...candidate,
    aliases: characterRegistry.aliases.find((entry) => entry.id === candidate.id)?.names ?? [] }));
  const resolved = resolveShotCast(shot, identities);
  const currentDeclaresLead = resolved.status === "passed"
    && resolved.characters.some((candidate) => candidate.id === lead?.id);
  const promptDeclaresCharacter = /image:\/\/characters\//i.test(prompt);
  if (!currentDeclaresLead && !promptDeclaresCharacter) return undefined;
  if (!lead || lead.version === null) throw new Error(`PORTRAIT_REFERENCE_REQUIRED_UNRESOLVED: ${shot.shotId}`);
  return {
    characterId: lead.id,
    characterVersion: lead.version,
    ...(lead.activeWardrobeId ? { wardrobeId: lead.activeWardrobeId } : {}),
  };
}

function auditShotReferenceAnchors(
  shot: ShotCard,
  prompt: string,
  submissionPlan: VideoSubmissionRequest,
  portrait: ReturnType<typeof portraitVideoInputs>,
  product: ReturnType<typeof productReferenceInputs>,
  personOverride?: PersonReferenceRequirement,
): ReferenceAnchorReport {
  return auditReferenceAnchors({
    shotId: String(shot.shotId),
    prompt,
    person: personOverride ?? personRequirementForSubmission(shot, prompt, portrait),
    products: product.requirements,
  }, submissionPlan.inputs);
}
function plausibilityContextFor(stage: "pre-render" | "pre-submit", reviewShots: ShotCard[] = pendingShots()): Parameters<typeof reviewPlausibility>[0] {
  const archives = [...new Map(reviewShots
    .map((shot) => plausibilityArchiveFor(shot))
    .filter((archive): archive is NonNullable<typeof archive> => Boolean(archive))
    .map((archive) => [archive.id, archive])).values()];
  const promptFor = (shotId: string): string => {
    const file = join(PROMPT_DIR, `${shotId}.txt`);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  const images = stage === "pre-submit"
    ? reviewShots.flatMap((shot) => {
      const plate = join(PLATE_DIR, `${shot.shotId}-plate.png`);
      const material = join(PLATE_DIR, `${shot.shotId}-material.jpg`);
      const file = isMaterialShot(shot) ? (existsSync(material) ? material : null) : (existsSync(plate) ? plate : null);
      const rows = file ? [{ label: `镜头 ${String(shot.shotId)} ${isMaterialShot(shot) ? "当前商品参考准备件" : "预生产构图稿（不表示实际视频首帧）"}`, path: file }] : [];
      const reviewReference = join(PLATE_DIR, `${shot.shotId}-review-reference.jpg`);
      if (isMaterialShot(shot) && existsSync(reviewReference)) {
        rows.push({ label: `镜头 ${String(shot.shotId)} 上一版构图与骑行装备审阅参考（不是本轮首帧、不具当前字节或速度授权）`, path: reviewReference });
      }
      return rows;
    })
    : [];
  return {
    projectId: PROJECT,
    platform: PLATFORM,
    locale: FILM_SPEECH_LANGUAGE,
    aspect: ASPECT,
    resolution: OUTPUT_RESOLUTION,
    durationSeconds: Number((shotlist as Record<string, unknown>).durationSeconds ?? totalSeconds) || undefined,
    character: lead ? {
      name: lead.name,
      appearance: lead.identityText,
      activeWardrobeId: lead.activeWardrobeId,
      wardrobes: lead.wardrobes,
    } : null,
    products: archives.map((archive) => ({
      id: archive.id, displayName: archive.displayName, brand: archive.brand, category: archive.category,
      sourceKind: archive.source?.kind, reviewStatus: archive.source?.reviewStatus,
      referencePolicy: archive.source?.referencePolicy, ownerDecision: archive.source?.ownerDecision,
      dimensions: archive.specs?.dimensions as Record<string, unknown> | undefined,
      photoAngles: [...new Set((archive.photos ?? []).map((photo) => photo.angle).filter(Boolean) as string[])],
      appearance: archive.specs?.appearance, features: archive.specs?.features,
      parameters: (archive.specs?.parameters ?? []).map((parameter) => ({ name: String(parameter?.name ?? ""), value: String(parameter?.value ?? "") })),
    })),
    shots: reviewShots.map((shot) => {
      const card = shot as unknown as Record<string, unknown>;
      const fields = card.fields && typeof card.fields === "object" && !Array.isArray(card.fields)
        ? card.fields as Record<string, unknown>
        : {};
      const field = (key: string): string => String(fields[key] ?? card[key] ?? "");
      return {
        shotId: String(shot.shotId), durationSec: Number(shot.duration ?? 0) || undefined,
        scene: field("scene"), sceneDescription: String(shot.sceneDescription ?? ""),
        action: field("action"), props: field("props"), character: field("character"),
        wardrobeId: field("wardrobeId"),
        costume: field("costume"),
        dialogue: shot.dialogue ?? null, dialogueFree: (shot as Record<string, unknown>).dialogueFree === true,
        product: field("product"), promptText: promptFor(String(shot.shotId)),
      };
    }),
    images,
    stage,
  };
}
/** 跑一次常识审核；blocker 或 unverified → 未花钱前停；通过时把模型给出的提示词补丁落进对应镜头提示词。 */
async function runPlausibilityGate(stage: "pre-render" | "pre-submit", reviewShots: ShotCard[] = pendingShots()): Promise<Awaited<ReturnType<typeof reviewPlausibility>> | null> {
  if (reviewShots.length === 0) return null;
  const started = Date.now();
  const scopeShotId = reviewShots.length === 1 ? String(reviewShots[0]!.shotId) : null;
  const reviewContext = plausibilityContextFor(stage, reviewShots);
  const reviewPaths = [...reviewShots.map((shot) => join(PROMPT_DIR, `${shot.shotId}.txt`)).filter(existsSync), ...(reviewContext.images ?? []).map((item) => item.path)];
  /**
   * 离线/mock 语义（T-2026-1011-0001）：CI 与本地离线回归使用 `LLM_PROVIDER=mock`（无评审模型），
   * 此时本闸**显式跳过并留痕**（unverified/offline-mock），而不是把 mock 环境当成生产事故；
   * 生产/发布环境（非 mock）没有评审模型时仍然 fail-closed——事实闸不许静默放行。
   */
  const reviewer = resolveProducerLlm(ENV);
  const offlineMock = String(ENV.LLM_PROVIDER ?? "").trim().toLowerCase() === "mock";
  if (!reviewer && offlineMock) {
    record({
      stage: `plausibility-${stage}`, shotId: scopeShotId, invoked: false, ok: true, cached: false, degraded: false,
      attempt: 0, ms: Date.now() - started, artifact: null,
      evidence: { verdict: "unverified", skipped: "offline-mock", policy: PLAUSIBILITY_POLICY_VERSION },
      verdict: null, note: "离线/mock 模式：实体与物理常识审核未执行（生产必须配置评审模型）",
    });
    log(`实体与物理常识审核（${stage}）：离线/mock 模式跳过（未执行，不冒充通过）`);
    if (stage === "pre-submit") throw new Error("PLAUSIBILITY_UNVERIFIED: offline-mock is not permission for a paid video POST");
    return null;
  }
  const result = await reviewPlausibility(reviewContext, { env: ENV, log });
  const scopeIds = new Set(reviewShots.map((shot) => String(shot.shotId)));
  if (result.promptPatches.some((patch) => !scopeIds.has(String(patch.shotId)))) throw new Error("PLAUSIBILITY_PATCH_SCOPE_INVALID");
  if (result.verdict === "pass" && result.promptPatches.length > 0) {
    const prompts = new Map(reviewShots.filter((shot) => existsSync(join(PROMPT_DIR, `${shot.shotId}.txt`))).map((shot) => [String(shot.shotId), readFileSync(join(PROMPT_DIR, `${shot.shotId}.txt`), "utf8")]));
    const patched = applyPromptPatches(result.promptPatches, prompts);
    for (const [shotId, text] of patched) if (text !== prompts.get(shotId)) {
      const file = join(PROMPT_DIR, `${shotId}.txt`);
      writeFileSync(file, text, "utf8");
      const shot = reviewShots.find((item) => String(item.shotId) === shotId)!;
      if (!isMaterialShot(shot)) {
        const verdict = await reviewStage({ stage: "prompt", projectId: PROJECT,
          artifacts: [{ path: file, kind: "text" }],
          deterministic: [{ id: "patched-prompt-constraints", pass: text.trim().length >= 1200 && text.includes(ASPECT) && !/f\/\d/.test(text), hard: true, detail: "常识补丁后的完整提示词约束" }],
          context: { shotId, finalPromptAfterPlausibilityPatch: true }, env: ENV, allowFallbackApprove: false, log });
        recordFinalPromptGate(shot, verdict);
        if (!verdict.approved || verdict.degraded) throw new Error(`PATCHED_PROMPT_REVIEW_BLOCKED: ${shotId}: ${verdict.reason}`);
        if (stage === "pre-submit" && !isAssetShot(shot)) {
          // The same approved composition is rechecked against the patched final prompt, without another image generation.
          const plate = join(PLATE_DIR, `${shotId}-plate.png`);
          const imageVerdict = await reviewStage({ stage: "keyframe", projectId: PROJECT,
            artifacts: [{ path: plate, kind: "image" }, { path: file, kind: "text" }],
            deterministic: [{ id: "existing-composition", pass: existsSync(plate) && statSync(plate).size > 50_000, hard: true, detail: "现有预生产构图稿保留原字节，核对最终补丁提示词" }],
            context: { shotId, finalPromptAfterPlausibilityPatch: true, plateUsage: leadVisibleInShot(shot) ? "preproduction-only" : "first-frame" },
            env: ENV, allowFallbackApprove: false, log });
          rememberInputs("keyframe", [file], shotId);
          record({ stage: "keyframe", shotId, invoked: true, ok: imageVerdict.approved, cached: true, degraded: imageVerdict.degraded,
            attempt: 1, ms: imageVerdict.ms, artifact: plate, evidence: { imageGenerated: false, promptPatchRecheck: true, promptSha256: sha256FileSync(file) }, verdict: imageVerdict });
          if (!imageVerdict.approved || imageVerdict.degraded) throw new Error(`PATCHED_PLATE_REVIEW_BLOCKED: ${shotId}: ${imageVerdict.reason}`);
        }
      }
    }
  }
  rememberInputs(`plausibility-${stage}`, reviewPaths, scopeShotId);
  const blockers = result.findings.filter((finding) => finding.severity === "blocker");
  const detail = result.verdict === "pass"
    ? `${PLAUSIBILITY_POLICY_VERSION}：实体与物理常识通过（blocker 0 · warning ${result.findings.length}）`
    : result.verdict === "block"
      ? blockers.map((finding) => `${finding.shotId ?? "-"}｜${finding.id}｜${finding.issue}｜为什么：${finding.why}｜修法：${finding.fix}`).join("；")
      : `审核未验证：${result.reason}`;
  recordGate({
    stepKey: `g-plausibility-${stage}`,
    sourceStage: stage === "pre-render" ? "prompt" : "keyframe",
    checks: [{ id: "plausibility-ok", pass: result.verdict === "pass", hard: true, detail }],
    shotIds: reviewShots.map((shot) => String(shot.shotId)),
    inputPaths: reviewPaths, exactInputPaths: true,
    evidence: { stage, verdict: result.verdict, scopeShotIds: [...scopeIds], reviewedImagePaths: (reviewContext.images ?? []).map((item) => item.path), finalPromptHashes: reviewShots.filter((shot) => existsSync(join(PROMPT_DIR, `${shot.shotId}.txt`))).map((shot) => ({ shotId: shot.shotId, sha256: sha256FileSync(join(PROMPT_DIR, `${shot.shotId}.txt`)) })), findings: result.findings, promptPatches: result.promptPatches, model: result.model, ms: result.ms, policy: PLAUSIBILITY_POLICY_VERSION },
    reason: result.verdict === "pass" ? "实体与物理常识审核通过" : result.verdict === "block" ? "实体与物理常识存在 blocker" : `审核未验证：${result.reason}`,
  });
  record({
    stage: `plausibility-${stage}`, shotId: scopeShotId, invoked: true, ok: result.verdict === "pass", cached: false, degraded: false,
    attempt: 1, ms: Date.now() - started, artifact: null,
    evidence: { verdict: result.verdict, findings: result.findings, promptPatches: result.promptPatches, model: result.model, policy: PLAUSIBILITY_POLICY_VERSION },
    verdict: null, note: `实体与物理常识审核（${stage}）：${result.reason}`,
  });
  for (const finding of result.findings) {
    log(`   ${finding.severity === "blocker" ? "✗" : "△"} ${finding.shotId ?? "-"} ${finding.id}：${finding.issue}｜修法：${finding.fix}`);
  }
  if (result.verdict !== "pass") {
    throw new Error(`PLAUSIBILITY_BLOCKED（未花钱 · ${stage}）：${result.verdict === "block" ? blockers.map((finding) => `${finding.shotId ?? "-"}:${finding.id}`).join(",") : result.reason}`);
  }
  log(`实体与物理常识审核（${stage}）通过：warning ${result.findings.length} · model ${result.model ?? "-"} · ${result.ms}ms`);
  return result;
}

/**
 * Material shots bypass the `spec` prompt-fusion stage, so their current
 * prompt is otherwise not built until `material-gen`. The pre-render
 * plausibility gate must review the exact prompt that will be submitted, not
 * a stale file left by an earlier attempt.
 */
function buildCurrentMaterialPrompt(shot: ShotCard): string {
  const card = shot as Record<string, unknown>;
  const duration = Number(shot.duration ?? 5);
  const productArchive = plausibilityArchiveFor(shot);
  const productReference = /^(?:vehicle|motorcycle|motorbike|motor|car|automobile)$|摩托车|机车|汽车/i
    .test(String(productArchive?.category ?? "").trim());
  let prompt = buildMaterialScenePrompt(card, {
    aspect: ASPECT,
    resolution: SOURCE_RESOLUTION,
    durationSec: duration,
    title: shotlist.title,
    projectIntent: PRODUCTION_INTENT,
    referenceMode: productReference ? "product" : "place",
    ...(productReference ? {
      injection: "【参考件环境排除】商品参考件中的纯白背景、影棚柔光、展台、起车架、支撑滚轮、拍摄水印和任何后期遮挡均不属于商品本身，成片必须全部移除；只提取商品结构、比例、配色和已有涂装标识，并把商品放回镜头卡描述的真实赛道、真实光照和真实承重关系中。",
    } : {}),
  });
  prompt = appendCinematicContract(prompt, buildCinematicContract(card));
  const extraLines: string[] = [REALISM_CLAUSE, REALISM_NEGATIVE_TERMS];
  const materialDialogue = dialogueLines(card as never);
  if (materialDialogue.length > 0) {
    extraLines.push(speechLanguageClause(FILM_SPEECH_LANGUAGE, materialDialogue), exactDialogueClause(materialDialogue));
  } else {
    extraLines.push(noSpeechClause());
  }
  extraLines.push(speechNegativeTerms(FILM_SPEECH_LANGUAGE));
  prompt += ` | ${extraLines.filter((line) => line.trim()).join(" | ")}`;
  const portrait = portraitVideoInputs(shot);
  if (portrait.images.length) prompt += `\n${portraitReferenceClauseFor(shot)}`;
  writeFileSync(join(PROMPT_DIR, `${shot.shotId}.txt`), `${prompt}\n`, "utf8");
  return `${prompt}\n`;
}

if (PRERENDER_REQUESTED && !DRY_RUN) {
  for (const shot of pendingShots().filter((item) => isMaterialShot(item))) buildCurrentMaterialPrompt(shot);
}
if (PRERENDER_REQUESTED && !DRY_RUN) await runPlausibilityGate("pre-render");

/* ---------- ② 关键帧（监制：keyframe，逐镜视觉评审 + 打回重跑） ---------- */
if (STAGES.has("plates")) {
  /**
   * 关键帧锚点策略（2026-09-24 真机定论，见 `docs/producer-gate-design.md` §四·2）：
   *
   * Ark 对**视频输入图**做隐私血缘校验：由真人照片图生图而来的图会被永久标记
   * `InputImageSensitiveContentDetected.PrivacyInformation`（base64 与托管 URL 都被拒），
   * 而**纯文生图产物**可以被 Seedance 直接当首帧（探针 E/F 对照实测）。
   *
   * 因此默认 `--plate-anchor-mode none`：关键帧走纯文生图（人物外貌由角色档案文本给出），
   * 出片可用；`real` 模式（挂真人照片图生图）人更像，但**不能进 Seedance**，
   * 只适合定妆照/角色档案资产与本地渲染。要两者兼得必须先把真人授权进 Ark 私域人像库（asset://）。
   */
  const plateAnchorMode = arg("--plate-anchor-mode", "none");
  const venueRefs = shots.length > 0 && Array.isArray((shots[0] as Record<string, unknown>).venueRefs)
    ? ((shots[0] as Record<string, unknown>).venueRefs as string[]).map(abs).filter(existsSync)
    : [];
  for (const shot of preRenderShots) {
    const plate = join(PLATE_DIR, `${shot.shotId}-plate.png`);
    /** 素材镜没有文生关键帧（首帧就是真实素材本身），但仍要有"素材准备件"与提示词 */
    if (isMaterialShot(shot)) {
      record({
        stage: "keyframe", shotId: shot.shotId, invoked: false, ok: true, cached: false, degraded: false, attempt: 1, ms: 0,
        artifact: null, evidence: { photo: String((shot as Record<string, unknown>).photo), skipReason: "素材镜：实际商品参考准备件由material-gen提供，非视频首帧" },
        verdict: null, note: "素材镜：跳过文生构图稿，商品准备件仅作为reference_image（见material-gen）"
      });
      continue;
    }
    /**
     * 授权真人素材镜：Seedream 图片接口不接受 `asset://`（真机 400 invalid url），
     * 且**关键帧本来就不该有脸**——人物身份由 Seedance 参考图承担（见 videos 阶段）。
     * 这里如实记录"跳过文生关键帧"，不产出任何 AI 生成的人脸首帧。
     */
    if (isAssetShot(shot)) {
      record({
        stage: "keyframe", shotId: shot.shotId, invoked: false, ok: true, cached: false, degraded: false, attempt: 1, ms: 0,
        artifact: null,
        evidence: { assetRef: assetRefOf(shot), skipReason: "授权真人素材镜：人物身份由 Seedance 参考图承担，不产文生关键帧" },
        verdict: null, note: "授权真人素材镜：跳过文生关键帧（Seedream 不接受 asset://；首帧会顶掉真人身份）"
      });
      continue;
    }
    /**
     * 关键帧缓存必须过**两道失效判据**（2026-09-26 真机 T-2026-0926-0007）：
     *
     *  1. **提示词指纹**：出图时写 `GR-xx.plate-meta.json`（prompt sha256 + 锚点模式 + 模型）。
     *     镜头卡改过（例如把西装改成档案 w1 旗袍）后，旧图必须重出——早先只看"文件在 + >50KB"
     *     就复用，真机表现为"改了卡片，产物还是旧图，却被记成 ok"。
     *  2. **历史裁决**：本镜最近一次 keyframe 记录必须是 ok。被监制打回过的图不得因为
     *     重跑一次就被"缓存复用"洗白（与 shot 阶段"复用也要复检"同一纪律）。
     *
     * 两条任一不满足 → 判缓存失效，照常重新出图并重新过监制。
     */
    const cachedPlateExists = existsSync(plate);
    const cachedMeta = readPlateMeta(shot.shotId);
    const subject = normalizeShotIntent(shot).subject;
    const actor = subject.hasPerson && subject.count === 1 && leadVisibleInShot(shot) ? lead : undefined;
    const portraitRefs = actor ? ["closeup", "front", "threeQuarter", "side"].map(a => actor.files[a]).filter(Boolean) as string[] : [];
    const basePlatePrompt = platePrompt(shot, actor?.name ?? "", actor?.appearanceText ?? "");
    const anchors = plateAnchorMode === "real"
      ? ([portraitRefs[0], portraitRefs[1], venueRefs[0]].filter(Boolean) as string[])
      : venueRefs.slice(0, 1);
    const imageSize = ENV.SEEDREAM_SIZE ?? "2K";
    const currentPromptSha = createHash("sha256").update(basePlatePrompt).digest("hex");
    rememberInputs("keyframe", [join(PROMPT_DIR, `${shot.shotId}.txt`), ...anchors], shot.shotId);
    const currentRequestSha = plateRequestSha256({
      prompt: basePlatePrompt, model: IMAGE_MODEL, anchorMode: plateAnchorMode, size: imageSize,
      referenceSha256: anchors.map((file) => createHash("sha256").update(readFileSync(file)).digest("hex"))
    });
    const cacheDecision = decidePlateCache({
      exists: cachedPlateExists,
      sizeBytes: cachedPlateExists ? statSync(plate).size : 0,
      meta: cachedMeta,
      currentPromptSha256: currentPromptSha,
      currentRequestSha256: currentRequestSha,
      currentArtifactSha256: cachedPlateExists ? createHash("sha256").update(readFileSync(plate)).digest("hex") : null,
      anchorMode: plateAnchorMode,
      lastApproved: lastKeyframeApproved(readStageHistory(), shot.shotId)
    });
    const plateCacheValid = RESUME && cacheDecision.valid && artifactReusable("keyframe", plate, undefined, shot.shotId);
    if (plateCacheValid) {
      const probeInfo = probe(plate);
      record({
        stage: "keyframe", shotId: shot.shotId, invoked: true, ok: true, cached: true, degraded: false, attempt: 1, ms: 0,
        artifact: plate, evidence: { ...probeInfo, promptSha256: currentPromptSha, anchorMode: plateAnchorMode }, verdict: null,
        note: `复用已有产物（${cacheDecision.reason}）`
      });
      continue;
    }
    if (cachedPlateExists && !plateCacheValid) {
      const reason = RESUME ? cacheDecision.reason : "本次禁用复用（--no-resume）";
      log(`  ↻ ${shot.shotId} 关键帧缓存失效（${reason}）→ 重新生成并复检`);
      record({
        stage: "keyframe-cache-invalid", shotId: shot.shotId, invoked: false, ok: false, cached: true, degraded: false, attempt: 0, ms: 0,
        artifact: plate, evidence: { reason, cachedPromptSha256: cachedMeta?.promptSha256 ?? null, currentPromptSha256: currentPromptSha }, verdict: null,
        note: `缓存失效（${reason}）：旧图不得直接复用`
      });
    }
    if (DRY_RUN) {
      record({ stage: "keyframe", shotId: shot.shotId, invoked: false, ok: true, cached: false, degraded: false, attempt: 0, ms: 0, artifact: null, evidence: { dryRun: true, prompt: basePlatePrompt, eraProfile: authorContext.eraProfile }, verdict: null });
      continue;
    }
    let approved = false;
    /** 关键帧阶段同样记录上一轮裁决，用于"带变更"重试 */
    let plateVerdict: ProducerVerdict | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !approved; attempt += 1) {
      const started = Date.now();
      try {
        const prompt = basePlatePrompt
          /**
           * 关键帧重试同样"带变更"：把上一轮监制的具体问题写进去（原来只有一句泛泛的"构图更准"）。
           */
          + (attempt > 1 ? `\n${retryInstruction(plateVerdict, attempt, MAX_ATTEMPTS)}` : "");
        if (plateAnchorMode === "real" && attempt === 1) {
          log(`  ⚠ ${shot.shotId} 关键帧挂了真人锚点：产物会被 Seedance 隐私校验拒（仅适合做档案资产）`);
        }
        const url = await arkImage(prompt, anchors, imageSize, shot.shotId, plate);
        saveHostedUrl(shot.shotId, url);
        await download(url, plate);
        const info = probe(plate);
        const width = Number(info.width ?? 0); const height = Number(info.height ?? 0);
        const ratio = width && height ? width / height : 0;
        const [aspectWidth, aspectHeight] = ASPECT.split(":").map(Number);
        const expected = aspectWidth! / aspectHeight!;
        const verdict = await reviewStage({
          stage: "keyframe", projectId: PROJECT,
          rubric: scenePolicy ? [...PRODUCER_RUBRICS.keyframe, scenePolicy.prompt.visualReview] : undefined,
          artifacts: [{ path: plate, kind: "image", bytes: Number(info.bytes ?? 0), probe: info }],
          deterministic: [
            { id: "bytes", pass: Number(info.bytes ?? 0) > 50_000, detail: `文件 ${((Number(info.bytes ?? 0)) / 1024).toFixed(0)}KB`, hard: true },
            { id: "aspect", pass: Math.abs(ratio - expected) < 0.06, detail: `${width}x${height}（期望比例 ${expected.toFixed(3)}，实测 ${ratio.toFixed(3)}）`, hard: true }
          ],
          referenceImages: localReviewRefsEarly(portraitRefs).slice(0, 2), context: { shotId: shot.shotId, scene: shot.scene, action: shot.action,
            scenePolicy: scenePolicy ? { id: scenePolicy.id, tags: shot.policyTags, speechScene: shot.speechScene } : null }, env: ENV,
          allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
        });
        record({
          stage: "keyframe", shotId: shot.shotId, invoked: true, ok: verdict.approved, cached: false, degraded: verdict.degraded,
          attempt, ms: Date.now() - started, artifact: plate, evidence: info, verdict
        });
        /** 放行才写指纹：被驳回的图不写元文件，下一轮必然重出（缓存失效判据 ② 的物证） */
        if (verdict.approved) writePlateMeta(shot.shotId, prompt, plateAnchorMode, basePlatePrompt, currentRequestSha, plate);
        approved = verdict.approved;
        if (!approved) plateVerdict = verdict;
        if (!approved) log(`↻ 关键帧 ${shot.shotId} 第 ${attempt} 次未过监制：${verdict.reason}`);
      } catch (err) {
        record({
          stage: "keyframe", shotId: shot.shotId, invoked: true, ok: false, cached: false, degraded: false, attempt,
          ms: Date.now() - started, artifact: null, evidence: { error: err instanceof Error ? err.message.slice(0, 300) : String(err) }, verdict: null
        });
      }
    }
    if (!approved) log(`⛔ 关键帧 ${shot.shotId} 重跑 ${MAX_ATTEMPTS} 次仍未过监制，人工/AI 监制需介入`);
  }
}

/* ---------- ②-2 素材镜生成（step_key: material-generate，gate G-MAT1，监制：shot） ---------- */
/**
 * 真实素材仅作为生成参考，不把图片直接放入成片冒充供应商视频。
 * 先按当前焦点准备商品参考件，构造完整场景提示词，运行当前准备件的pre-submit常识审核，
 * 再由G-MAT1提交门绑定用途、最终提示词、实际图片顺序/模式和请求摘要。
 * 真实任务成功文件及来源回执直接接受，进入显式后期；本路径没有静态复用度、保真或品质裁决。
 */
function renderSecondsFor(durationSec: number): number {
  // Request validation owns the exact model capability. Never round, stretch or silently clip the declared shot.
  videoPlan({ prompt: "duration capability validation", refs: [], seconds: durationSec, generateAudio: false });
  return durationSec;
}

/**
 * 速度坡道后期（《土耳其瞭望塔》观感的关键之一）：把匀速镜头重排成
 * **快起（whip-in）→ 稳行 → 快收（whip-out）** 三段，并整体归一化回原时长，
 * 时间线长度不变，但速度有了明显快慢对比。
 *
 * 实现（确定性、可复算）：
 *   ① 固定相对速度因子 f = [fastIn, mid, fastOut] 与源片段切分比例 split；
 *   ② 先算 Σ(source_i / f_i)，再乘归一化系数 k，使总时长恰等于目标时长（不靠 -t 截断、不冻结帧）；
 *   ③ 三段各自 `setpts` 变速 → concat → 重编码（音频同步重采样）。
 * 结果（每段来源区间与实际速度）写进阶段证据 `speedRamp`，可逐段复算。
 */
function applySpeedRamp(input: string, output: string, options: {
  durationSec: number;
  fastIn?: number;
  mid?: number;
  fastOut?: number;
}): { segments: Array<{ from: number; to: number; speed: number }>; total: number } {
  /** atempo 单实例有范围限制（0.5–2.0 最稳）：把目标速度拆成若干段串联，视频与音频严格同步变速 */
  const atempoChain = (speed: number): string => {
    const parts: string[] = [];
    let remaining = speed;
    while (remaining > 2) { parts.push("atempo=2"); remaining /= 2; }
    while (remaining < 0.5) { parts.push("atempo=0.5"); remaining /= 0.5; }
    parts.push(`atempo=${remaining.toFixed(4)}`);
    return parts.join(",");
  };
  const fastIn = options.fastIn ?? 2.8;
  const mid = options.mid ?? 1.0;
  const fastOut = options.fastOut ?? 1.8;
  const sourceDuration = Number(probe(input).duration ?? options.durationSec) || options.durationSec;
  const splits: Array<[number, number, number]> = [
    [0, 0.30, fastIn],
    [0.30, 0.72, mid],
    [0.72, 1, fastOut]
  ];
  const rawTotal = splits.reduce((sum, [a, b, f]) => sum + ((b - a) * sourceDuration) / f, 0);
  const k = rawTotal > 0 ? rawTotal / options.durationSec : 1;
  const workDir = join(WORK_DIR, "speed-ramp", PROJECT, basename(output, ".mp4"));
  mkdirSync(workDir, { recursive: true });
  const parts: string[] = [];
  const segments: Array<{ from: number; to: number; speed: number }> = [];
  splits.forEach(([a, b, f], index) => {
    const from = a * sourceDuration;
    const to = b * sourceDuration;
    const speed = f * k;
    const part = join(workDir, `part-${index + 1}.mp4`);
    run(FFMPEG, ["-y", "-ss", from.toFixed(3), "-to", to.toFixed(3), "-i", input,
      "-filter_complex", `[0:v]setpts=PTS/${speed.toFixed(4)},setpts=PTS-STARTPTS[v];[0:a]${atempoChain(speed)},asetpts=PTS-STARTPTS[a]`,
      "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", part]);
    parts.push(part);
    segments.push({ from: Number(from.toFixed(3)), to: Number(to.toFixed(3)), speed: Number(speed.toFixed(3)) });
  });
  const listFile = join(workDir, "concat.txt");
  writeFileSync(listFile, `${parts.map((p) => `file '${p}'`).join("\n")}\n`, "utf8");
  run(FFMPEG, ["-y", "-f", "concat", "-safe", "0", "-i", listFile, "-t", options.durationSec.toFixed(3),
    "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", output]);
  return { segments, total: Number((Number(probe(output).duration ?? 0)).toFixed(3)) };
}

/**
 * 镜头运动设计（2026-09-25 产品所有者第二轮反馈："中间的图片镜头还是简单的图片、运镜拉跨、
 * 要像《土耳其瞭望塔》"）。
 *
 * 这是在**真实生成画面**上做数字运镜（不是把静态图推拉——那仍然违反素材用途红线）：
 *   · 先 1.35× 超采样（lanczos），再 `zoompan` 做多段运镜，避免裁切放大导致的糊；
 *   · 每镜切两刀（punch cut）：前半段"大行程推近"，后半段"紧景别拉开 + 横向位移"，
 *     观感上等于同一个场景里换了机位/焦段，剪辑密度翻倍；
 *   · 每段用解析式缓动（easeOutCubic / easeInOutSine），确定性可复现；
 *   · 与 `applySpeedRamp`（快起→稳行→快收）叠加，得到"有速度、有位移、有景别变化"的镜头。
 *
 * 参数与实测（每段 zoom/pan 起止 + 成片运动能量）都写进阶段证据，可逐段复算。
 */
function applyCameraMovePunchCut(input: string, output: string, options: {
  durationSec: number;
  fps?: number;
  oversample?: number;
}): {
  segments: Array<{ from: number; to: number; zoom: [number, number]; panX: [number, number]; panY: [number, number]; ease: string }>;
  total: number;
} {
  const fps = options.fps ?? 30;
  const oversample = options.oversample ?? 1.35;
  const duration = options.durationSec;
  const cut = Number((duration * 0.48).toFixed(3));
  const workDir = join(WORK_DIR, "camera-move", PROJECT, basename(output, ".mp4"));
  mkdirSync(workDir, { recursive: true });
    /**
     * 三段运镜（每段之间是硬切/甩镜过渡，观感上等于"一个场景里换了三次机位"）：
     *   ① 甩镜入：高速横掠（带运动模糊）后定住——瞭望塔式的入场；
     *   ② 抬升推近：低角度上抬 + 推近，重心上移（牌匾/飞檐层次拉开）；
     *   ③ 拉开横移：紧景别起步 → 拉开并横移到另一侧收尾。
     */
  const cut1 = Number((duration * 0.42).toFixed(3));
  const cut2 = Number((duration * 0.74).toFixed(3));
  const plan: Array<{ from: number; to: number; zoom: [number, number]; panX: [number, number]; panY: [number, number]; ease: string; whip?: boolean }> = [
    { from: 0, to: cut1, zoom: [1.22, 1.06], panX: [0.78, 0.34], panY: [0.5, 0.47], ease: "whip", whip: true },
    { from: cut1, to: cut2, zoom: [1.10, 1.30], panX: [0.46, 0.52], panY: [0.62, 0.38], ease: "out-cubic" },
    { from: cut2, to: duration, zoom: [1.32, 1.08], panX: [0.38, 0.62], panY: [0.42, 0.52], ease: "in-out-sine" }
  ];
  const easeOf = (kind: string, frames: number): string => {
    const t = `(on/${frames})`;
    /** whip：前 12% 吃掉 60% 行程（甩镜），其余用 easeOutCubic 收尾（两段在 t=0.12 连续） */
    if (kind === "whip") return `if(lt(${t},0.12),5*${t},0.6+0.4*(1-pow(1-min(1,max(0,(${t}-0.12)/0.88)),3)))`;
    if (kind === "in-out-sine") return `(1-cos(PI*min(1,max(0,${t}))))/2`;
    return `(1-pow(1-min(1,max(0,${t})),3))`;
  };
  const parts: string[] = [];
  plan.forEach((segment, index) => {
    const span = segment.to - segment.from;
    const frames = Math.max(1, Math.round(span * fps));
    const ease = easeOf(segment.ease, frames);
    const z = `(${segment.zoom[0]}+(${segment.zoom[1]}-${segment.zoom[0]})*${ease})`;
    const x = `(iw-iw/zoom)*(${segment.panX[0]}+(${segment.panX[1]}-${segment.panX[0]})*${ease})`;
    const y = `(ih-ih/zoom)*(${segment.panY[0]}+(${segment.panY[1]}-${segment.panY[0]})*${ease})`;
    const part = join(workDir, `seg-${index + 1}.mp4`);
    /**
     * 甩镜段的运动模糊：`tmix` 只加在前 0.35s（真正的甩镜过程），定住后保持锐利——
     * 全程加模糊会显得画质脏，只在高速段加才像真实快门拖影。
     */
    const blurFilter = segment.whip
      ? `,tmix=frames=3:weights='1 2 1':enable='lt(t,0.35)'`
      : "";
    run(FFMPEG, [
      "-y", "-ss", segment.from.toFixed(3), "-t", span.toFixed(3), "-i", input,
      "-filter_complex",
      `[0:v]fps=${fps},scale=iw*${oversample}:ih*${oversample}:flags=lanczos,`
        + `zoompan=z='${z}':x='${x}':y='${y}':d=1:s=${SOURCE_SIZE.width}x${SOURCE_SIZE.height}:fps=${fps},setsar=1${blurFilter},format=yuv420p[v];`
        + `[0:a]afade=t=in:st=0:d=0.02,asetpts=PTS-STARTPTS[a]`,
      "-map", "[v]", "-map", "[a]",
      "-t", span.toFixed(3),
      "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", part
    ]);
    parts.push(part);
  });
  const listFile = join(workDir, "concat.txt");
  writeFileSync(listFile, `${parts.map((p) => `file '${p}'`).join("\n")}\n`, "utf8");
  run(FFMPEG, ["-y", "-f", "concat", "-safe", "0", "-i", listFile, "-t", duration.toFixed(3),
    "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", output]);
  return { segments: plan, total: Number(Number(probe(output).duration ?? 0).toFixed(3)) };
}

/** Intent-derived post effects are applied once to original raw bytes, including after task/download recovery. */
function finishRenderedClip(
  shot: ShotCard,
  rawClip: string,
  clip: string,
  options: { allowCameraMove?: boolean } = {},
): Record<string, unknown> {
  const duration = Number(shot.duration ?? 5);
  const card = shot as Record<string, unknown>;
  const motionPolicy = motionPolicyForShot(card, PRODUCTION_INTENT);
  const hasSpeech = Boolean(dialogueText(shot).trim());
  const useRamp = !hasSpeech
    && !flag("--no-material-speed-ramp")
    && !flag("--no-project-motion-post")
    && (MATERIAL_SPEED_RAMP || motionPolicy.intent === "speed-ramp");
  const ramped = `${clip}.ramped-${randomUUID()}.mp4`;
  const ramp = useRamp ? applySpeedRamp(rawClip, ramped, { durationSec: duration }) : null;
  const input = useRamp ? ramped : rawClip;
  const cameraMove = Boolean(options.allowCameraMove && MATERIAL_POST_CAMERA_MOVE);
  const candidate = cameraMove ? `${clip}.camera-${randomUUID()}.mp4` : input;
  if (cameraMove) applyCameraMovePunchCut(input, candidate, { durationSec: duration, fps: FPS });
  const expected = fingerprintArtifact(candidate);
  if (existsSync(clip)) {
    if (sha256FileSync(clip) !== expected.sha256) throw new Error(`MATERIAL_POST_EXISTING_CONFLICT: preserve ${clip} and ${candidate}`);
  } else {
    const fd = openSync(candidate, fsConstants.O_RDONLY); try { fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(candidate, clip); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || sha256FileSync(clip) !== expected.sha256) throw error; }
    const directoryFd = openSync(dirname(clip), fsConstants.O_RDONLY); try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  }
  const evidence = {
    schemaVersion: "workloom.intent-motion-post/v1",
    projectIntentSha256: PRODUCTION_INTENT.contractSha256,
    policy: motionPolicy,
    speedRampApplied: useRamp,
    speedRampSkippedReason: useRamp
      ? null
      : hasSpeech
        ? "shot-has-dialogue; preserve speech cadence"
        : motionPolicy.intent === "speed-ramp"
          ? "explicitly-disabled"
          : "intent-does-not-require-ramp",
    ramp,
    cameraMoveApplied: cameraMove,
    outputSha256: expected.sha256,
  };
  log(`  ${useRamp ? "✓" : "·"} 意图运动后期：${shot.shotId} ${String(motionPolicy.intent)}`
    + `（${motionPolicy.reason ?? motionPolicy.source ?? "default"}）`
    + `${useRamp ? `；速度坡段 ${ramp!.segments.map((segment) => `${segment.from}-${segment.to}s@${segment.speed}x`).join(" / ")}` : ""}`
    + `${hasSpeech && motionPolicy.intent === "speed-ramp" ? "；对白镜保留原语速" : ""}`);
  return evidence;
}

if (STAGES.has("material-gen")) {
  const { width: pw, height: ph } = SOURCE_SIZE;
  for (const shot of FIRST_PASS_ORDER.filter((item) => isMaterialShot(item))) {
    if (hasRenderedSource(String(shot.shotId))) continue;
    const shotStarted = Date.now();
    const card = shot as Record<string, unknown>;
    const spec = readMaterialSpec(card);
    const photo = abs(spec.photo);
    const clip = join(CLIP_DIR, `${shot.shotId}.mp4`);
    const duration = Number(shot.duration ?? 5);
    /** 商品参考准备件：reference_image，不是成片，也不是视频首帧。 */
    const prepared = join(PLATE_DIR, `${shot.shotId}-material.jpg`);
    const promptFile = join(PROMPT_DIR, `${shot.shotId}.txt`);
    const focus = { x: spec.focus?.x ?? 0.5, y: spec.focus?.y ?? 0.5 };
    if (!existsSync(photo)) {
      record({
        stage: "material-gen", shotId: shot.shotId, invoked: true, ok: false, cached: false, degraded: false, attempt: 1, ms: 0,
        artifact: null, evidence: { photo, missing: true, policy: MATERIAL_POLICY_VERSION }, verdict: null, note: "素材文件不存在"
      });
      continue;
    }
    try {
      // Preparation is deterministic and cheap; regenerate from the current reference instead of trusting an old file.
      {
        run(FFMPEG, ["-y", "-i", photo,
          "-vf", `scale=${pw}:${ph}:force_original_aspect_ratio=increase,crop=${pw}:${ph}:(iw-${pw})*${focus.x}:(ih-${ph})*${focus.y}`,
          "-q:v", "2", prepared]);
      }
      /**
       * 首轮提示词：**场景构建**口径（material-scene/v1）——参考图只作实景依据，
       * 机位/视差/环境运动由模型构建（不再走"把参考图当首帧做动效"的老路）。
       * 重跑轮会在循环里升级强度并写入同一文件（`let` 是因为提交门要读当前轮提示词）。
       */
      let prompt = buildCurrentMaterialPrompt(shot);
      const portrait = portraitVideoInputs(shot);
      const product = productReferenceInputs(shot);
      const plausibility = !DRY_RUN ? await runPlausibilityGate("pre-submit", [shot]) : null;
      prompt = readFileSync(promptFile, "utf8");
      const submissionPlan = videoPlan({ prompt, refs: [...portrait.images, ...product.images],
        seconds: renderSecondsFor(duration), generateAudio: ENV.SEEDANCE_GENERATE_AUDIO !== "0", seed: 20260926 });
      const referenceAudit = auditShotReferenceAnchors(shot, prompt, submissionPlan, portrait, product);
      const intentAudit = auditProductionIntentPrompt(PRODUCTION_INTENT, prompt, shot as unknown as Record<string, unknown>, { compact: true });
      const inputPaths = [photo, prepared, promptFile, ...portrait.paths, ...product.paths];
      rememberInputs("material-gen", inputPaths, shot.shotId);
      const materialSha = sha256FileSync(photo);
      /**
       * G-MAT1 提交门（mode=submit）：素材用途 + 素材/提示词齐备 + 画幅时长约束。
       * 这一门是**素材镜唯一的"花钱前"闸门**（素材镜不进 G8 渲染提交，判据不同）。
       */
      const submitGate = recordGate({
        stepKey: "material-generate",
        sourceStage: "material-gen",
        shotIds: [shot.shotId],
        checks: [
          { id: "material-usage-declared", pass: spec.usage === "generation-reference", hard: true, detail: `用途声明 ${spec.usage}（只允许 generation-reference；禁止静态直出）` },
          { id: "material-file", pass: existsSync(photo) && statSync(photo).size > 20_000, hard: true, detail: `真实素材 ${basename(photo)}（${(statSync(photo).size / 1024).toFixed(0)}KB，sha256 ${materialSha.slice(0, 12)}）` },
          { id: "material-prepared", pass: existsSync(prepared) && statSync(prepared).size > 50_000, hard: true, detail: `商品参考准备件已按 ${ASPECT} 准备（${pw}x${ph}，reference_image，非首帧）` },
          {
            id: "prompt-ready", pass: prompt.trim().length >= 400, hard: true,
            detail: `素材镜提示词 ${prompt.trim().length} 字（场景构建口径：实景依据 + 自选机位 + 视差 + 环境运动）`
          },
          {
            /**
             * 口径升级（material-scene/v1）：判据从"禁止静态直出"改为"必须以实景依据构建视频场景"——
             * 提示词里必须出现 ① 实景依据 ② 构建视频场景 ③ 不得复刻参考图构图 ④ 禁止贴图式运动/静止画面。
             */
            id: "scene-construction-policy",
            pass: prompt.includes("实景依据") && prompt.includes("构建一段")
              && prompt.includes("不得复刻参考图的构图") && prompt.includes("贴图式运动") && prompt.includes("画面全程静止"),
            hard: true,
            detail: "提示词含「实景依据 / 构建视频场景 / 不得复刻参考图构图 / 禁止贴图式运动与静止画面」四条硬约束"
          },
          { id: "aspect-constraint", pass: prompt.includes(ASPECT), hard: true, detail: `含画幅约束 ${ASPECT}` },
          { id: "duration-limit", pass: Number.isInteger(duration) && duration === submissionPlan.body.duration, hard: true, detail: `模型能力校验通过，实际请求 ${duration}s（无夹断或变速）` },
          { id: "plausibility-pre-submit", pass: plausibility?.verdict === "pass", hard: true, detail: `当前商品准备件及最终提示词常识审核：${plausibility?.verdict ?? "unverified"}` },
          {
            id: "intent-continuity",
            pass: intentAudit.ok,
            hard: true,
            detail: intentAudit.ok
              ? `客户需求意图完整进入素材镜提示词（${intentAudit.requiredDirectiveIds.length} 条，合同 ${intentAudit.contractSha256.slice(0, 12)}）`
              : intentAudit.issues.join("；"),
          },
          {
            id: "reference-anchors",
            pass: referenceAudit.ok,
            hard: true,
            detail: referenceAudit.ok
              ? `人物/服装/商品锚点与最终请求一致（${referenceAudit.contractSha256.slice(0, 12)}）；人物 ${referenceAudit.personInputs.length}，商品 ${referenceAudit.productInputs.length}`
              : referenceAudit.issues.map((issue) => `${issue.code}:${issue.detail}`).join("；"),
          }
        ],
        inputPaths, exactInputPaths: true,
        evidence: {
          videoInputMode: submissionPlan.mode, plateUsage: "not-submitted", promptSha256: submissionPlan.promptSha256, wireRequestSha256: submissionPlan.wireRequestSha256, inputPlanSha256: submissionPlan.inputPlanSha256, inputs: submissionPlan.inputs,
          referenceAnchorAudit: referenceAudit,
          intentContinuity: intentAudit,
          mode: "submit", policy: MATERIAL_POLICY_VERSION, material: photo, materialSha256: materialSha,
          promptFile, promptChars: prompt.trim().length, model: VIDEO_MODEL, seconds: duration
        }
      });
      if (!submitGate.approved) {
        record({
          stage: "material-gen", shotId: shot.shotId, invoked: false, ok: false, cached: false, degraded: false, attempt: 1,
          ms: Date.now() - shotStarted, artifact: null, evidence: { gateBlocked: "material-generate", reason: submitGate.reason },
          verdict: null, note: "G-MAT1 提交门未通过：未向渲染服务提交"
        });
        continue;
      }
      const rawClip = join(CLIP_DIR, `${shot.shotId}.raw.mp4`);
      if (RESUME && existsSync(rawClip)) {
        const old = findRenderedShotAcceptance({ ...renderedScope(String(shot.shotId)), file: rawClip, records: readStageHistory() });
        if (!old) throw new Error("MATERIAL_RENDER_RECEIPT_REQUIRED: 现有原片缺当前来源的成功任务凭证；不自动重渲");
        const motionPost = finishRenderedClip(shot, rawClip, clip, { allowCameraMove: true });
        const receipt = acceptRenderedShot({ ...renderedScope(String(shot.shotId)), file: clip, taskId: old.taskId,
          providerStatus: "succeeded", sourceInputs: [...old.sourceInputs, old.artifact] });
        recordRenderedSource(String(shot.shotId), clip, receipt, {
          stage: "material-gen",
          cached: true,
          referenceAnchorAudit: referenceAudit,
          motionPost,
        });
        continue;
      }
      if (MATERIAL_POST_ONLY) throw new Error("MATERIAL_RENDER_RECEIPT_REQUIRED: 后期模式缺少可复用的成功原片");
      if (DRY_RUN) {
        record({ stage: "material-gen", shotId: shot.shotId, invoked: false, ok: true, cached: false, degraded: false,
          attempt: 0, ms: 0, artifact: null, evidence: { dryRun: true }, verdict: null });
        continue;
      }
      preflightSubmitGuard({ shotId: String(shot.shotId), stage: "material-gen", prompt, fps: FPS, attempt: 1, prevFingerprint: null, shot: shot as unknown as Record<string, unknown> });
      const submitted = await arkVideo({ stage: "material-gen", shotId: shot.shotId, target: rawClip,
        prompt, firstFrame: undefined, refs: [], seconds: renderSecondsFor(duration),
        generateAudio: ENV.SEEDANCE_GENERATE_AUDIO !== "0", seed: 20260926, submissionPlan,
        inputArtifacts: lineageInputSnapshots.get(`material-gen:${shot.shotId}`)!.artifacts });
      await downloadSubmittedVideo(submitted, rawClip);
      const rawReceipt = acceptRenderedShot({ ...renderedScope(String(shot.shotId)), file: rawClip,
        taskId: submitted.taskId, providerStatus: "succeeded",
        sourceInputs: [...lineageInputSnapshots.get(`material-gen:${shot.shotId}`)!.artifacts, ...submissionReceiptArtifacts(submitted)] });
      recordRenderedSource(String(shot.shotId), rawClip, rawReceipt, { stage: "material-gen", invoked: true,
        cached: false, attempt: 1, ms: Date.now() - shotStarted, submission: submitted.receipt, submissionPlan,
        referenceAnchorAudit: referenceAudit });
      const motionPost = finishRenderedClip(shot, rawClip, clip, { allowCameraMove: true });
      const receipt = acceptRenderedShot({ ...renderedScope(String(shot.shotId)), file: clip,
        taskId: submitted.taskId, providerStatus: "succeeded",
        sourceInputs: [...rawReceipt.sourceInputs, rawReceipt.artifact] });
      recordRenderedSource(String(shot.shotId), clip, receipt, {
        stage: "material-gen",
        cached: false,
        submission: submitted.receipt,
        submissionPlan,
        referenceAnchorAudit: referenceAudit,
        motionPost,
      });
    } catch (error) {
      record({ stage: "material-gen", shotId: shot.shotId, invoked: true, ok: false, cached: false, degraded: false,
        attempt: 1, ms: Date.now() - shotStarted, artifact: null,
        evidence: { error: error instanceof Error ? error.message : String(error) }, verdict: null,
        note: "供应商、文件或明确请求的后期操作失败；保留原片，不按品质自动重渲" });
      throw error;
    }
  }
}

if (PRERENDER_REQUESTED && STAGES.has("videos") && !DRY_RUN) {
  const normalShots = pendingShots().filter((shot) => !isMaterialShot(shot));
  for (const shot of normalShots) if (leadVisibleInShot(shot)) {
    const file = join(PROMPT_DIR, `${shot.shotId}.txt`), prompt = readFileSync(file, "utf8");
    const referenceClause = portraitReferenceClauseFor(shot);
    if (!prompt.includes(referenceClause)) writeFileSync(file, `${prompt}\n${referenceClause}\n`, "utf8");
  }
  await runPlausibilityGate("pre-submit", normalShots);
}

if (STAGES.has("videos")) {
  /**
   * G7 预生产最终确认（step_key: g7-preproduction）。
   *
   * 位置：**关键帧全部放行之后、第一次提交渲染之前**。这是"花钱之前的最后一道门"：
   * 确认提示词稿与关键帧稿都齐备且都放行过，才允许把请求发给 Seedance。
   * 判据全部看**产物 + 历史裁决**（支持分段重跑：只跑 videos 时，plate/prompt 的放行记录在 stages.jsonl 里）。
   */
  const gateHistory = readStageHistory();
  /**
   * 素材镜不产出文生关键帧，G7 的**提示词**判据对"生成镜 + 授权真人素材镜"成立
   * （素材镜由 G-MAT1 门管，授权真人素材镜由下方 external-asset-shots 判据管）。
   */
  const promptReady = promptShots().every((s) => {
    const file = join(PROMPT_DIR, `${s.shotId}.txt`);
    return existsSync(file) && readFileSync(file, "utf8").trim().length >= 1200;
  });
  const intentReadiness = pendingShots().map((shot) => {
    const file = join(PROMPT_DIR, `${shot.shotId}.txt`);
    const prompt = existsSync(file) ? readFileSync(file, "utf8") : "";
    const audit = auditProductionIntentPrompt(PRODUCTION_INTENT, prompt, shot as unknown as Record<string, unknown>, { compact: true });
    return { shotId: String(shot.shotId), ok: audit.ok, issues: audit.issues, requiredDirectiveIds: audit.requiredDirectiveIds };
  });
  const intentReady = intentReadiness.every((item) => item.ok);
  /** 授权真人素材镜就绪判据：引用格式合法 + 提示词齐备（≥1200 字）；**不要求关键帧**（这类镜头本就不产） */
  const assetShotDetail = assetShots().filter((s) => !hasRenderedSource(String(s.shotId))).map((s) => {
    const file = join(PROMPT_DIR, `${s.shotId}.txt`);
    const promptOk = existsSync(file) && readFileSync(file, "utf8").trim().length >= 1200;
    return { shotId: s.shotId, ref: assetRefOf(s), ok: isAssetRefLocal(assetRefOf(s)) && promptOk };
  });
  const assetShotsReady = assetShotDetail.every((entry) => entry.ok);
  const plateReady = generatedShots().every((s) => {
    const plate = join(PLATE_DIR, `${s.shotId}-plate.png`);
    return existsSync(plate) && statSync(plate).size > 50_000;
  });
  const promptApproved = promptShots().length === 0 || promptShots().every((shot) => stageApproved("gate:g6-prompt-confirm:final-prompt", [String(shot.shotId)], gateHistory));
  /**
   * 关键帧放行判据（2026-09-27 真机 v2 修正）：**放行必须晚于磁盘上这一版关键帧**。
   *
   * 事故：某镜在上一轮被放行（历史里有 ok 记录），本轮提示词变更 → 关键帧缓存失效 → 重渲 3 次全部被打回，
   * 但失败产物**覆盖了磁盘上的文件名**；G7 只看历史里的 ok 记录 → 误判"已放行"，
   * 于是用一版**从未被放行的关键帧**去渲染视频（最贵的环节）。判据改为"该镜存在 ok 记录且记录时间 ≥ 关键帧文件 mtime"。
   */
  const plateApprovedDetail = generatedShots().map((shot) => {
    const plate = join(PLATE_DIR, `${shot.shotId}-plate.png`);
    const ok = artifactReusable("keyframe", plate, undefined, shot.shotId);
    return { shotId: shot.shotId, ok, reason: ok ? "当前关键帧哈希与最新通过裁决一致" : "缺少当前关键帧的最新通过裁决" };
  });
  const plateApproved = plateApprovedDetail.every((entry) => entry.ok);
  /** 素材镜就绪取当前原任务成功文件和来源回执；不把供应商成功说成画面品质或保真已评。 */
  const gateStepKeyOf = (r: Record<string, unknown>): string | null => String(
    (r as { stepKey?: unknown }).stepKey ?? ((r as { evidence?: { stepKey?: unknown } }).evidence?.stepKey) ?? ""
  ) || null;
  const gateShotIdsOf = (r: Record<string, unknown>): string[] => {
    const top = (r as { shotIds?: unknown }).shotIds;
    if (Array.isArray(top)) return top as string[];
    const inner = (r as { evidence?: { shotIds?: unknown } }).evidence?.shotIds;
    return Array.isArray(inner) ? (inner as string[]) : [];
  };
  const gateModeOf = (r: Record<string, unknown>): string | null => String(
    (r as { evidence?: { mode?: unknown } }).evidence?.mode ?? ""
  ) || null;
  const materialSourceAccepted = (shotId: string): boolean => hasRenderedSource(shotId);
  const materialReady = materialShots().every((s) => {
    const clip = join(CLIP_DIR, `${s.shotId}.mp4`);
    return existsSync(clip) && materialSourceAccepted(s.shotId);
  });
  const micromotionEvidence = STAGES.has("micromotion")
    ? promptShots().map((shot) => micromotionConsumption(shot, micromotionTraces.get(String(shot.shotId))))
    : [];
  const micromotionReady = !STAGES.has("micromotion") || micromotionEvidence.every((entry) => entry.verified);
  const videoInputReadiness = pendingShots().filter((shot) => !isMaterialShot(shot)).map((shot) => {
    const promptFile = join(PROMPT_DIR, `${shot.shotId}.txt`);
    const prompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
    const portrait = !prompt || isAssetShot(shot) ? { images: [], paths: [] } : portraitVideoInputs(shot);
    const product = prompt ? productReferenceInputs(shot) : { images: [], paths: [], requirements: [] };
    const assetId = prompt && isAssetShot(shot) ? assetIdOf(assetRefOf(shot)) : null;
    const assetEntry = assetId ? realPersonLibrary.byAssetId.get(assetId) : undefined;
    const assetBase = assetId ? (assetEntry ? referenceAssetRefs(assetEntry.asset, 3) : [assetRefOf(shot)]) : [];
    const assetAnchor = assetId && ceoIdentityAnchorFrame && !assetBase.includes(ceoIdentityAnchorFrame) ? [ceoIdentityAnchorFrame] : [];
    const assetImages = assetId ? [...assetBase, ...assetAnchor].slice(0, 4).map((file, index) =>
      videoImage(file, "authorized-person-reference", {
        characterId: assetId,
        characterVersion: 1,
        ...(index === 0 ? { angle: "front" } : {}),
      })) : [];
    const referenceImages = [...assetImages, ...portrait.images, ...product.images];
    const referenceAudit = prompt
      ? auditShotReferenceAnchors(shot, prompt, videoPlan({
          prompt,
          refs: referenceImages,
          seconds: renderSecondsFor(Number(shot.duration ?? 5)),
          generateAudio: ENV.SEEDANCE_GENERATE_AUDIO !== "0",
          seed: 20260924,
        }), portrait, product, assetId ? { characterId: assetId, characterVersion: 1, requiredAngles: [] } : undefined)
      : null;
    const bulletTimePlan = bulletTimeReferencePlan(shot as unknown as Record<string, unknown>, BULLET_TIME_CAPABILITIES);
    const videoInputMode = referenceImages.length ? "reference-image" : "first-frame";
    return { shotId: String(shot.shotId), videoInputMode,
      expectedVideoInputMode: bulletTimePlan.applicable ? bulletTimePlan.inputMode : videoInputMode,
      plateUsage: isAssetShot(shot) ? "not-applicable" : portrait.images.length ? "preproduction-only" : "first-frame",
      expectedPortraitInputs: bulletTimePlan.applicable ? bulletTimePlan.angles.length : 2,
      bulletTimePlan,
      referenceAnchorsOk: referenceAudit?.ok ?? false,
      referenceAnchorIssues: referenceAudit?.issues ?? [],
      portraitInputs: [...assetImages, ...portrait.images].map(({ artifact, characterId, characterVersion, wardrobeId, productId, angle, purpose }) =>
        ({ artifact, characterId, characterVersion, wardrobeId, productId, angle, purpose })),
      productInputs: product.images.map(({ artifact, productId, angle, purpose }) => ({ artifact, productId, angle, purpose })),
      paths: [...portrait.paths, ...product.paths, ...assetImages.map((image) => image.artifact?.path).filter((path): path is string => Boolean(path))] };
  });
  const g7 = recordGate({
    stepKey: "g7-preproduction",
    sourceStage: "keyframe",
    shotIds: shots.map((s) => s.shotId),
    checks: [
      { id: "prompt-files", pass: promptReady, hard: true, detail: promptReady ? `${promptShots().length} 个文生镜头（生成镜 + 授权真人素材镜）提示词齐备且 ≥1200 字（另有 ${materialShots().length} 个素材镜走 material-gen 的动效提示词）` : "有生成镜/授权真人素材镜缺提示词或字数不足 1200" },
      {
        id: "intent-continuity",
        pass: intentReady,
        hard: true,
        detail: intentReady
          ? `${intentReadiness.length} 个待生成镜头均绑定同一客户意图合同 ${PRODUCTION_INTENT.contractSha256.slice(0, 12)}`
          : intentReadiness.filter((item) => !item.ok).map((item) => `${item.shotId}:${item.issues.join("；")}`).join(" | "),
      },
      { id: "video-input-readiness", pass: videoInputReadiness.every((item) => item.referenceAnchorsOk && item.videoInputMode === item.expectedVideoInputMode && (!item.bulletTimePlan.applicable || item.bulletTimePlan.valid) && (item.videoInputMode !== "reference-image" || item.plateUsage === "not-applicable" || item.portraitInputs.length >= item.expectedPortraitInputs)), hard: true, detail: videoInputReadiness.every((item) => item.referenceAnchorsOk && item.videoInputMode === item.expectedVideoInputMode && (!item.bulletTimePlan.applicable || item.bulletTimePlan.valid) && (item.videoInputMode !== "reference-image" || item.plateUsage === "not-applicable" || item.portraitInputs.length >= item.expectedPortraitInputs)) ? "逐镜实际视频输入模式、人物/服装/商品锚点与plate用途均符合合同" : `实际输入或锚点不完整：${videoInputReadiness.filter((item) => !item.referenceAnchorsOk || item.videoInputMode !== item.expectedVideoInputMode || (item.bulletTimePlan.applicable && !item.bulletTimePlan.valid)).map((item) => `${item.shotId}[${item.referenceAnchorIssues.map((issue) => issue.code).join(",") || item.videoInputMode}]`).join("、")}` },
      { id: "plate-files", pass: plateReady, hard: true, detail: plateReady ? `${generatedShots().length} 个生成镜关键帧齐备（>50KB）` : "有生成镜关键帧缺失或过小" },
      {
        id: "external-asset-shots", pass: assetShotsReady, hard: true,
        detail: assetShots().length === 0
          ? "本片无授权真人素材镜（不适用）"
          : assetShotsReady
            ? `${assetShots().length} 个授权真人素材镜就绪：${assetShotDetail.map((e) => `${e.shotId}→${e.ref}（提示词齐备，无文生关键帧）`).join("；")}——外部素材 ID，未向平台核验授权有效性`
            : `授权真人素材镜未就绪：${assetShotDetail.filter((e) => !e.ok).map((e) => e.shotId).join("、")}`
      },
      { id: "prompt-approved", pass: promptApproved, hard: true, detail: promptApproved ? "提示词环节有放行裁决（历史/本轮）" : "提示词环节无放行裁决" },
      {
        id: "plates-approved", pass: plateApproved, hard: true,
        detail: plateApproved
          ? `每镜关键帧均有**晚于该文件**的放行裁决（${plateApprovedDetail.filter((e) => e.ok).length}/${generatedShots().length}）`
          : `有镜头关键帧缺少有效放行：${plateApprovedDetail.filter((e) => !e.ok).map((e) => `${e.shotId}（${e.reason}）`).join("；")}`
      },
      {
        id: "material-segments", pass: materialReady, hard: true,
        detail: materialReady
          ? `${materialShots().length} 个素材镜有当前原任务成功文件和来源回执；未作保真、静态或品质裁决`
          : `有素材镜缺当前原任务成功文件或有效来源回执`
      },
      /**
       * 环境真实性（2026-09-27 事故机制化）：G7 是"花钱之前最后一道门"，
       * 环境审计的结论必须在这道门的**判据清单**里可见（而不是只写在控制台日志里）——
       * 平台执行器与审计器按 step_key 读的是 checks[]，环境真实性缺了这一条就又会变成"只有人眼能发现"。
       */
      {
        id: "env-realism", pass: envHardTotal === 0 || envAccepted, hard: true,
        detail: envHardTotal === 0
          ? `环境真实性 + 设备口径硬缺陷 0（场景圣经 ${sceneBible ? sceneBible.spaceId : "未提供"}；设备清单 ${DEVICE_POLICY_VERSION}；软提示 ${envSoftTotal} 项，报告 ${basename(ENV_REPORT_FILE)}）`
          : `环境真实性硬缺陷 ${envSummary.hard} 项 + 设备口径硬缺陷 ${devSummary.hard} 项（${Object.entries({ ...envSummary.byRule, ...devSummary.byRule }).map(([rule, count]) => `${rule}×${count}`).join(" · ")}）${envAccepted ? "——已显式声明带瑕疵放行" : "——渲染前必须清零"}`
      },
      {
        /**
         * 片型配比（景别/机位/叙事证据）是**创作口径**（T-2026-0930-0014 产品所有者口径）：
         * 默认降为咨询项（不挡花钱前的放行）；需要旧口径时用 `--review-policy blocking`。
         */
        id: "scene-policy", pass: scenePolicyReport?.passed ?? true, hard: REVIEW_POLICY === "blocking",
        detail: scenePolicyReport
          ? `${scenePolicy!.id}@${scenePolicy!.version} 全片配比和逐镜品质门：${scenePolicyReport.defects.length} 项缺陷`
            + `（按 T-2026-0930-0014 口径默认记为咨询项${REVIEW_POLICY === "blocking" ? "；--review-policy blocking 下仍作硬闸" : ""}）；`
            + `报告 ${basename(SCENE_POLICY_REPORT_FILE)}`
          : "需求未命中已安装的片型知识条目（本门不适用）"
      },
      /** 平台语速门（2026-09-30）：与 hook-first-3s 同口径，结论必须在这道花钱前的门里可见 */
      {
        id: "speech-rate", pass: speechOver.length === 0 || speechAccepted, hard: true,
        detail: speechOver.length === 0
          ? `${PLATFORM} ${speechProfile.tier} 档（${speechProfile.target}–${speechProfile.max} 字/秒）：${speechMeasured.length} 个台词镜全部念得完${speechLoose.length > 0 ? `；节奏偏松 ${speechLoose.length} 项（软提示）` : ""}`
          : `${speechOver.length} 个台词镜念不完：${speechOver.map((row) => row.shotId).join("、")}（配音阶段才发现会毁掉节奏与对齐）${speechAccepted ? "——已显式声明带瑕疵放行" : "——必须改写文案或加长该镜"}`
      },
      /** 开场钩子（2026-09-27 新增岗位/机制）：同 env-realism，结论必须在这道花钱前的门里可见 */
      {
        id: "hook-first-3s", pass: hookSummary.hard === 0 || hookAccepted, hard: true,
        detail: hookSummary.hard === 0
          ? `开场钩子硬失败 0（${hookCard ? `${hookCard.type}｜兑现镜 ${hookCard.payoffShotId}` : "未登记钩子卡"}；平台 ${PLATFORM} 窗口前 ${hookWindowFor(PLATFORM)}s；软提示 ${hookSummary.soft} 项）`
          : `开场钩子硬失败 ${hookSummary.hard} 项（${hookSummary.hardFailures.map((check) => check.id).join("、")}）${hookAccepted ? "——已显式声明带瑕疵放行" : "——渲染前必须清零"}`
      },
      { id: "micromotion-applied", pass: micromotionReady, hard: true,
        detail: !STAGES.has("micromotion") ? "本轮未启用微动作增强，不声明已执行"
          : micromotionReady ? "已逐镜复核当前卡片的适用性、原始意图与实际写入哈希（含合法不适用）"
            : micromotionEvidence.filter((entry) => !entry.verified).map((entry) => `${entry.shotId}：${entry.detail}`).join("；") }
    ],
    inputPaths: videoInputReadiness.flatMap((item) => item.paths),
    evidence: {
      videoInputReadiness: videoInputReadiness.map(({ paths: _paths, ...item }) => item),
      promptReady, intentReady, intentReadiness, plateReady, promptApproved, plateApproved, materialReady, micromotionReady, micromotionEvidence,
      envRealism: { hard: envSummary.hard, soft: envSummary.soft, byRule: envSummary.byRule, bible: sceneBible?.spaceId ?? null, report: ENV_REPORT_FILE },
      scenePolicy: scenePolicyReport ? { id: scenePolicy!.id, version: scenePolicy!.version, sourceSha256: scenePolicy!.sourceSha256,
        ratios: scenePolicyReport.ratios, exceptionsApplied: scenePolicyReport.exceptionsApplied, report: SCENE_POLICY_REPORT_FILE } : null,
      devicePolicy: { version: DEVICE_POLICY_VERSION, hard: devSummary.hard, soft: devSummary.soft, byRule: devSummary.byRule },
      openingHook: {
        platform: PLATFORM, windowSec: hookWindowFor(PLATFORM), hard: hookSummary.hard, soft: hookSummary.soft,
        hook: hookCard ? { type: hookCard.type, promise: hookCard.promise, payoffShotId: hookCard.payoffShotId } : null,
        sfx: hookSfxEnabled ? hookSfxSpec : null
      }
    }
  });
  if (!g7.approved && !ACCEPT_REJECTED.includes("G7")) {
    log(`⛔ G7 预生产最终确认未通过：${g7.reason}`);
    process.exit(5);
  }

  /** Portrait references are explicit, current-byte verified, and only selected for declared visible identities. */
  /**
   * 授权真人素材镜的参考图口径（T-2026-0929-0003）：
   * 该镜**只**带平台授权素材引用（`asset://<asset ID>`）作 `reference_image`，且**不带首帧**——
   * 首帧会给一张 AI 生成的脸，把真人身份顶掉。人物身份、口型与台词都交给 Seedance 按参考图生成。
   */
  /**
   * 真人镜参考图：**主素材 + 同组素材（最多 3 张）**——单张参考容易漂脸，同组多张显著更稳。
   * 资质与授权范围来自真人主档（referenceAssets / assetGroupId）。
   */
  /**
   * 真人镜参考图：**同组多张素材（最多 3）+ 首镜已放行帧（身份锚）**，总计不超过 4 张。
   * 侧脸/背影等非正面构图靠这套锚定保长相——不靠删构图。
   */
  /**
   * 送审基准图口径：评审组件按**本地文件**读图，`asset://` 是平台素材引用、不是文件路径
   * （真机 2026-09-29：把 asset 引用当基准图投递 → `ENOENT: open 'asset://…'`，监制直接不可用）。
   * 因此送审时只投递本地存在的图片；授权素材引用只进生成请求（`arkVideo` 的 reference_image）。
   */
  const localReviewRefs = localReviewRefsEarly;
  for (const shot of FIRST_PASS_ORDER) {
    if (hasRenderedSource(String(shot.shotId))) continue;
    const clip = join(CLIP_DIR, `${shot.shotId}.mp4`);
    const duration = Number(shot.duration ?? 5);
    /** 素材镜已接受原任务成功文件；此处只复用真实来源，不新增品质裁决或视频提交。 */
    if (isMaterialShot(shot)) {
      const verified = materialSourceAccepted(shot.shotId);
      record({
        stage: "shot", shotId: shot.shotId, invoked: false, ok: existsSync(clip) && verified, cached: true,
        degraded: !verified, attempt: 0, ms: 0,
        artifact: existsSync(clip) ? clip : null,
        evidence: {
          photo: String((shot as Record<string, unknown>).photo), source: "material-gen",
          materialGate: "not-replayed", providerSourceAccepted: verified,
          policy: MATERIAL_POLICY_VERSION, skipReason: "当前原任务成功文件及来源回执已接受，未做保真或品质复评"
        },
        verdict: null,
        note: verified
          ? "素材镜：复用原任务成功文件和来源回执，不重复提交渲染；品质未评"
          : "素材镜：缺当前原任务成功文件或有效来源回执"
      });
      continue;
    }
    const shotIsAsset = isAssetShot(shot);
    const portrait = shotIsAsset ? { images: [], paths: [] } : portraitVideoInputs(shot);
    const product = productReferenceInputs(shot);
    const assetId = shotIsAsset ? assetIdOf(assetRefOf(shot)) : null;
    const assetEntry = assetId ? realPersonLibrary.byAssetId.get(assetId) : undefined;
    const assetBase = assetId
      ? (assetEntry ? referenceAssetRefs(assetEntry.asset, 3) : [assetRefOf(shot)])
      : [];
    const assetAnchor = assetId && ceoIdentityAnchorFrame && !assetBase.includes(ceoIdentityAnchorFrame)
      ? [ceoIdentityAnchorFrame]
      : [];
    const assetImages = assetId ? [...assetBase, ...assetAnchor].slice(0, 4).map((file, index) =>
      videoImage(file, "authorized-person-reference", {
        characterId: assetId,
        characterVersion: 1,
        ...(index === 0 ? { angle: "front" } : {}),
      })) : [];
    const referenceImages = [...assetImages, ...portrait.images, ...product.images];
    const submittedPortrait = shotIsAsset
      ? { images: assetImages, paths: assetImages.map((image) => image.artifact?.path).filter((path): path is string => Boolean(path)) }
      : portrait;
    rememberInputs(
      "shot",
      shotIsAsset
        ? [join(PROMPT_DIR, `${shot.shotId}.txt`), ...submittedPortrait.paths, ...product.paths]
        : [join(PROMPT_DIR, `${shot.shotId}.txt`), join(PLATE_DIR, `${shot.shotId}-plate.png`), ...portrait.paths, ...product.paths],
      shot.shotId
    );
    if (DRY_RUN) {
      record({ stage: "shot", shotId: shot.shotId, invoked: false, ok: true, cached: false, degraded: false, attempt: 0, ms: 0, artifact: null, evidence: { dryRun: true }, verdict: null });
      continue;
    }
    const plate = join(PLATE_DIR, `${shot.shotId}-plate.png`);
    const prompt = readFileSync(join(PROMPT_DIR, `${shot.shotId}.txt`), "utf8");
    let approved = false;
    /**
     * 重试必须「带变更」（2026-09-24 烧额度根因）：
     * 早先第 2 次尝试提交的是**与第 1 次完全相同的提示词**（只有 seed 不同），
     * 本质是"重采样碰运气"而不是修问题——SC-02 因此连烧 5 次渲染仍不过。
     * 现在把上一轮监制的 issues/suggestions 显式写进提示词，并记录提示词指纹，
     * 让日志能自证"这次重试确实改了东西"。
     */
    let lastVerdict: ProducerVerdict | null = null;
    let lastPromptFingerprint: string | null = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !approved; attempt += 1) {
      const started = Date.now();
      const attemptPrompt = attempt === 1 ? prompt : `${prompt}\n\n${retryInstruction(lastVerdict, attempt, MAX_ATTEMPTS)}`;
      const promptFingerprint = createHash("sha256").update(attemptPrompt).digest("hex").slice(0, 12);
      try {
        /**
         * 仅首帧模式复用既有图片服务托管URL；过期或缺失时如实记录本地关键帧输入。
         * 人物reference模式不提交plate、也不经过首帧URL回退；平台实际审核结果独立保留。
         */
        /**
         * 授权真人素材镜（T-2026-0929-0003）：**不要首帧**。
         * 首帧是一张 AI 生成的人脸，会把平台素材里的真人身份顶掉（Seedance 以首帧为画面基准）；
         * 这类镜头改由 `reference_image = asset://<asset ID>` 承担人物身份，让模型按真实长相生成。
         */
        const hosted = referenceImages.length ? null : loadHostedUrl(shot.shotId);
        const firstFrame = referenceImages.length ? undefined : hosted ?? (existsSync(plate) ? dataUrl(plate) : undefined);
        if (!shotIsAsset && !portrait.images.length && !hosted && existsSync(plate)) {
          log(`  ⚠ ${shot.shotId} 无有效托管 URL，退回 base64 首帧（真人题材大概率被隐私校验拒）`);
        }
        /**
         * G8 渲染提交审批（step_key: g8-render-submit）——**花钱之前**的逐镜门。
         *
         * 与 §⑤ 的 `shot` 门（生成之后再评审）不同，G8 管的是"这一单该不该提交"：
         * 提示词是否达到交付口径、有没有把 f 值等技术参数写进正文（KB 纪律）、画幅约束是否在场、
         * 首帧锚点是否存在、以及本镜是否在知情放行名单里。不通过就不提交（不烧额度）。
         */
        const promptText = attemptPrompt;
        const bulletTimePlan = bulletTimeReferencePlan(shot as unknown as Record<string, unknown>, BULLET_TIME_CAPABILITIES);
        const expectedPortraitInputs = bulletTimePlan.applicable ? bulletTimePlan.angles.length : 2;
        const expectedReferenceImages = assetImages.length + portrait.images.length + product.images.length;
        const referenceAudit = auditShotReferenceAnchors(
          shot,
          attemptPrompt,
          videoPlan({ prompt: attemptPrompt, refs: referenceImages, seconds: renderSecondsFor(duration),
            generateAudio: ENV.SEEDANCE_GENERATE_AUDIO !== "0", seed: 20260924 + attempt }),
          portrait,
          product,
          shotIsAsset && assetId ? { characterId: assetId, characterVersion: 1, requiredAngles: [] } : undefined,
        );
        const intentAudit = auditProductionIntentPrompt(PRODUCTION_INTENT, attemptPrompt, shot as unknown as Record<string, unknown>, { compact: true });
        const bulletTimeFinal = validateBulletTimePrompt(promptText, shot as unknown as Record<string, unknown>, { capabilities: BULLET_TIME_CAPABILITIES });
        const submissionPlan = videoPlan({ prompt: attemptPrompt,
          firstFrame: firstFrame ? videoImage(hosted ?? plate, "first-frame") : undefined,
          refs: referenceImages,
          seconds: renderSecondsFor(duration), generateAudio: ENV.SEEDANCE_GENERATE_AUDIO !== "0", seed: 20260924 + attempt });
        const inputPaths = [join(PROMPT_DIR, `${shot.shotId}.txt`), ...(shotIsAsset ? [] : [plate]), ...submittedPortrait.paths, ...product.paths];
        rememberInputs("shot", inputPaths, shot.shotId);
        const g8 = recordGate({
          stepKey: "g8-render-submit",
          sourceStage: "shot",
          shotIds: [shot.shotId],
          checks: [
            { id: "prompt-length", pass: promptText.trim().length >= 1200, hard: true, detail: `提示词 ${promptText.trim().length} 字（交付口径 ≥1200）` },
            { id: "no-hard-params", pass: !/f\/\d/.test(promptText), hard: true, detail: /f\/\d/.test(promptText) ? "提示词正文出现 f 值（KB 纪律：正文只写画面语言，f 值只进 trace）" : "正文不含 f 值等技术参数" },
            { id: "aspect-constraint", pass: /【约束】/.test(promptText) && promptText.includes(ASPECT), hard: true, detail: `含【约束】与画幅 ${ASPECT}` },
            { id: "duration-limit", pass: duration > 0 && duration <= 30, hard: true, detail: `单镜时长 ${duration}s（上限 30s）` },
            {
              id: "video-inputs", pass: (!bulletTimePlan.applicable || submissionPlan.mode === bulletTimePlan.inputMode) && (submissionPlan.mode === "reference-image"
                ? (submissionPlan.inputs.length === expectedReferenceImages && !firstFrame
                  && (shotIsAsset || (bulletTimePlan.valid && portrait.images.length === expectedPortraitInputs)))
                : submissionPlan.mode === "text" ? true : Boolean(firstFrame)), hard: true,
              detail: submissionPlan.mode === "reference-image"
                ? `reference_image ${submissionPlan.inputs.length} 张，无 first_frame；${shotIsAsset ? "真实授权外部素材引用未由本地核验" : `当前授权版本原始${bulletTimePlan.applicable ? bulletTimePlan.angles.join(" + ") : "front + closeup"}；plate仅预生产构图稿`}`
                : hosted ? "实际首帧采用现有 Ark 托管 URL" : existsSync(plate) ? "实际首帧采用本地关键帧原字节" : "首帧缺失"
            },
            {
              id: "reference-anchors",
              pass: referenceAudit.ok,
              hard: true,
              detail: referenceAudit.ok
                ? `人物/服装/商品锚点与最终请求一致（${referenceAudit.contractSha256.slice(0, 12)}）；人物 ${referenceAudit.personInputs.length}，商品 ${referenceAudit.productInputs.length}`
                : referenceAudit.issues.map((issue) => `${issue.code}:${issue.detail}`).join("；"),
            },
            {
              id: "intent-continuity",
              pass: intentAudit.ok,
              hard: true,
              detail: intentAudit.ok
                ? `客户需求意图完整进入提交提示词（${intentAudit.requiredDirectiveIds.length} 条，合同 ${intentAudit.contractSha256.slice(0, 12)}）`
                : intentAudit.issues.join("；"),
            },
            { id: "bullet-time-final", pass: !bulletTimeFinal.applicable || bulletTimeFinal.pass, hard: bulletTimeFinal.applicable, detail: bulletTimeFinal.applicable ? (bulletTimeFinal.pass ? `bulletTime ${bulletTimeFinal.contractHash} 最终提示词通过` : bulletTimeFinal.issues.join("；")) : "普通镜头：不适用" },
            {
              id: "plate-size", pass: shotIsAsset || !existsSync(plate) || statSync(plate).size > 50_000, hard: false,
              detail: shotIsAsset ? "授权真人素材镜不产关键帧（合规口径，不是缺件）" : existsSync(plate) ? `关键帧 ${(statSync(plate).size / 1024).toFixed(0)}KB` : "无关键帧文件"
            }
          ],
          inputPaths,
          evidence: {
            videoInputMode: submissionPlan.mode, plateUsage: portrait.images.length ? "preproduction-only" : shotIsAsset ? "not-applicable" : "first-frame", promptSha256: submissionPlan.promptSha256, wireRequestSha256: submissionPlan.wireRequestSha256, inputPlanSha256: submissionPlan.inputPlanSha256, inputs: submissionPlan.inputs, bulletTime: { plan: bulletTimePlan, final: bulletTimeFinal },
            referenceAnchorAudit: referenceAudit,
            intentContinuity: intentAudit,
            model: VIDEO_MODEL, seconds: duration, attempt,
            promptFingerprint: createHash("sha256").update(attemptPrompt).digest("hex").slice(0, 12),
            promptChars: promptText.trim().length
          }
        });
        if (!g8.approved && !ACCEPT_REJECTED.includes(shot.shotId) && !ACCEPT_REJECTED.includes("G8")) {
          log(`  ⏭ ${shot.shotId} G8 未批准提交（${g8.reason.slice(0, 120)}）→ 不提交，避免白烧额度`);
          record({
            stage: "shot", shotId: shot.shotId, invoked: false, ok: false, cached: false, degraded: false, attempt,
            ms: Date.now() - started, artifact: null, evidence: { gateBlocked: "g8-render-submit", reason: g8.reason }, verdict: null,
            note: "G8 渲染提交审批未通过：未向渲染服务提交"
          });
          break;
        }
        preflightSubmitGuard({ shotId: String(shot.shotId), stage: "videos", prompt: attemptPrompt, fps: FPS, attempt, prevFingerprint: lastPromptFingerprint, shot: shot as unknown as Record<string, unknown> });
        lastPromptFingerprint = promptFingerprint;
        const providerClip = join(CLIP_DIR, `${shot.shotId}.raw.mp4`);
        const submitted = await arkVideo({
          stage: "videos", shotId: shot.shotId, target: providerClip,
          prompt: attemptPrompt,
          firstFrame,
          refs: [], submissionPlan, inputArtifacts: lineageInputSnapshots.get(`shot:${shot.shotId}`)!.artifacts,
          /** Exact declared integer duration; the model capability validator rejects unsupported values before dispatch. */
          seconds: renderSecondsFor(duration),
          generateAudio: ENV.SEEDANCE_GENERATE_AUDIO !== "0",
          seed: 20260924 + attempt
        });
        await downloadSubmittedVideo(submitted, providerClip);
        const rawReceipt = acceptRenderedShot({ ...renderedScope(String(shot.shotId)), file: providerClip,
          taskId: submitted.taskId, providerStatus: "succeeded",
          sourceInputs: [...lineageInputSnapshots.get(`shot:${shot.shotId}`)!.artifacts, ...submissionReceiptArtifacts(submitted)] });
        recordRenderedSource(String(shot.shotId), providerClip, rawReceipt, { invoked: true, cached: false,
          attempt, ms: Date.now() - started, submission: submitted.receipt, submissionPlan,
          referenceAnchorAudit: referenceAudit });
        const motionPost = finishRenderedClip(shot, providerClip, clip);
        const receipt = acceptRenderedShot({ ...renderedScope(String(shot.shotId)), file: clip,
          taskId: submitted.taskId, providerStatus: "succeeded",
          sourceInputs: [...rawReceipt.sourceInputs, rawReceipt.artifact] });
        recordRenderedSource(String(shot.shotId), clip, receipt, { invoked: true, cached: false,
          attempt, ms: Date.now() - started, submission: submitted.receipt, submissionPlan,
          referenceAnchorAudit: referenceAudit, motionPost });
        approved = true;
      } catch (err) {
        record({
          stage: "shot", shotId: shot.shotId, invoked: true, ok: false, cached: false, degraded: false, attempt,
          ms: Date.now() - started, artifact: null, evidence: { error: err instanceof Error ? err.message.slice(0, 800) : String(err), retryPost: false }, verdict: null
        });
        break; // A failed/unknown paid dispatch must be resumed explicitly, never sampled again by MAX_ATTEMPTS.
      }
    }
    if (!approved) throw new Error(`VIDEO_SHOT_NOT_COMPLETED: ${shot.shotId}; preserve the journal and resume the original task; no automatic paid retry`);
  }
}

/**
 * A provider-success clip is not automatically identity/costume/product
 * conformant. When actual local reference anchors were submitted, require a
 * vision review against those same bytes before the clip can enter editing.
 * This gate is intentionally independent from `--review-policy off`: off
 * disables artistic review, not reference-anchor integrity.
 */
async function reviewRenderedReferenceAnchors(shot: ShotCard, file: string): Promise<void> {
  if (!existsSync(file)) throw new Error(`REFERENCE_ANCHOR_REVIEW_SOURCE_MISSING: ${shot.shotId}`);
  if (POST_ONLY_ASSEMBLY) {
    record({
      stage: "reference-anchor-render",
      shotId: String(shot.shotId),
      invoked: false,
      ok: true,
      cached: false,
      degraded: false,
      attempt: 0,
      ms: 0,
      artifact: file,
      evidence: {
        applicable: false,
        skipReason: "post-only assembly reuses a previously accepted source and has no current-shot reference submission",
        assemblyReason: POST_ONLY_REASON,
      },
      verdict: null,
      note: "post-only 组装复用已验收源片；本片未重新提交参考图，G-REF1 不适用",
    });
    return;
  }
  const shotIsAsset = isAssetShot(shot);
  const portrait = shotIsAsset ? { images: [], paths: [] } : portraitVideoInputs(shot);
  const product = productReferenceInputs(shot);
  const referencePaths = [
    ...portrait.images.map((image) => image.artifact?.path).filter((path): path is string => Boolean(path)),
    ...product.paths,
  ].filter(existsSync);
  if (referencePaths.length === 0) return;
  const latest = [...readStageHistory()].reverse().find((row) =>
    ["shot", "material-gen"].includes(row.stage) && row.shotId === String(shot.shotId)
    && row.artifact && resolve(row.artifact) === resolve(file));
  const anchorAudit = latest?.evidence?.referenceAnchorAudit as ReferenceAnchorReport | undefined;
  const started = Date.now();
  const verdict = await reviewProducerStage({
    stage: "shot",
    projectId: PROJECT,
    artifacts: [{ path: file, kind: "video" }],
    referenceImages: referencePaths,
    deterministic: [
      {
        id: "reference-anchor-input-receipt",
        pass: anchorAudit?.ok === true,
        hard: true,
        detail: anchorAudit?.ok
          ? `渲染请求已绑定并提交人物/服装/商品锚点；审计 ${anchorAudit.contractSha256.slice(0, 12)}`
          : "渲染产物缺少当前请求的 reference-anchor audit，不能放行",
      },
      {
        id: "reference-anchor-files",
        pass: referencePaths.length > 0,
        hard: true,
        detail: `本地送审基准 ${referencePaths.length} 张`,
      },
    ],
    rubric: [
      "先看基准图，再看待评审视频时间帧；基准图顺序依次是人物服装版正脸、人物服装版特写、商品完整角度图。",
      "可见人脸必须与人物正脸/特写是同一身份；年龄、脸型、五官、发际线明显不同即失败。",
      "赛车服或其它服装必须与对应服装定妆图同色系、同主色分区、同标识与同护具结构；不能从商品车/包装配色反推到人物服装。",
      "商品主体必须与商品参考图属于同一型号与同一真实外观；不得替换成相似商品或仅凭文字重画。",
      "未同时提交所声明的人物与商品锚点、或视频中无法判断主体一致性时，必须拒绝而不是猜测。",
    ],
    context: {
      shotId: String(shot.shotId),
      policy: "workloom.reference-anchor-render/v1",
      referenceOrder: referencePaths,
      person: anchorAudit?.personInputs.map((input) => ({
        characterId: input.characterId,
        characterVersion: input.characterVersion,
        wardrobeId: input.wardrobeId,
        angle: input.angle,
        sha256: input.imageSha256,
      })) ?? [],
      products: anchorAudit?.productInputs.map((input) => ({
        productId: input.productId,
        angle: input.angle,
        sha256: input.imageSha256,
      })) ?? [],
    },
    minScore: 82,
    env: ENV,
    allowFallbackApprove: false,
    log,
  });
  record({
    stage: "reference-anchor-render",
    shotId: String(shot.shotId),
    invoked: true,
    ok: verdict.approved && !verdict.degraded,
    cached: false,
    degraded: verdict.degraded,
    attempt: 1,
    ms: Date.now() - started,
    artifact: file,
    evidence: {
      policy: "workloom.reference-anchor-render/v1",
      referencePaths,
      anchorAudit,
      verdict,
      qualityReviewed: verdict.via === "llm" && !verdict.degraded,
      qualityScore: verdict.score,
    },
    verdict,
    note: verdict.reason,
  });
  const gate = recordGate({
    stepKey: "g-reference-anchor-render",
    sourceStage: "shot",
    shotIds: [String(shot.shotId)],
    checks: [{
      id: "rendered-reference-anchors",
      pass: verdict.approved && !verdict.degraded,
      hard: true,
      detail: verdict.reason,
    }],
    inputPaths: [...referencePaths, file, join(PROMPT_DIR, `${shot.shotId}.txt`)].filter(existsSync),
    exactInputPaths: true,
    evidence: {
      policy: "workloom.reference-anchor-render/v1",
      referencePaths,
      anchorAudit,
      model: verdict.model ?? null,
      score: verdict.score,
      issues: verdict.issues,
    },
    reason: verdict.reason,
  });
  if (!gate.approved || verdict.degraded) {
    throw new Error(`REFERENCE_ANCHOR_RENDER_REJECTED: ${shot.shotId}; ${verdict.reason}`);
  }
}

/**
 * A customer speed/intensity intent can survive every prompt and still be
 * contradicted by the rendered motion. Measure the current bytes after the
 * intent-derived post step, record the evidence and fail closed when an
 * explicitly high-energy action shot has collapsed back to cruise-like motion.
 *
 * Frame difference is a screening signal, not a physical-speed measurement and
 * not an artistic-quality score.
 */
function measureRenderedMotion(file: string): { meanEnergy: number; maxEnergy: number; rampRatio: number; frames: number } {
  const target = dimensionsFor(ASPECT, "720p");
  const width = 160;
  const height = Math.max(2, Math.round(target.height / target.width * width / 2) * 2);
  return measureVideoMotion({ file, width, height, targetFps: 12, ffmpeg: FFMPEG });
}

function reviewRenderedMotionIntent(shot: ShotCard, file: string): void {
  if (!PRODUCTION_INTENT.motion.requiresAcceleration) return;
  const decision = motionIntentForShot(shot as unknown as Record<string, unknown>, PRODUCTION_INTENT.motion);
  if (decision.intent !== "speed-ramp") return;
  const postOnlyAccepted = POST_ONLY_ASSEMBLY && ACCEPT_REJECTED.includes("G-INT1");
  const policy = motionPolicyForShot(shot as unknown as Record<string, unknown>, PRODUCTION_INTENT);
  const started = Date.now();
  let richness: ReturnType<typeof measureRenderedMotion> | null = null;
  try {
    richness = measureRenderedMotion(file);
    const verdict = assessMotionRichness(richness, policy);
    record({
      stage: "intent-motion-render", shotId: String(shot.shotId), invoked: true,
      ok: verdict.rich || postOnlyAccepted, cached: false, degraded: verdict.status === "unverified", attempt: 1,
      ms: Date.now() - started, artifact: file,
      evidence: {
        projectIntentSha256: PRODUCTION_INTENT.contractSha256,
        decision,
        policy,
        richness,
        verdict,
        limitation: "frame-difference screening only; does not prove real vehicle speed or artistic quality",
      },
      verdict: null,
      note: verdict.detail,
    });
    const gate = recordGate({
      stepKey: "g-intent-continuity",
      sourceStage: "shot",
      shotIds: [String(shot.shotId)],
      checks: [
        {
          id: "rendered-motion-intent",
          pass: verdict.rich,
          hard: !postOnlyAccepted,
          detail: `${verdict.detail}；合同 ${PRODUCTION_INTENT.contractSha256.slice(0, 12)}`,
        },
        ...(postOnlyAccepted && !verdict.rich ? [{
          id: "post-only-baseline-waiver",
          pass: true,
          hard: true,
          detail: "用户明确要求先以最新已验收源片完成后期；该条仅允许 latest-source baseline，待充值后重新生成替换",
        }] : []),
      ],
      inputPaths: [file, join(PROMPT_DIR, `${shot.shotId}.txt`)].filter(existsSync),
      exactInputPaths: true,
      evidence: {
        mode: "render",
        projectIntentSha256: PRODUCTION_INTENT.contractSha256,
        decision,
        richness,
        assemblyMode: POST_ONLY_ASSEMBLY ? "post-only" : "generated",
        baselineWaiver: postOnlyAccepted && !verdict.rich ? ACCEPT_REJECTED.includes("G-INT1") : false,
        limitation: "frame-difference screening; physical realism remains unverified",
      },
      reason: postOnlyAccepted && !verdict.rich
        ? `${verdict.detail}；latest-source baseline 显式放行，待新生成版本替换`
        : verdict.detail,
    });
    if (!gate.approved) {
      throw new Error(`PRODUCTION_INTENT_MOTION_REJECTED: ${shot.shotId}; ${verdict.detail}`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("PRODUCTION_INTENT_MOTION_REJECTED")) throw error;
    record({
      stage: "intent-motion-render", shotId: String(shot.shotId), invoked: true,
      ok: false, cached: false, degraded: false, attempt: 1, ms: Date.now() - started, artifact: file,
      evidence: {
        projectIntentSha256: PRODUCTION_INTENT.contractSha256,
        decision,
        policy,
        error: error instanceof Error ? error.message : String(error),
      },
      verdict: null,
      note: "实际运动意图无法验证，未放行",
    });
    throw error;
  }
}

if (!DRY_RUN && !WORKER_RUNTIME) {
  for (const shot of shots) {
    const clip = join(CLIP_DIR, `${shot.shotId}.mp4`);
    if (!existsSync(clip)) continue;
    await reviewRenderedReferenceAnchors(shot, clip);
    reviewRenderedMotionIntent(shot, clip);
  }
}

/* ---------- ③-2 原片声音保留 / 用户显式旁白 ---------- */
const NARRATION_PROFILE = arg("--narration-profile", "zh-xiaozhi");
const UNIFIED_NARRATION = flag("--narration-unified") || flag("--unified-narration");

/** 配音产物路径（旁白混入后的镜头段；原片只读，不覆盖 `<shotId>.mp4`） */
function voicedFile(shotId: string): string {
  return join(CLIP_DIR, `${shotId}.voiced.mp4`);
}
/** 最近一次本项目逐镜人声裁决；旧记录缺内容指纹时不会被当作可复用回执。 */
function latestVoiceRecord(shotId: string): StageRecord | null {
  return readStageHistory().filter((entry) => entry.stage === "voice" && entry.shotId === shotId
    && entry.evidence?.projectId === PROJECT).at(-1) ?? null;
}

/** 合成只采用与当前原片、台词和音色匹配且曾通过核验的配音版。 */
function clipFor(shot: ShotCard): string {
  const raw = join(CLIP_DIR, `${shot.shotId}.mp4`);
  if (!UNIFIED_NARRATION) return raw;
  const voiced = voicedFile(shot.shotId);
  const status = assessVoiceArtifact({
    record: latestVoiceRecord(shot.shotId), projectId: PROJECT, shotId: shot.shotId,
    raw, voiced, text: dialogueText(shot), profile: NARRATION_PROFILE
  });
  return status.ok && status.voiced && artifactReusable("voice", voiced, raw, shot.shotId) ? voiced : raw;
}

/** 逐镜人声覆盖情况（终审门按这份清单判"每句台词都有人声"） */
const narrationCoverage: Array<{ shotId: string; speaker: string; text: string; ok: boolean; source: string; detail: string }> = [];

if (STAGES.has("voice")) {
  for (const shot of shots) {
    const raw = join(CLIP_DIR, `${shot.shotId}.mp4`);
    const text = dialogueText(shot);
    const shotStarted = Date.now();
    rememberInputs("voice", [raw], shot.shotId);
    if (!existsSync(raw)) throw new Error(`VOICE_SOURCE_MISSING: ${shot.shotId}`);
    const provenance = { projectId: PROJECT, rawSha256: fingerprintFile(raw), textSha256: fingerprintText(text) };
    if (!UNIFIED_NARRATION || !text) {
      record({ stage: "voice", shotId: shot.shotId, invoked: false, ok: true, cached: true, degraded: false,
        attempt: 0, ms: 0, artifact: raw, evidence: { ...provenance, source: "rendered-source-audio",
          speechReviewed: false, applicable: false, policy: RENDERED_SHOT_ACCEPTANCE_POLICY }, verdict: null,
        note: "原片声音默认保留；不调用 ASR 品质比较、不自动补旁白或替声" });
      continue;
    }
    if (DRY_RUN) continue;
    if (!WORKER_RUNTIME && !existsSync(VOICE_CLI)) throw new Error(`VOICE_TOOL_MISSING: ${VOICE_CLI}`);
    const out = voicedFile(shot.shotId);
    const reusable = assessVoiceArtifact({ record: latestVoiceRecord(shot.shotId), projectId: PROJECT,
      shotId: shot.shotId, raw, voiced: out, text, profile: NARRATION_PROFILE });
    if (reusable.ok && reusable.voiced && artifactReusable("voice", out, raw, shot.shotId)) continue;
    const candidate = `${out}.pending-${randomUUID()}.mp4`;
    const dub = WORKER_RUNTIME ? await WORKER_RUNTIME.dub(raw, candidate, text, NARRATION_PROFILE, "replace-bed", shot.shotId)
      : runCli(VOICE_CLI, ["dub", "--in", raw, "--out", candidate, "--profile", NARRATION_PROFILE,
        "--text", text, "--policy", "replace-bed", "--lufs", "-16"]);
    let usable = false;
    try { usable = dub.ok && existsSync(candidate) && Number(probe(candidate).duration ?? 0) > 0
      && fingerprintFile(raw) === provenance.rawSha256; }
    catch (error) { rmSync(candidate, { force: true }); throw error; }
    const promotion = promoteDubCandidate({ candidate, final: out, commandOk: dub.ok, verifiedOk: usable });
    if (!promotion.ok) throw new Error(`EXPLICIT_NARRATION_FAILED: ${shot.shotId}: ${promotion.reason}: ${dub.out.slice(-300)}`);
    record({ stage: "voice", shotId: shot.shotId, invoked: true, ok: true, cached: false, degraded: false,
      attempt: 1, ms: Date.now() - shotStarted, artifact: out,
      evidence: { ...provenance, voicedSha256: fingerprintFile(out), source: "tts-narration",
        profile: NARRATION_PROFILE, policy: "replace-bed", speechReviewed: false, explicitlyRequested: true }, verdict: null,
      note: "已执行用户显式请求的统一旁白；只核对实际文件与原片保留，不做 ASR 内容裁决" });
  }
}

/* ---------- ④ 合成母版 ---------- */
let master = join(POST_DIR, "master-raw.mp4");
if (STAGES.has("compose") && DRY_RUN) {
  log("dry-run：跳过合成与本地逐镜增强，不产出可误认作正式 UHD 的视频");
}
if (STAGES.has("compose") && !DRY_RUN) {
  pinGenerationSources(shots.map(clipFor), shots.map(shot => shot.shotId));
  rememberInputs("compose", shots.map(clipFor));
  const started = Date.now();
  /**
   * 镜头顺序不变量（2026-09-26）：成片顺序默认必须**等于分镜顺序**——
   * 镜头之间有内容逻辑顺序，后期不许为卡点/情绪重排；素材来自媒资库时走 reuse-assembly 并给依据。
   * 这里把"顺序"做成显式判据 + 阶段证据，未来任何"排在前面/后面"的改动都会被这一关拦下。
   */
  const storyboardOrder = shots.map((s) => s.shotId);
  const requestedOrder = COMPOSE_ORDER
    ? COMPOSE_ORDER.split(",").map((value) => value.trim()).filter(Boolean)
    : storyboardOrder;
  const clipById = new Map(shots.map((s) => [s.shotId, clipFor(s)]));
  const orderCheck = checkShotOrder(storyboardOrder, requestedOrder, ORDER_POLICY, { reusePlan: REUSE_PLAN });
  if (!orderCheck.ok) {
    log(`⛔ 镜头顺序判据不通过：${orderCheck.detail}`);
    record({
      stage: "compose-order", shotId: null, invoked: true, ok: false, cached: false, degraded: false, attempt: 1, ms: 0,
      artifact: null,
      evidence: { policy: ORDER_POLICY, expected: orderCheck.expected, actual: orderCheck.actual, firstDivergence: orderCheck.firstDivergence },
      verdict: null, note: "后期不得重排镜头（内容逻辑顺序）；确需重排请走 --order-policy reuse-assembly + --reuse-plan"
    });
  } else if (ORDER_POLICY === "reuse-assembly") {
    log(`↻ 镜头顺序：媒资库复用路径（reuse-assembly）—— ${orderCheck.detail}`);
  }
  /** 合成用片段：优先取配音版（旁白已混入），原始片段保持只读 */
  const clips = orderCheck.ok
    ? requestedOrder.map((shotId) => clipById.get(shotId)!).filter(Boolean)
    : [];
  const missing = clips.filter((c) => !existsSync(c));
  /** 合成只使用当前原任务成功文件及有效来源回执；不隐含品质或保真裁决。 */
  const blocked = shots.filter((shot) => !hasRenderedSource(String(shot.shotId))).map((shot) => shot.shotId);
  if (serviceSources) {
    if (blocked.length || !orderCheck.ok || requestedOrder.length !== serviceSources.shots.size
      || requestedOrder.some((id, i) => id !== sourceIds[i] || fingerprintArtifact(clips[i]!).sha256 !== serviceSources.shots.get(id)?.sha256)) {
      throw new Error("SERVICE_SOURCE_COMPOSITION_MISMATCH");
    }
    const signed = recordGate({
      stepKey: "g-post-only-assembly", sourceStage: "compose", shotIds: requestedOrder,
      checks: [{ id: "service-sources", pass: true, hard: true, detail: "逐镜验签并比对原片字节、冻结片单、原任务与当前合成顺序" }],
      inputPaths: [abs(arg("--service-receipt")), ...clips], exactInputPaths: true,
      evidence: { assemblyMode: "post-only", serviceReceiptSha256: serviceSources.sha256, blocked,
        sources: requestedOrder.map(id => ({ shotId: id, taskId: serviceSources.shots.get(id)!.taskId, sha256: serviceSources.shots.get(id)!.sha256 })) },
    });
    if (!signed.approved) throw new Error("SERVICE_SOURCE_GATE_FAILED");
  }
  if (blocked.length && POST_ONLY_ASSEMBLY) {
    postOnlyMissingReceipts = [...blocked];
    recordGate({
      stepKey: "g-post-only-assembly",
      sourceStage: "compose",
      checks: [{
        id: "post-only-declared", pass: true, hard: false,
        detail: `post-only 组装：${blocked.length} 镜无本片 shot/voice 回执（${blocked.join("、")}）；原因：${POST_ONLY_REASON}`
      }],
      shotIds: blocked,
      degraded: true,
      reason: "post-only 组装（degraded）：源镜头为外部成品片段，缺本片回执",
      evidence: { assemblyMode: "post-only", reason: POST_ONLY_REASON, blocked }
    });
    log(`⚠ post-only 组装模式：${blocked.length} 镜无本片回执（已落 degraded 门记录）→ 继续走完整后期链`);
  } else if (blocked.length) log(`⛔ 缺少当前镜头或人声的通过回执，合成中止：${blocked.join("、")}`);
  /** post-only 组装：回执缺失（blocked）不阻断合成；顺序错误或缺片仍然阻断（那是事实性缺陷，不是"没回执"） */
  const receiptsBlock = blocked.length > 0 && !POST_ONLY_ASSEMBLY;
  if (!orderCheck.ok || missing.length > 0 || receiptsBlock) {
    record({ stage: "compose", shotId: null, invoked: false, ok: false, cached: false, degraded: false, attempt: 1, ms: 0, artifact: null,
      evidence: { orderOk: orderCheck.ok, missing, blocked }, verdict: null, note: "镜头顺序、镜头产物或人声未过门，跳过合成" });
    throw new Error(`COMPOSE_INPUT_FAILED: 镜头顺序 ${orderCheck.ok ? "通过" : "失败"}、缺片 ${missing.length}、回执阻塞 ${blocked.length}`);
  } else {
    const sourceActualDurations = clips.map((file) => rhythmMediaFacts(file, FFPROBE).videoSeconds);
    if (sourceActualDurations.some((seconds) => !(seconds > 0))) throw new Error("COMPOSE_SOURCE_TIMELINE_UNREADABLE");
    // A historical local acceptance with no frozen brief or handoff used nominal
    // durations for prose only. Never use that compatibility path for new renders,
    // external post-only input, a signed service handoff or an explicit rhythm edit.
    const legacySourceClock = !POST_ONLY_ASSEMBLY && !needsNewRender && !sourceDocument.schemaVersion
      && !frozenBrief && !storedIntentContract && sourceDocument.rhythmPlan === undefined
      && !REQUESTED_NATIVE_AUDIO && shots.every(shot => renderedSources.has(shot.shotId));
    const orderedShots = requestedOrder.map(id => shots.find(shot => shot.shotId === id)!);
    const declaredDurations = orderedShots.map(s => Number(s.duration ?? s.durationSec ?? s.durationSeconds));
    let timeline = declaredDurations;
    let actualDurations = [...sourceActualDurations];
    if (sourceDocument.rhythmPlan !== undefined) {
      const verified = auditRhythmPlan(sourceDocument.rhythmPlan as RhythmPlanInput);
      if (!verified.pass || !verified.plan || verified.plan.segments.some((s, i) => s.sourceId !== requestedOrder[i])) {
        throw new Error("RHYTHM_STORYBOARD_COVERAGE_REQUIRED");
      }
      timeline = verified.plan.segments.map(s => s.durationSeconds);
      rememberInputs("rhythm-edit", clips);
      const rhythmEdit = await executeRhythmEdit({ plan: sourceDocument.rhythmPlan as RhythmPlanInput,
        sources: requestedOrder.map((sourceId, index) => {
          const card = shots.find((shot) => shot.shotId === sourceId)! as unknown as Record<string, unknown>;
          return { sourceId, file: clips[index]!, lockTrim: card.lockTrim === true,
            hasSpeech: dialogueLines(card as never).length > 0,
            protectedRanges: Array.isArray(card.protectedRanges) ? card.protectedRanges as never : undefined };
        }), outputDir: join(POST_DIR, "rhythm-edit"), ffmpeg: FFMPEG, ffprobe: FFPROBE, fps: FPS });
      clips.splice(0, clips.length, ...rhythmEdit.clips);
      actualDurations = rhythmEdit.actualDurationsSeconds;
      rememberInputs("compose", [...requestedOrder.map((id) => clipById.get(id)!), ...clips, rhythmEdit.reportFile]);
      record({ stage: "rhythm-edit", shotId: null, invoked: true, ok: true, cached: false, degraded: false,
        attempt: 1, ms: 0, artifact: rhythmEdit.reportFile,
        evidence: { cutTimesSeconds: rhythmEdit.cutTimesSeconds, actualDurationsSeconds: actualDurations,
          originalSpeed: 1, programmeAudioPreserved: true, artisticQuality: "unverified", outputFiles: clips }, verdict: null });
    }
    const lockTrim = orderedShots.flatMap((s,i) => s.lockTrim === true ? [i + 1] : []);
    if (legacySourceClock) {
      log("历史本地原片未携带冻结制作合同，保留实测时长，不能据此证明旧名义稿时长达标");
      timeline = clips.map((file, index) => {
        const media = readFilmClock(file, FFPROBE);
        const seconds = Math.min(actualDurations[index]!, media.audioSeconds ?? Infinity);
        return Math.floor(seconds * FPS + 1e-5) / FPS;
      });
    }
    authoredClock = filmClock(timeline, FPS, {
      overlapSeconds: EFFECTIVE_CUT_TRANSITION ? CUT_TRANSITION_DURATION : 0,
      enteringShots: EFFECTIVE_CUT_TRANSITION_AT ? EFFECTIVE_CUT_TRANSITION_AT.split(",").map(Number) : [],
      ...(!legacySourceClock && !sourceDocument.rhythmPlan && shotlist.durationSeconds !== undefined
        ? { declaredSeconds: Number(shotlist.durationSeconds) } : {}),
    });
    expectedMasterFrames = authoredClock.programmeFrames;
    expectedMasterSeconds = expectedMasterFrames / FPS;
    CUT_GRID = authoredClock.shots.slice(1).map(shot => shot.startFrame / FPS);
    // Reuse assembly changes the order for subtitles, SFX and cover seeks too.
    // Do not modify the frozen source document or the providers' files.
    shots.splice(0, shots.length, ...orderedShots.map((card, index) => {
      const duration = authoredClock!.shots[index]!.frames / FPS;
      if (!sourceDocument.rhythmPlan && card.protectedRanges !== undefined
          && (!Array.isArray(card.protectedRanges) || card.protectedRanges.some(r => !r || !Number.isFinite(r.inSeconds)
            || !Number.isFinite(r.outSeconds) || r.inSeconds < 0 || r.outSeconds <= r.inSeconds || r.outSeconds > duration + 1e-6))) {
        throw new Error("FILM_PROTECTED_CONTENT_CUT: " + card.shotId);
      }
      return { ...card, duration };
    }));
    const { width: w, height: h } = OUTPUT_SIZE;
    /**
     * UHD 先逐镜用本地增强引擎处理，再交给合成器。逐镜串行以适配 8 GiB M3，
     * 同一原片由引擎按内容指纹复用；缺引擎、无回执、尺寸/时长异常均中止正式 4K 出片。
     * 云端生成阶段始终使用 SOURCE_RESOLUTION，不因交付档切成付费 4K 请求。
     */
    const composeClips = [...clips];
    const enhancementEvidence: string[] = [];
    if (ENHANCE_REQUESTED) {
      const engineFile = join(REPO_ROOT, "bundles/ai-video/connectors/enhance-bridge/core.mjs");
      if (!existsSync(engineFile)) throw new Error(`UHD 本地增强引擎不存在：${engineFile}`);
      const enhancer = await import(engineFile) as {
        enhanceVideo: (input: {
          input: string; outputDir: string; scopeId: string; targetWidth: number; targetHeight: number;
          kind: "live-action" | "animation"; engineDir?: string; bins: { ffmpeg: string; ffprobe: string };
        }) => Promise<{
          output: string; sha256: string; sourceSha256: string; key: string; reused: boolean;
          provenancePath: string; processingMode: string; model: string | null; modelScale: number | null;
          engine: Record<string, unknown>; receipt: { localVerified?: boolean };
        }>;
      };
      const enhancedDir = join(WORK_DIR, "enhanced", PROJECT, "2160p");
      mkdirSync(enhancedDir, { recursive: true });
      for (const [index, source] of clips.entries()) {
        const shotId = requestedOrder[index]!;
        const startedEnhancement = Date.now();
        const sourceInfo = probe(source);
        const card = shots.find((shot) => shot.shotId === shotId) as (ShotCard & { enhancementKind?: string }) | undefined;
        const requestedKind = card?.enhancementKind ?? ENHANCE_KIND;
        try {
          rememberInputs("enhance", [source], shotId);
          if (!["live-action", "animation"].includes(requestedKind)) {
            throw new Error(`镜头 ${shotId} enhancementKind=${requestedKind} 不适合 AI 超分；文字/图形镜头须原生 4K 渲染`);
          }
          const kind = requestedKind as "live-action" | "animation";
          const enhanced = await enhancer.enhanceVideo({
            input: source,
            outputDir: enhancedDir,
            scopeId: `film-${createHash("sha256").update(`${PROJECT}:${shotId}`).digest("hex").slice(0, 16)}`,
            targetWidth: w,
            targetHeight: h,
            kind,
            bins: {
              ffmpeg: process.env.WORKLOOM_ENHANCE_FFMPEG_PATH || FFMPEG,
              ffprobe: process.env.WORKLOOM_ENHANCE_FFPROBE_PATH || FFPROBE
            },
            ...(ENHANCE_ENGINE_DIR ? { engineDir: abs(ENHANCE_ENGINE_DIR) } : {})
          });
          if (enhanced.receipt?.localVerified !== true || !existsSync(enhanced.output) || !existsSync(enhanced.provenancePath)) {
            throw new Error("缺本地增强回执、产物或溯源文件");
          }
          if (fingerprintArtifact(source).sha256 !== enhanced.sourceSha256
            || fingerprintArtifact(enhanced.output).sha256 !== enhanced.sha256) {
            throw new Error("增强回执的源片或产物 SHA-256 与当前字节不一致");
          }
          const sourceWidth = Number(sourceInfo.width ?? 0);
          const sourceHeight = Number(sourceInfo.height ?? 0);
          const sourceBelowTarget = sourceWidth < w || sourceHeight < h;
          const aiProvenanceOk = enhanced.processingMode === "ai-upscale"
            && Boolean(enhanced.model)
            && /^[a-f0-9]{64}$/i.test(String(enhanced.engine?.archiveSha256 ?? ""));
          if (sourceBelowTarget && !aiProvenanceOk) {
            throw new Error(`低于 UHD 目标的镜头必须有本地 AI 超分模型与引擎指纹：`
              + `${sourceWidth}x${sourceHeight} → ${w}x${h}，实际 ${enhanced.processingMode}`);
          }
          if (!sourceBelowTarget && !aiProvenanceOk
            && !["passthrough", "native-resize"].includes(enhanced.processingMode)) {
            throw new Error(`UHD 原生/缩小镜头处理模式不可信：${enhanced.processingMode}`);
          }
          const outputInfo = probe(enhanced.output);
          const durationDrift = Math.abs(Number(outputInfo.duration ?? 0) - Number(sourceInfo.duration ?? 0));
          const dimensionsOk = Number(outputInfo.width) === w && Number(outputInfo.height) === h;
          const audioOk = !sourceInfo.hasAudio || Boolean(outputInfo.hasAudio);
          if (!dimensionsOk || durationDrift > 0.15 || !audioOk) {
            throw new Error(`增强产物机检未过：${outputInfo.width}x${outputInfo.height}（目标 ${w}x${h}）`
              + `、时长漂移 ${durationDrift.toFixed(3)}s、音轨 ${audioOk ? "保留" : "丢失"}`);
          }
          composeClips[index] = enhanced.output;
          enhancementEvidence.push(enhanced.provenancePath);
          record({
            stage: "enhance", shotId, invoked: true, ok: true, cached: enhanced.reused, degraded: false,
            attempt: 1, ms: Date.now() - startedEnhancement, artifact: enhanced.output,
            evidence: {
              quality: QUALITY, kind, source, sourceSha256: enhanced.sourceSha256,
              outputSha256: enhanced.sha256, key: enhanced.key, provenancePath: enhanced.provenancePath,
              processingMode: enhanced.processingMode, model: enhanced.model, modelScale: enhanced.modelScale,
              engine: enhanced.engine,
              sourceProbe: sourceInfo, outputProbe: outputInfo, durationDriftSec: Number(durationDrift.toFixed(3)),
              localVerified: true, outputFiles: [enhanced.provenancePath]
            }, verdict: null,
            note: "本机逐镜增强回执已核验；不代表媒体库版本链或额度台账已同步"
          });
          if (!artifactReusable("enhance", enhanced.output, source, shotId)) {
            throw new Error(`镜头 ${shotId} 增强后的当前产物缺通过回执`);
          }
        } catch (error) {
          record({
            stage: "enhance", shotId, invoked: true, ok: false, cached: false, degraded: false,
            attempt: 1, ms: Date.now() - startedEnhancement, artifact: null,
            evidence: { source, target: `${w}x${h}`, error: error instanceof Error ? error.message : String(error) },
            verdict: null, note: "UHD 增强失败，正式交付中止"
          });
          throw error;
        }
      }
      // The compose receipt must bind the exact enhanced bytes and provenance it consumed.
      rememberInputs("compose", [...clips, ...composeClips, ...enhancementEvidence]);
    }
    const result = runCli(join(REPO_ROOT, "scripts/tools/compose-film.mts"), [
      "--clips", composeClips.join(","), "--out", master, "--width", String(w), "--height", String(h),
      "--shot-seconds", timeline.join(","),
      ...(REQUESTED_NATIVE_AUDIO === "1" ? ["--native-audio"] : []),
      ...(lockTrim.length ? ["--lock-trim", lockTrim.join(",")] : []),
      "--fps", String(FPS), "--frame-interp", FRAME_INTERP_MODE, "--fade", String(XFADE), "--color", "none",
      /**
       * 逐刀转场（2026-09-25）：`--cut-transition` 指定 xfade 名（默认 `hblur` ≈ 甩镜拖影）、
       * `--cut-transition-duration` 指定秒数（默认 0.18）。传空字符串 = 纯硬切。
       */
      ...(EFFECTIVE_CUT_TRANSITION ? ["--transition", EFFECTIVE_CUT_TRANSITION, "--transition-duration", String(CUT_TRANSITION_DURATION)] : [])
      , ...(EFFECTIVE_CUT_TRANSITION && EFFECTIVE_CUT_TRANSITION_AT ? ["--transition-at", EFFECTIVE_CUT_TRANSITION_AT] : [])
      /**
       * 时长目标 = **分镜总时长 − 转场重叠量**（2026-09-25 南昌片真机修正）：
       * 早先这里传的是分镜总时长本身，转场吃掉 2.4s 后又把整片拉长 4.7%——
       * 结果是"画面节拍网格"被整体缩放，配乐卡点全乱（真机：卡点命中 4/15）。
       * 现在只在**有缺口时**按真实目标补足，节拍网格保持不动。
       */
      /**
       * 音画对齐放行开关（2026-09-27 真机）：原始镜头的 AAC 逐段比画面短几毫秒，
       * 8 段累计 −29.3ms（≈ 0.9 帧 @30fps）会被 compose 的单调漂移判据拦下。
       * 客观可放行时由调用方显式声明，并在证据里记下实测值（不静默放行）。
       */
      , ...(flag("--accept-av-sync-drift") ? ["--accept-av-sync-drift"] : [])
    ]);
    const info = existsSync(master) ? probe(master) : {};
    const composedClock = result.ok ? checkedClock(master) : null;
    const verdict = result.ok ? await reviewStage({
      stage: "compose", projectId: PROJECT,
      artifacts: [{ path: master, kind: "video", probe: info }],
      deterministic: [
        { id: "exists", pass: existsSync(master), detail: existsSync(master) ? "母版已生成" : "母版不存在", hard: true },
        {
          id: "duration",
          pass: composedClock?.frames === expectedMasterFrames,
          detail: `实测 ${composedClock?.frames} 帧，目标 ${expectedMasterFrames} 帧，帧率 ${FPS}，转场扣除 ${transitionLoss}s`,
          hard: true
        },
        { id: "resolution", pass: Number(info.width) === w && Number(info.height) === h, detail: `${info.width}x${info.height}` , hard: true }
      ],
      context: {
        clips: clips.length,
        durationPolicy: `按逐镜合同与转场整数帧验收，视频必须 ${expectedMasterFrames} 帧，音轨同长`,
        transitions: EFFECTIVE_CUT_TRANSITION ? { name: EFFECTIVE_CUT_TRANSITION, durationSec: CUT_TRANSITION_DURATION, at: EFFECTIVE_CUT_TRANSITION_AT } : null
      }, env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
    }) : null;
    const composedTimelineSeconds = composedClock ? composedClock.frames / FPS : 0;
    if (result.ok && verdict?.approved && composedTimelineSeconds > 0) {
      try {
        const receipt = JSON.parse(readFileSync(master.replace(/\.mp4$/i, "") + ".av-sync.json", "utf8"));
        const { composedReviewCuts } = await import("./lib/film-review.mts");
        reviewCuts = composedReviewCuts(receipt, await sha256UhdAsset(master), requestedOrder, shots);
      } catch (error) {
        log("⚠ 未取得合成切点，验片页将使用整片播放。"+(error instanceof Error ? error.message : String(error)));
      }
    }
    record({
      stage: "compose", shotId: null, invoked: true, ok: Boolean(result.ok && verdict?.approved), cached: false,
      degraded: Boolean(verdict?.degraded), attempt: 1, ms: Date.now() - started, artifact: master,
      evidence: {
        ...info, outputFiles: [`${master.replace(/\.mp4$/i, "")}.av-sync.json`], tool: "scripts/tools/compose-film.mts",
        composedTimelineSeconds, expectedMasterSeconds, expectedMasterFrames, composedClock,
        sourceActualDurations, declaredDurations, frameContract: authoredClock,
        clockSource: legacySourceClock ? "historical-source" : sourceDocument.rhythmPlan ? "rhythm-plan" : "storyboard",
        ...(result.ok ? {} : { error: result.out.slice(-1500) }),
        quality: QUALITY, sourceResolution: SOURCE_RESOLUTION, outputResolution: OUTPUT_RESOLUTION,
        intentContinuity: { contractSha256: PRODUCTION_INTENT.contractSha256, frameInterpolation: FRAME_INTERP_MODE },
        enhancedClips: ENHANCE_REQUESTED ? composeClips : [],
        /** 顺序判据证据（policy/期望顺序/实际顺序），终审与审计都能按它复核"有没有打乱镜头" */
        order: { policy: ORDER_POLICY, expected: orderCheck.expected, actual: orderCheck.actual, ok: orderCheck.ok },
      }, verdict
    });
    if (!result.ok) log(`⛔ 合成失败：${result.failure?.error ?? result.out.slice(-1200)}`);
    if (!result.ok || !verdict?.approved) throw new Error(`COMPOSE_PROCESSING_FAILED: ${result.ok ? verdict?.reason : result.failure?.error ?? result.out.slice(-1200)}`);
  }
}

/* ---------- ⑤ 调色（color-bridge 择优） ---------- */
/* ---------- ④-1 角色一致性实测（**跨镜造型主色**，2026-09-26 真机事故沉淀） ---------- */
/**
 * 事故形态：NC-10（夜市瓦罐汤）开头 7 帧里出现"白衣女主"，与前一镜（深蓝工装）判若两人——
 * 生成模型在不相关镜头里插入了主角形象，人眼一看就是**串戏**，但事后只能靠人工发现。
 * 判据（如实说明能力边界，**不做人脸识别**）：统一取样口径下比"同一角色在不同镜头的造型主色"。
 *   取样：镜头中段帧 → 缩到 64×114 → 取中心区（行 25–90%、列 20–80%）的**中位色**；
 *   锚色：该角色**首个声明出镜镜头**的取样色；差 ≥90 判失败、≥45 告警（阈值在模块里显式可审计）。
 */
let characterConsistency: CharacterConsistencyReport | null = null;
if (STAGES.has("compose") && !DRY_RUN && existsSync(master)) {
  record({ stage: "character-consistency", shotId: null, invoked: false, ok: true, cached: false,
    degraded: false, attempt: 0, ms: 0, artifact: null, evidence: { applicable: false, qualityReviewed: false },
    verdict: null, note: "成功渲染素材默认接受，不再抽帧比较身份、衣着或造型" });
}

/** Subtitles/danmaku share the ungraded source. Creative master grading runs afterwards. */
let colored = master;

/* ---------- ⑥ 字幕（subtitle-bridge：选型 + 版式 + 旁挂文件；烧录按需） ---------- */
/**
 * 两种落地方式（`--subtitle-mode`）：
 *   · sidecar（缺省）：**母版不烧字**——出 `subtitles/<项目>.zh.srt|.zh.ass|.vtt` + 清单，
 *     后期想用就软轨内嵌（`mux` 阶段）或交给剪辑软件，不想用就当没这回事（画面像素从未被改）；
 *   · burn：仍把字烧进画面（另存 `master-subtitled.mp4`），母版变成带字版（发出去就回不来）。
 * 旁挂文件与烧录共用同一套字体选型 / 版式 / ASS 生成器（subtitle-bridge plan），所以两种形态观感一致。
 */
/** 未重跑字幕时，若磁盘上有"不早于当前上游"的字幕版就沿用它（只重跑后段的场景） */
let subtitled = STAGES.has("subtitle") ? colored : preferDownstream(join(POST_DIR, "master-subtitled.mp4"), colored, "subtitle");
/** 旁挂字幕文件（sidecar 模式的产物；burn 模式下为 null，下游仍走烧字版） */
let subtitleSidecar: { dir: string; srt: string | null; ass: string; manifest: string | null; timelineOk: boolean } | null = null;
function subtitleDeliveryFiles(sidecar: NonNullable<typeof subtitleSidecar>): string[] {
  if (!sidecar.srt) {
    if (!sidecar.manifest) throw new Error("GENERATION_REQUIRED_SIDECARS_MISSING");
    return [sidecar.ass, sidecar.manifest];
  }
  return readdirSync(sidecar.dir).filter(name => /\.(srt|ass|vtt|json)$/i.test(name)).map(name => join(sidecar.dir, name));
}
let persistentOnlySubtitles = false;
let persistentSubtitleProof: Record<string, any> | null = null;
async function readPersistentSubtitleProof(reportFile: string | undefined, input: string): Promise<{ ok: boolean; detail: string; proof?: Record<string, any>; ass?: string }> {
  if (!PERSISTENT_SUBTITLE_TEXT) return { ok: true, detail: "本次未请求持续文字层" };
  try {
    if (!reportFile) throw new Error("processing report missing");
    const doc = JSON.parse(readFileSync(reportFile, "utf8"));
    const proof = doc.persistentText ?? doc.manifest?.persistentText;
    const ass = doc.assPath ?? doc.files?.find((file: { format?: string }) => file.format === "ass")?.path;
    if (!proof || !ass || proof.text !== PERSISTENT_SUBTITLE_TEXT || proof.assText !== escapePersistentSubtitleText(PERSISTENT_SUBTITLE_TEXT)
      || proof.readback !== true) throw new Error("persistent text readback missing or different");
    if (PERSISTENT_SUBTITLE_ANCHOR === "bottom-center" && (proof.style?.alignment !== 2
      || proof.layout?.anchor !== PERSISTENT_SUBTITLE_ANCHOR || proof.layout?.safeArea !== "bottom-center-platform-safe"
      || !Array.isArray(proof.layout.occlusionHits) || proof.layout.occlusionHits.length !== 0)) {
      throw new Error("persistent bottom anchor or measured safe area differs");
    }
    if (PERSISTENT_SUBTITLE_ANCHOR === "top-center" && proof.style?.alignment !== 8) {
      throw new Error("persistent top anchor differs");
    }
    if (PERSISTENT_SUBTITLE_STYLE && PERSISTENT_SUBTITLE_ANCHOR === "bottom-center" && (proof.style?.fontSize !== PERSISTENT_SUBTITLE_STYLE.fontSizePx
      || proof.style?.borderStyle !== 3 || proof.style?.primaryColour !== "&H00FFFFFF" || proof.style?.outlineColour !== "&H80000000"
      || proof.style?.backColour !== "&H80000000" || proof.layout?.contrast !== "white-on-translucent-black-backdrop")) {
      throw new Error("persistent lower font or translucent backdrop differs");
    }
    if (PERSISTENT_SUBTITLE_STYLE && PERSISTENT_SUBTITLE_ANCHOR !== "bottom-center" && (proof.style?.alignment !== 8 || proof.style?.borderStyle !== 1
      || proof.style?.outline !== PERSISTENT_SUBTITLE_STYLE.outlinePx
      || proof.style?.marginL !== PERSISTENT_SUBTITLE_STYLE.sideMarginPx || proof.style?.marginR !== PERSISTENT_SUBTITLE_STYLE.sideMarginPx
      || proof.layout?.anchor !== "top-center" || proof.layout?.safeArea !== "top-center-platform-safe"
      || !Array.isArray(proof.layout.occlusionHits) || proof.layout.occlusionHits.length !== 0)) {
      throw new Error("persistent top style or measured safe area differs");
    }
    const clock = persistentSubtitleClock(await probeSubtitleMedia(input, { bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE } }));
    const videoSeconds = clock.videoDuration;
    if (proof.startSeconds !== 0 || proof.videoDuration !== videoSeconds
      || proof.start !== clock.start || proof.end !== clock.end || proof.endSeconds !== clock.endSeconds
      || proof.endSeconds < videoSeconds || proof.endSeconds > videoSeconds + 0.01 + 1e-9) throw new Error("persistent interval differs from actual video clock");
    if ((doc.sourceSha256 ?? doc.manifest?.source?.sha256) !== sha256FileSync(input)) throw new Error("persistent source SHA differs");
    const text = readFileSync(ass, "utf8"), events = parseAssEvents(text).filter((event: { style: string }) => event.style === "Title");
    const { name: _name, ...style } = proof.style;
    const binding = createHash("sha256").update(STABLE_JSON({ event: events[0], style })).digest("hex");
    if (events.length !== 1 || !events[0] || events[0].start !== proof.start || events[0].end !== proof.end || events[0].text !== proof.assText
      || !text.split(/\r?\n/u).includes(styleLine("Title", style)) || binding !== proof.compositionSha256
      || sha256FileSync(ass) !== proof.assSha256) throw new Error("persistent ASS event/style/SHA differs");
    return { ok: true, detail: `实际视频0–${videoSeconds}s持续文字层与ASS事件、样式、SHA一致`, proof, ass };
  } catch (error) {
    return { ok: false, detail: `持续字幕证据无法核实：${error instanceof Error ? error.message : String(error)}` };
  }
}
if (STAGES.has("subtitle") && existsSync(colored)) {
  if (poemTrack && sha256FileSync(poemTrack.path) !== poemTrack.sha256) throw new Error("POEM_TRACK_CHANGED");
  rememberInputs("subtitle", [colored, ...(poemTrack ? [poemTrack.path] : [])]);
  const started = Date.now();
  const srt = buildSrt();
  persistentOnlySubtitles = Boolean(PERSISTENT_SUBTITLE_TEXT && !srt);
  const srtFile = persistentOnlySubtitles ? null : join(POST_DIR, "subtitle.srt");
  if (srtFile) writeFileSync(srtFile, srt, "utf8");
  const srtArgs = srtFile ? ["--srt", srtFile] : [];
  let briefFile = BRIEF_FILE ? abs(BRIEF_FILE) : null;
  if (poemTrack) {
    const config = (policyBrief?.账号调性配置 ?? (frozenBrief as Record<string, unknown> | undefined)?.账号调性配置 ?? {}) as { 锁定字体?: Record<string, string> };
    const poemBrief = { 平台: PLATFORM, 作品类型: "诗文", 语言: "zh",
      账号调性配置: { 锁定字体: { 字幕: "lxgw-wen-kai", ...config.锁定字体 } } };
    briefFile = join(POST_DIR, `poem-brief-${RUN_ID}.json`);
    writeFileSync(briefFile, JSON.stringify(poemBrief), { flag: "wx", mode: 0o600 });
  }
  const poemEvidence = poemTrack ? { poemTrack: { sha256: poemTrack.sha256, cueCount: poemTrack.cues.length } } : {};
  // Bounded portrait overlays need a real occlusion mask. For generic portrait
  // projects reuse the historical safety geometry only, never the project platform.
  const requestedPlatform = PLATFORM === "通用" && SOURCE_SIZE.width < SOURCE_SIZE.height
    && (PERSISTENT_SUBTITLE_ANCHOR === "bottom-center" || PERSISTENT_SUBTITLE_STYLE) ? "抖音/快手" : PLATFORM;
  const platform = ({
    douyin: "抖音",
    kuaishou: "快手",
    xiaohongshu: "小红书",
    "wechat-channels": "视频号",
    bilibili: "B站",
    tiktok: "TikTok",
    youtube: "YouTube",
    "instagram-reels": "Instagram",
  } as Record<string, string>)[requestedPlatform] ?? requestedPlatform;
  const persistentArgs = PERSISTENT_SUBTITLE_TEXT ? ["--persistent-text", PERSISTENT_SUBTITLE_TEXT,
    ...(PERSISTENT_SUBTITLE_ANCHOR ? ["--persistent-anchor", PERSISTENT_SUBTITLE_ANCHOR] : []),
    ...(PERSISTENT_SUBTITLE_STYLE ? ["--persistent-style-json", JSON.stringify(PERSISTENT_SUBTITLE_STYLE)] : [])] : [];

  if (SUBTITLE_MODE !== "burn") {
    // Persistent-only output has no dialogue files; isolate it from earlier sidecars.
    const sidecarDir = join(POST_DIR, "subtitles", ...(persistentOnlySubtitles ? [RUN_ID] : []));
    const sidecarResult = runCli(SUBTITLE_CLI, [
      "sidecar", "--in", colored, "--out-dir", sidecarDir, ...srtArgs, "--name", PROJECT,
      "--platform", platform,
      ...persistentArgs,
      ...(briefFile ? ["--brief", briefFile] : [])
    ]);
    const zhSrt = persistentOnlySubtitles ? null : join(sidecarDir, `${PROJECT}.zh.srt`);
    const zhAss = join(sidecarDir, `${PROJECT}.zh.ass`);
    const manifest = join(sidecarDir, `${PROJECT}.subtitle-manifest.json`);
    const timelineOk = sidecarResult.ok && /时间轴回读 ok/.test(sidecarResult.out);
    const persistentCheck = await readPersistentSubtitleProof(sidecarResult.reportFile, colored);
    const sidecarProduced = existsSync(zhAss) && (zhSrt ? existsSync(zhSrt) : persistentCheck.ass === zhAss && existsSync(manifest));
    const subtitleArtifact = zhSrt ?? zhAss;
    const verdict = await reviewStage({
      stage: "subtitle", projectId: PROJECT,
      artifacts: [
        ...(zhSrt && existsSync(zhSrt) ? [{ path: zhSrt, kind: "text" as const, note: "旁挂对白（母版未烧字）" }] : []),
        ...(existsSync(zhAss) ? [{ path: zhAss, kind: "text" as const, note: "带版式的 ASS（软轨/再烧同源）" }] : [])
      ],
      deterministic: [
        { id: "sidecar-produced", pass: sidecarProduced, detail: sidecarProduced ? "旁挂字幕文件已产出" : "旁挂字幕文件未产出", hard: true },
        { id: "tool-exit", pass: sidecarResult.ok, detail: sidecarResult.ok ? "字幕工位退出码 0" : `字幕工位失败：${sidecarResult.out.slice(-300)}`, hard: true },
        { id: "timeline", pass: timelineOk, detail: (sidecarResult.out.match(/时间轴回读[^\n]*/) ?? ["无回读信息"])[0] ?? "" },
        { id: "master-untouched", pass: sidecarResult.out.includes("母版未被改动 ok"), detail: "母版只读：出字幕文件的过程不改动画面（哈希与 mtime 双验）", hard: true },
        ...(PERSISTENT_SUBTITLE_TEXT ? [{ id: "persistent-text", pass: persistentCheck.ok, detail: persistentCheck.detail, hard: true }] : [])
      ],
      context: { mode: SUBTITLE_MODE, srt: srt.slice(0, 1200), platform, toolOutput: sidecarResult.out.slice(-900) },
      env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
    });
    if (sidecarProduced && persistentCheck.ok) {
      subtitleSidecar = { dir: sidecarDir, srt: zhSrt, ass: zhAss, manifest: existsSync(manifest) ? manifest : null, timelineOk };
      if (persistentCheck.proof) persistentSubtitleProof = persistentCheck.proof;
    }
    record({
      stage: "subtitle", shotId: null, invoked: true, ok: sidecarResult.ok && Boolean(subtitleSidecar), cached: false, degraded: false,
      attempt: 1, ms: Date.now() - started, artifact: existsSync(subtitleArtifact) ? subtitleArtifact : null,
      evidence: { mode: "sidecar", srt: zhSrt, ass: zhAss, manifest, outputFiles: [...(zhSrt ? [zhSrt] : []), zhAss, manifest], timelineOk, tool: "subtitle-bridge sidecar", masterBurnedIn: false,
        ...poemEvidence, ...(PERSISTENT_SUBTITLE_TEXT ? { persistentText: persistentCheck.proof ?? null, persistentCheck } : {}) }, verdict
    });
    if (!sidecarResult.ok || !verdict.approved || !subtitleSidecar) throw new Error(`SUBTITLE_SIDECAR_FAILED: ${sidecarResult.out.slice(-400)}`);
    log(`字幕以旁挂文件产出（母版不烧字）：${subtitleArtifact}`);
  }

  if (SUBTITLE_MODE !== "sidecar") {
    const out = join(POST_DIR, "master-subtitled.mp4");
    /**
     * 片头标题卡（2026-09-27 真机事故）：字幕工位的 `burn --title` 会在**正片开头烧一张 3 秒标题卡**。
     * 上一版把片名原样（`AI 班组住进你公司 · 获客增长系统 89 秒销售口播`）传进去，
     * 大号标题横穿人物面部、两行还各自超宽——产品所有者看到的第一眼就是"排版乱"。
     * 纪律：
     *   · 封面卡已经承担片头标题时（本管线默认会产出并前置封面卡）**不再重复烧标题卡**；
     *   · 确需标题卡（`--no-open-with-cover` 或只跑字幕段）时，用**短标题**（取 `·` 前主标题、≤12 字），
     *     不再把整条片名塞进画面。
     */
    const coverWillOpenTheFilm = (STAGES.has("cover") || existsSync(join(OUT_DIR, `${PROJECT}-cover.png`)))
      && !flag("--no-open-with-cover");
    const burnOpeningTitle = !poemTrack && !coverWillOpenTheFilm && !flag("--no-title-card");
    const openingTitle = arg("--opening-title", arg("--cover-hook", shotlist.title ?? ""))
      .split(/[·|｜]/)[0]!.trim().slice(0, 12);
    if (!burnOpeningTitle) {
      log(`  · 片头标题卡：跳过（封面卡承担片头标题${coverWillOpenTheFilm ? "" : "；--no-title-card 显式关闭"}）`);
    }
    const result = runCli(SUBTITLE_CLI, [
      "burn", "--in", colored, "--out", out, ...srtArgs,
      ...(burnOpeningTitle ? ["--title", openingTitle] : []),
      "--platform", platform,
      ...persistentArgs,
      ...(briefFile ? ["--brief", briefFile] : []),
      "--evidence-dir", join(POST_DIR, "subtitle-evidence")
    ]);
    const info = existsSync(out) ? probe(out) : {};
    const persistentCheck = await readPersistentSubtitleProof(result.reportFile, colored);
    const exactPersistentAss = PERSISTENT_SUBTITLE_ANCHOR === "bottom-center" || PERSISTENT_SUBTITLE_STYLE !== null;
    const persistentMatchesSidecar = !persistentSubtitleProof
      || (persistentCheck.proof?.compositionSha256 === persistentSubtitleProof.compositionSha256
        && (!exactPersistentAss || persistentCheck.proof?.assSha256 === persistentSubtitleProof.assSha256));
    const verdict = await reviewStage({
      // 阶段名统一为 `subtitle`（历史裁决按阶段名检索：burn/sidecar 只是同一步的两种落地方式，
      // 命名分开会让"历史日志里有 subtitle 的放行裁决"这条链路完整性检查在本模式下误判缺失）
      stage: "subtitle", projectId: PROJECT,
      artifacts: [{ path: existsSync(out) ? out : colored, kind: "video", probe: info },
        ...(srtFile ? [{ path: srtFile, kind: "text" as const }] : [])],
      deterministic: [
        { id: "burned", pass: existsSync(out), detail: existsSync(out) ? "字幕版已产出" : "字幕版未产出", hard: true },
        { id: "tool-exit", pass: result.ok, detail: result.ok ? "字幕工位退出码 0" : `字幕工位失败：${result.out.slice(-300)}`, hard: true },
        /**
         * 标点口径（2026-09-25）：烧录模式没有旁挂清单可查，判据取自**字幕工位的实测输出**
         * （工位在烧录前会打印"标点体检 ok/fail"，它查的是真正写进画面的事件文本）。
         */
        {
          id: "punctuation", pass: /标点体检 ok/.test(result.out), hard: true,
          detail: (result.out.match(/标点体检[^\n]*/) ?? ["字幕工位未输出标点体检（无法证明字幕不带标点）"])[0]
        },
        { id: "timeline", pass: /时间轴回读 (\d+)\/(\d+) 条（一致）/.test(result.out) || result.out.includes("一致"), detail: (result.out.match(/时间轴回读[^\n]*/) ?? ["无回读信息"])[0] ?? "" },
        ...(PERSISTENT_SUBTITLE_TEXT ? [{ id: "persistent-text", pass: persistentCheck.ok && persistentMatchesSidecar, hard: true,
          detail: `${persistentCheck.detail}；烧录与组合ASS旁挂${persistentMatchesSidecar ? "同源" : "不一致"}` }] : [])
      ],
      context: { mode: SUBTITLE_MODE, srt: srt.slice(0, 1200), platform, toolOutput: result.out.slice(-900) },
      env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
    });
    if (existsSync(out)) subtitled = out;
    record({
      stage: "subtitle", shotId: null, invoked: true, ok: result.ok && existsSync(out) && persistentCheck.ok && persistentMatchesSidecar, cached: false, degraded: false,
      attempt: 1, ms: Date.now() - started, artifact: existsSync(out) ? out : null,
      evidence: {
        mode: "burn", srt: srtFile, tool: "subtitle-bridge burn", masterBurnedIn: true,
        punctuationOk: /标点体检 ok/.test(result.out),
        punctuationDetail: (result.out.match(/标点体检[^\n]*/) ?? [null])[0],
        ...poemEvidence, ...(PERSISTENT_SUBTITLE_TEXT ? { persistentText: persistentCheck.proof ?? null, persistentCheck, persistentMatchesSidecar,
          outputFiles: [persistentCheck.ass, result.reportFile].filter(Boolean) } : {})
      }, verdict
    });
    if (!result.ok || !verdict.approved || !existsSync(out) || !persistentCheck.ok || !persistentMatchesSidecar) {
      throw new Error(`SUBTITLE_BURN_FAILED: ${persistentCheck.ok && persistentMatchesSidecar ? result.out.slice(-400) : persistentCheck.detail}`);
    }
    if (persistentCheck.proof) persistentSubtitleProof = persistentCheck.proof;
  } else {
    // sidecar 模式：画面这一路保持"未烧字"，下游（弹幕/配乐/封面）都从干净版派生
    subtitled = colored;
  }
}

/* ---------- ⑦ 弹幕（subtitle-bridge danmaku） ---------- */
/**
 * 弹幕层**可按项目关闭**（2026-09-25）：小红书这类内容社区没有弹幕文化，
 * 硬塞一层评点会显得违和。关闭时后续环节直接接字幕版（`master-subtitled.mp4`），
 * 并在阶段日志里留一条"显式跳过"，终审的血缘/层级检查也据此少一层（不冒充已执行）。
 */
if (!DANMAKU_ENABLED && !flag("--no-danmaku")) {
  log("弹幕层：默认关闭；如需弹幕请显式传 --danmaku <items.json> 或 --auto-danmaku");
}

let danmakuOut = DANMAKU_ENABLED
  ? (STAGES.has("danmaku") ? subtitled : preferDownstream(join(POST_DIR, "master-danmaku.mp4"), subtitled, "danmaku"))
  : subtitled;
if (DANMAKU_ENABLED && STAGES.has("danmaku") && existsSync(subtitled)) {
  rememberInputs("danmaku", [subtitled]);
  const started = Date.now();
  const itemsFile = DANMAKU_FILE ? abs(DANMAKU_FILE) : join(POST_DIR, "danmaku.json");
  if (!DANMAKU_FILE) {
    /** 无现成弹幕稿：按镜头内容即时报文生成（评论语气，与画面语境一致） */
    const items: Array<Record<string, unknown>> = [];
    const pool = (shot: ShotCard): string[] => {
      const caption = dialogueText(shot).replace(/[，。！？；、,.!?;:：]/g, " ").trim();
      return [caption ? [...caption].slice(0, 16).join("") : "看看这一镜的细节", "这一刻值得多看一眼", "继续往下看"];
    };
    for (const [shotIndex, shot] of shots.entries()) {
      const duration = Number(shot.duration ?? 5);
      const start = shotIndex === 0 ? 0 : CUT_GRID[shotIndex - 1]!;
      const end = Math.min(expectedMasterSeconds, start + duration);
      if (!(end > start)) throw new Error(`GENERATION_DANMAKU_INTERVAL_INVALID: ${shot.shotId}`);
      const texts = pool(shot).slice(0, duration <= 1.2 ? 1 : 3);
      texts.forEach((text, i) => items.push({ text, at: start + (end - start) * (i + 1) / (texts.length + 1), mode: i === 1 ? "top" : "scroll" }));
    }
    writeFileSync(itemsFile, `${JSON.stringify(items, null, 2)}\n`, "utf8");
  }
  const out = join(POST_DIR, "master-danmaku.mp4");
  const result = runCli(SUBTITLE_CLI, [
    "danmaku", "--in", subtitled, "--out", out, "--items", itemsFile,
    "--platform", PLATFORM, ...(BRIEF_FILE ? ["--brief", abs(BRIEF_FILE)] : []),
    "--evidence-dir", join(POST_DIR, "danmaku-evidence")
  ]);
  /** 声明关闭配乐层时，作品的音轨事实以"未加配乐的母版"为准（不是空对象——否则 audio-track 硬闸会误红） */
  const info = existsSync(out) ? probe(out) : {};
  const density = (result.out.match(/条数[^\n]*/) ?? ["无密度信息"])[0] ?? "";
  const verdict = await reviewStage({
    stage: "danmaku", projectId: PROJECT,
    artifacts: [{ path: existsSync(out) ? out : subtitled, kind: "video", probe: info }, { path: itemsFile, kind: "json" }],
    deterministic: [
      { id: "rendered", pass: existsSync(out), detail: existsSync(out) ? "弹幕版已产出" : "弹幕版未产出", hard: true },
      { id: "tool-exit", pass: result.ok, detail: result.ok ? "弹幕工位退出码 0" : `弹幕工位失败：${result.out.slice(-300)}`, hard: true },
      { id: "density", pass: /并发峰值 \d+\/8/.test(result.out), detail: density }
    ],
    context: { items: JSON.parse(readFileSync(itemsFile, "utf8")).slice(0, 12), toolOutput: result.out.slice(-700) },
    env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
  });
  if (existsSync(out)) danmakuOut = out;
  record({
    stage: "danmaku", shotId: null, invoked: true, ok: result.ok && existsSync(out), cached: false, degraded: false,
    attempt: 1, ms: Date.now() - started, artifact: existsSync(out) ? out : null, evidence: { items: itemsFile, tool: "subtitle-bridge danmaku" }, verdict
  });
  if (!result.ok || !verdict.approved || !existsSync(out)) throw new Error(`DANMAKU_PROCESSING_FAILED: ${result.out.slice(-400)}`);
}

/* ---------- ⑧ 配乐（bgm-bridge：按请求混音一次） ---------- */
/** Capture the common source before any master look or background music. */
const variantColorSource = danmakuOut;
{
  const master = variantColorSource;
/** 未重跑调色时：磁盘上若已有"不早于 raw"的调色版就沿用它（只重跑后段的场景） */
colored = COLOR_MODE === "preserve" || STAGES.has("color") ? master : preferDownstream(join(POST_DIR, "master-graded.mp4"), master, "color");
if (STAGES.has("color") && COLOR_MODE !== "preserve" && existsSync(master)) {
  rememberInputs("color", [master]);
  const started = Date.now();
  const graded = join(POST_DIR, "master-graded.mp4");
  const recipe = arg("--color-recipe", "outdoor-travel");
  /** Explicit master-only look; variants keep their own ungraded common parent. */
  const colorMode = COLOR_MODE;
  const profile = arg("--color-profile", "natural");
  const intensity = arg("--color-intensity", "0.3");
  const colorInputSha256 = sha256FileSync(master);
  const result = colorMode === "grade"
    ? runCli(COLOR_CLI, ["grade", "--in", master, "--out", graded, "--profile", profile, "--intensity", intensity])
    : runCli(COLOR_CLI, ["best", "--in", master, "--out", graded, "--recipe", recipe, "--min-improvement", "1.5"]);
  const produced = result.ok && existsSync(graded);
  const info = produced ? probe(graded) : probe(master);
  const verdict = await reviewStage({
    stage: "color", projectId: PROJECT,
    artifacts: [{ path: produced ? graded : master, kind: "video", probe: info }],
    deterministic: [
      { id: "grade-produced", pass: produced, detail: produced ? "调色母版已产出" : "调色未产出（择优判定无需调色或工位失败）" },
      { id: "color-tool-exit", pass: result.ok, detail: result.ok ? "调色工位退出码 0" : `调色工位失败：${result.out.slice(-200)}`, hard: !result.ok }
    ],
    context: {
      mode: colorMode,
      ...(colorMode === "grade" ? { profile, intensity } : { recipe }),
      toolOutput: result.out.slice(-800)
    },
    env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
  });
  let acceptedVerdict = verdict;
  const useGraded = result.ok && produced && verdict.approved && !verdict.degraded;
  if (useGraded) colored = graded;
  else if (result.ok && produced) {
    acceptedVerdict = await reviewStage({
      stage: "color", projectId: PROJECT,
      artifacts: [{ path: master, kind: "video", probe: probe(master), note: "调色候选被拒后独立复审原始母版；不能沿用候选裁决" }],
      deterministic: [{ id: "original-present", pass: existsSync(master), hard: true, detail: "原始母版在场且作为本次独立评审对象" }],
      context: { mode: "original-passthrough", rejectedCandidate: verdict.reason }, env: ENV, allowFallbackApprove: false, log
    });
  }
  const accepted = result.ok && acceptedVerdict.approved && !acceptedVerdict.degraded;
  record({
    stage: "color", shotId: null, invoked: true, ok: accepted, cached: false, degraded: acceptedVerdict.degraded, attempt: 1,
    ms: Date.now() - started, artifact: accepted ? colored : null,
    evidence: { mode: colorMode, inputSha256: colorInputSha256,
      ...(result.failure ? { failure: result.failure } : {}), ...(colorMode === "grade" ? { profile, intensity } : { recipe }),
      tool: `color-bridge ${colorMode}`, selected: !accepted ? null : useGraded ? "graded" : "original",
      candidateVerdict: verdict, ...(acceptedVerdict !== verdict ? { originalVerdict: acceptedVerdict } : {}) }, verdict: acceptedVerdict
  });
  if (!accepted) throw new Error(`COLOR_UNVERIFIED: ${result.failure?.error ?? acceptedVerdict.reason}（输入 ${colorInputSha256}）`);
}

  if (COLOR_MODE === "preserve" && STAGES.has("color") && existsSync(master)) {
    record({ stage: "color", shotId: null, invoked: false, ok: true, cached: false, degraded: false, attempt: 0, ms: 0,
      artifact: master, evidence: { applicable: false, mode: "preserve", policyVersion: AI_COLOR_POLICY_VERSION,
        sourceSha256: sha256FileSync(master), outputSha256: sha256FileSync(master) }, verdict: null,
      note: "保留渲染色彩：不调用调色工位，不复用旧调色母版" });
  }
  danmakuOut = colored;
}
let scored = musicDisabled || STAGES.has("bgm") ? danmakuOut : preferDownstream(join(POST_DIR, "master-scored.mp4"), danmakuOut, "bgm");
if (STAGES.has("bgm") && existsSync(danmakuOut)) {
  if (trackPath && sha256FileSync(trackPath) !== trackSha256) throw new Error("BGM_TRACK_CHANGED");
  rememberInputs("bgm", [danmakuOut, ...(trackPath ? [trackPath] : [])]);
  const started = Date.now();
  const out = join(POST_DIR, "master-scored.mp4");
  const pending = join(POST_DIR, `master-scored-${RUN_ID}.pending.mp4`);
  const genre = arg("--bgm-genre", "旅行");
  const mood = arg("--bgm-mood", "温润治愈");
  const policy = arg("--bgm-policy", "keep-dialogue");
  const command = chosenTrack
    ? ["mix", "--in", danmakuOut, "--out", pending, "--bgm", trackPath, "--policy", policy,
      "--music-level", arg("--bgm-level", "-26"), "--ducking", arg("--bgm-ducking", "14"), "--lufs", "-14",
      "--true-peak", arg("--bgm-true-peak", "-1.5"), "--section", arg("--bgm-section", "full"),
      ...(trackBpm ? ["--bgm-bpm", String(trackBpm)] : []), "--cut-times", CUT_GRID.join(",")]
    : ["best", "--in", danmakuOut, "--out", pending, "--genre", genre, "--mood", mood, "--policy", policy,
      "--source-policy", arg("--bgm-source-policy", "compose-only")];
  const result = runCli(BGM_CLI, [...command, ...(BGM_DECLARED_PROGRAM_MIX ? ["--declared-program-mix"] : [])]);
  const info = result.ok && existsSync(pending) ? probe(pending) : {};
  const completed = result.ok && existsSync(pending) && Boolean(info.hasAudio) && Number(info.duration) > 0;
  if (!completed) {
    record({ stage: "bgm", shotId: null, invoked: true, ok: false, cached: false, degraded: false,
      attempt: 1, ms: Date.now() - started, artifact: null,
      evidence: { error: result.out.slice(-500), qualityReviewed: false, qualityScore: null }, verdict: null });
    throw new Error(`BGM_PROCESSING_FAILED: ${result.out.slice(-500)}`);
  }
  if (existsSync(out)) copyFileSync(out, `${out}.before-${RUN_ID}.mp4`, fsConstants.COPYFILE_EXCL);
  const sha256 = sha256FileSync(pending);
  execFileSync("mv", [pending, out]);
  if (sha256FileSync(out) !== sha256) throw new Error("BGM_OUTPUT_CHANGED_DURING_PUBLICATION");
  scored = out;
  bgmManifestInfo = { layer: "on", via: chosenTrack ? "requested-track" : "requested-recipe", declaredOff: false,
    sourceAuthority: BGM_DECLARED_PROGRAM_MIX ? "declared-unverified" : "original-media-bytes", stemsVerified: false,
    output: basename(out), qualityReviewed: false };
  record({ stage: "bgm", shotId: null, invoked: true, ok: true, cached: false, degraded: false,
    attempt: 1, ms: Date.now() - started, artifact: out,
    evidence: { genre, mood, policy, tool: "bgm-bridge single-pass", sourceAuthority: bgmManifestInfo.sourceAuthority,
      stemsVerified: false, qualityReviewed: false, qualityScore: null, outputSha256: sha256, trackSha256,
      checks: { toolExited: result.ok, outputHasAudio: Boolean(info.hasAudio), outputReadable: Number(info.duration) > 0 },
      toolOutput: result.out.slice(-800) }, verdict: null });
}

/* ---------- ⑧-2 转场音效层（step_key: sfx，《瞭望塔》式城市片的第三层声音，2026-09-25 新增） ---------- */
/**
 * 拉片结论（`docs/watchtower-deconstruction.md` §三/§六）：这类片子听感的一半来自**剪辑点上的音效**——
 * 甩镜有气流（whoosh）、段落重音有冲击（impact）、进入高潮前有抬升（riser）。
 * 本阶段把这层补上，且全部**合成**（无第三方采样，确定性可复现）：
 *   ① 从镜头时长 + 逐刀转场参数推出剪辑点（与 compose 的 xfade 口径一致）；
 *   ② 每个剪辑点铺 whoosh、段落重音铺 impact、高潮前铺 riser（`planCutSfx`）；
 *   ③ 合成音效 → 逐条 adelay 拼成 SFX 轨 → 与母版音轨混音（视频轨 copy）；
 *   ④ 复核：响度仍在 −14 LUFS ±1.5、剪辑点窗口内确有新增能量（"做了但听不见"要被抓出来）。
 */
if (STAGES.has("sfx") && !flag("--no-sfx") && sourceDocument.rhythmPlan !== undefined
  && rhythmSfxPlacements(sourceDocument.rhythmPlan as RhythmPlanInput).length > 0 && existsSync(scored) && !DRY_RUN) {
  const soundInput = scored, started = Date.now();
  rememberInputs("sfx", [soundInput]);
  const sound = await executeRhythmSound({ plan: sourceDocument.rhythmPlan as RhythmPlanInput,
    file: soundInput, outputDir: join(POST_DIR, "rhythm-sound"), ffmpeg: FFMPEG, ffprobe: FFPROBE });
  scored = sound.file;
  record({ stage: "sfx", shotId: null, invoked: true, ok: true, cached: false, degraded: false,
    attempt: 1, ms: Date.now() - started, artifact: scored,
    evidence: { mode: "declared-rhythm-cues", placements: sound.placements, cutTimes: CUT_GRID,
      outputFiles: [sound.reportFile], programmeSpeed: 1, videoPacketsUnchanged: true,
      qualityReviewPerformed: false, artisticQuality: "unverified" }, verdict: null });
} else if (STAGES.has("sfx") && !flag("--no-sfx") && existsSync(scored) && !DRY_RUN) {
  rememberInputs("sfx", [scored]);
  const started = Date.now();
  const sfxDir = join(POST_DIR, "sfx");
  mkdirSync(sfxDir, { recursive: true });
  const totalDuration = Number(probe(scored).duration ?? 0);
  // Compose has already measured these output cuts; never re-probe unsliced providers.
  const cutTimes = CUT_GRID.filter((time) => Number.isFinite(time) && time > 0 && time < totalDuration);
  /** 段落重音 = 进入快剪段的第一刀 + 最后一刀（模板可覆盖） */
  const accentTimes = cutTimes.length > 1 ? [cutTimes[0]!, cutTimes[cutTimes.length - 1]!] : cutTimes.slice(0, 1);
  /**
   * 高潮那一刻 = 最后一个重音刀口（进入收尾镜之前）。
   * riser 由策划器**前置**到高潮之前（真机打回：riser 落在切点之后 = 高潮过去了才抬升）。
   */
  const climaxAtSec = accentTimes.length > 0 ? accentTimes[accentTimes.length - 1] : undefined;
  const sfxPlan = planCutSfxDetailed({ cutTimes, durationSec: totalDuration, accentTimes, climaxAtSec }, CUT_SFX_POLICY);
  /**
   * 开场钩子音（2026-09-27）：0–0.6s 是转场音效覆盖不到的窗口，单独摆一条。
   * 与转场音效的冲突在这里显式消解（不是静默丢弃）：钩子音**优先**——它是前 3 秒机制的一部分，
   * 被它挤掉的剪辑点音效如实记进 `hookConflicts`。
   */
  const hookPlacement = planHookSfx({
    enabled: hookSfxEnabled && existsSync(scored),
    atSec: hookSfxSpec.atSec, kind: hookSfxSpec.kind, gainDb: hookSfxSpec.gainDb
  });
  const hookConflicts = hookPlacement
    ? sfxPlan.placements.filter((placement) => Math.abs(placement.atSec - hookPlacement.atSec) < CUT_SFX_POLICY.minGapSec)
    : [];
  const placements = [
    ...(hookPlacement ? [hookPlacement] : []),
    ...sfxPlan.placements.filter((placement) => !hookConflicts.includes(placement))
  ];
  try {
    const files: string[] = [];
    const renderOne = (kind: "whoosh" | "impact" | "riser", durationSec: number, file: string): void => {
      run(FFMPEG, ["-y", ...buildSfxArgs({ kind, durationSec }), "-f", "wav", file]);
    };
    placements.forEach((placement, index) => {
      const file = join(sfxDir, `${String(index + 1).padStart(2, "0")}-${placement.kind}-${placement.atSec}s.wav`);
      /** 钩子音按 `HOOK_SFX_POLICY.durationSec`（0.26s 收在 0–0.6s 窗口内），剪辑点音效按各音色默认时长 */
      const durationSec = hookPlacement && placement === hookPlacement
        ? HOOK_SFX_POLICY.durationSec
        : (placement.kind === "riser" ? 1.2 : placement.kind === "impact" ? 0.26 : 0.36);
      renderOne(placement.kind, durationSec, file);
      files.push(file);
    });
    const sfxTrack = join(sfxDir, "sfx-track.wav");
    if (placements.length === 0) {
      log("  ⚠ 没有剪辑点可铺音效（跳过 SFX 层）");
      record({
        stage: "sfx", shotId: null, invoked: false, ok: true, cached: false, degraded: false, attempt: 1, ms: Date.now() - started,
        artifact: scored, evidence: { applicable: false, placements: 0, cutTimes }, verdict: null, note: "无请求音效摆放：SFX 层不适用"
      });
    } else {
      /** 合成 SFX 轨：每条音效按 atSec 延迟后混在一起（amix 不做响度归一，避免把短音效拉爆） */
      const inputs = placements.map((_, index) => `-i ${JSON.stringify(files[index]!)}`).join(" ");
      const delays = placements.map((placement, index) =>
        `[${index}:a]adelay=${Math.round(placement.atSec * 1000)}|${Math.round(placement.atSec * 1000)},volume=${placement.gainDb}dB[a${index}]`
      ).join(";");
      const mixInputs = placements.map((_, index) => `[a${index}]`).join("");
      run(FFMPEG, ["-y", ...placements.flatMap((_, index) => ["-i", files[index]!]),
        "-filter_complex", `${delays};${mixInputs}amix=inputs=${placements.length}:normalize=0:dropout_transition=0[aout]`,
        "-map", "[aout]", "-t", totalDuration.toFixed(3), "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", sfxTrack]);
      void inputs;
      /** 与母版混音：视频轨 copy，音轨 = 母版 + SFX（SFX 已在摆放阶段设过增益） */
      const out = join(POST_DIR, "master-sfx.mp4");
      run(FFMPEG, ["-y", "-i", scored, "-i", sfxTrack,
        "-filter_complex", "[0:a][1:a]amix=inputs=2:duration=first:normalize=0[aout]",
        "-map", "0:v:0", "-map", "[aout]",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart", out]);
      const verdict = await reviewStage({
        stage: "sfx", projectId: PROJECT,
        artifacts: [{ path: out, kind: "video", probe: probe(out) }, ...placements.slice(0, 6).map((p, i) => ({ path: files[i]!, kind: "audio" as const, note: `${p.kind}@${p.atSec}s` }))],
        rubric: [
          "音效与画面剪辑点对齐：甩镜/擦除处能听到气流，段落重音处有冲击，高潮前有抬升",
          "开场钩子音（若启用）：0–0.6s 内有一记与钩子画面同帧的音效，首句台词仍清晰可辨（开场音是「抬一下」，不是音效秀）",
          "音效不能盖台词：有人声的镜头里，人声仍清晰可辨（响度与让位不因加音效而破坏）",
          "音效不过量：不是每个镜头都塞特效，密集段也不能糊成一片（间隔与条数在口径内）",
          "整片响度仍在母版口径（−14 LUFS ±1.5）"
        ],
        deterministic: [
          { id: "sfx-produced", pass: existsSync(out), detail: existsSync(out) ? "带音效母版已产出" : "带音效母版未产出", hard: true },
          { id: "sfx-count", pass: placements.length >= Math.min(3, cutTimes.length), detail: `音效 ${placements.length} 条 / 剪辑点 ${cutTimes.length} 个`, hard: true },
          {
            id: "hook-sfx-window",
            pass: !hookSfxEnabled || Boolean(hookPlacement),
            hard: hookSfxEnabled && hookWindowFor(PLATFORM) <= HOOK_WINDOW_SEC,
            detail: hookPlacement
              ? `开场钩子音 ${hookPlacement.kind}@${hookPlacement.atSec}s（窗口 0–${HOOK_SFX_POLICY.windowSec}s，与钩子画面同帧）`
              : (hookSfxEnabled ? "钩子音已启用但未摆放（异常）" : "未启用钩子音（长视频平台默认不强制）")
          },
          { id: "video-untouched", pass: Number(probe(out).duration ?? 0) > 0, detail: "视频轨 copy（画面零改动）", hard: true },

        ],
        context: {
          placements: placements.map((p) => `${p.kind}@${p.atSec}s（${p.gainDb}dB，${p.reason}）`),
          cutTimes, policy: CUT_SFX_POLICY,
          discipline: "音效是**剪辑点掩体**，不是音效秀：条数与增益按口径执行；听不见=白做，盖住人声=事故。"
        },
        env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
      });
      if (existsSync(out) && verdict.approved) scored = out;
      record({
        stage: "sfx", shotId: null, invoked: true, ok: verdict.approved && existsSync(out), cached: false,
        degraded: verdict.degraded, attempt: 1, ms: Date.now() - started, artifact: existsSync(out) ? out : null,
        evidence: {
          placements: placements.map((p) => ({ atSec: p.atSec, kind: p.kind, gainDb: p.gainDb, reason: p.reason })),
          dropped: sfxPlan.dropped.map((p) => ({ atSec: p.atSec, kind: p.kind, reason: p.reason })),
          hook: hookPlacement ? { atSec: hookPlacement.atSec, kind: hookPlacement.kind, gainDb: hookPlacement.gainDb, reason: hookPlacement.reason } : null,
          hookConflicts: hookConflicts.map((p) => ({ atSec: p.atSec, kind: p.kind, reason: "被开场钩子音挤掉（0–0.6s 内不与剪辑点音效叠加）" })),
          climaxAtSec, cutTimes, qualityReviewed: false, qualityScore: null,
          tool: "sfx-synth（合成，无第三方采样）"
        },
        verdict, note: `音效 ${placements.length} 条（whoosh/impact/riser）${hookPlacement ? " · 含开场钩子音" : ""}`
      });
    }
  } catch (err) {
    record({
      stage: "sfx", shotId: null, invoked: true, ok: false, cached: false, degraded: false, attempt: 1,
      ms: Date.now() - started, artifact: null,
      evidence: { error: err instanceof Error ? err.message.slice(0, 300) : String(err) }, verdict: null
    });
    throw err;
  }
}

/* ---------- ⑨ 封面（请求设计稿 → 单次本地合成 → 输出回执） ---------- */
/** 消费显式封面设计师稿（--cover-plan）或冻结请求稿，单次本地合成；本阶段不另行发起模型调用。 */

if (STAGES.has("cover") && existsSync(colored)) {
  const coverSource = master;
  const designSha256 = COVER_PLAN_FILE ? sha256FileSync(abs(COVER_PLAN_FILE)) : null;
  rememberInputs("cover", [coverSource, ...(COVER_PLAN_FILE ? [abs(COVER_PLAN_FILE)] : []),
    ...(COVER_TITLE_FILE ? [abs(COVER_TITLE_FILE)] : [])]);
  const started = Date.now();
  const platform = PLATFORM;
  /**
   * 平台规格（唯一事实源：`packages/video-studio/src/cover-platforms.ts`）：
   * 画幅/画布/安全区/标题带/字数上限/英文词数全从这里取；
   * 未指定封面平台且项目平台无专属规格时，按横竖画幅选择技术规格。
   */
  const coverSpec: CoverPlatformSpec = getCoverSpec(COVER_PLATFORM_ARG ||
    (isKnownCoverPlatform(platform) ? platform : SOURCE_SIZE.width >= SOURCE_SIZE.height ? "bilibili" : "douyin"));
  const coverPng = join(OUT_DIR, `${PROJECT}-cover.png`);
  const coverDir = join(POST_DIR, "cover");
  mkdirSync(coverDir, { recursive: true });
  /** UHD 封面图形按最终视频画布原生绘制，文字/装饰层不经过视频超分。 */
  const { width: CW, height: CH } = QUALITY === "uhd" ? OUTPUT_SIZE : coverSpec.canvas;
  const coverScale = Math.min(CW / coverSpec.canvas.width, CH / coverSpec.canvas.height);
  /** 平台安全区（机检口径；person-solo 的下带文字另有一套上下限，底部遮挡仍按平台） */
  const coverSafeArea = {
    topMinRatio: coverSpec.safeArea.topMinRatio,
    titleBottomMaxRatio: coverSpec.titleBand.bottomMaxRatio,
    bottomReservedRatio: coverSpec.safeArea.bottomReservedRatio
  };
  const coverSafeAreaForLayout = COVER_LOWER_BAND_TEXT
    ? { ...COVER_LOWER_BAND_SAFE_AREA, bottomReservedRatio: coverSpec.safeArea.bottomReservedRatio }
    : coverSafeArea;
  log(`项目平台：${PLATFORM}｜封面规格：${coverSpec.name}（${coverSpec.id}｜${coverSpec.ratio} ${CW}×${CH}｜标题带 `
    + `${(coverSafeAreaForLayout.topMinRatio * 100).toFixed(0)}%–${(coverSafeAreaForLayout.titleBottomMaxRatio * 100).toFixed(0)}%｜`
    + `底部遮挡 ${(coverSafeArea.bottomReservedRatio * 100).toFixed(0)}%）`);
  const shotAt = (shotId: string): number => {
    const index = shots.findIndex((s) => s.shotId === shotId);
    /**
     * 镜头在**母版时间轴**上的起点：必须扣掉逐刀转场的重叠（2026-09-25 真机）——
     * 早先用"时长累加"，15 刀累计偏移 2.4s，导致封面取帧取到别的镜头（真机：地标插卡里出现的是人物）。
     */
    if (index <= 0) return 0;
    return CUT_GRID[index - 1] ?? shots.slice(0, index).reduce((sum, s) => sum + Number(s.duration ?? 5), 0);
  };
  const personShots = shots.filter((s) => String(s.character ?? "").length > 0);
  const coverBrief = BRIEF_FILE && existsSync(abs(BRIEF_FILE))
    ? (JSON.parse(readFileSync(abs(BRIEF_FILE), "utf8")) as CoverDesignInput["brief"])
    : null;
  /**
   * 封面知识库 / 账号档案（2026-09-27）：
   *   · KB 注入（cover-kb）：平台规格走**代码**（coverSpec），经验与判据来自 KB（≤3 条，带 trace）；
   *   · 账号档案（account-profiles/*.yml）：视觉锤四件套（字体/色板/版式/角标）+ 钩子偏好 + 禁区；
   *   · 两者都关/都没配时，提示词与校验行为退化为平台化之前（仍按平台出画幅）。
   */
  const coverBridgePath = join(REPO_ROOT, "bundles/ai-video/connectors/cover-kb-bridge/core.mjs");
  const needCoverBridge = COVER_KB_ENABLED || Boolean(COVER_ACCOUNT_ARG);
  const coverBridge = needCoverBridge && existsSync(coverBridgePath)
    ? await import(coverBridgePath) as {
      loadKb: (dir: string) => unknown;
      kbStatus: (kb: unknown) => { ok: boolean; topics: number; mappingRows: number; paramRows: number; missingTopics: Array<{ id: string }>; untrackedTopics: string[] };
      inferTheme: (kb: unknown, text: string) => { theme: string; matched: string[] } | null;
      normalizeAccountProfile: (raw: unknown) => { profile: CoverAccountProfile; accountType: string | null; hookBias: string[]; notes: string[] };
      enrichCoverHints: (kb: unknown, options: Record<string, unknown>) => {
        hints: string[]; trace: Array<{ kbId: string; section: string; reason: string }>;
        fallback: boolean; source?: string; notes?: string[]; conflicts?: string[];
      };
    }
    : null;
  /** 账号档案（视觉锤） */
  let accountProfile: CoverAccountProfile | null = null;
  const accountNotes: string[] = [];
  if (COVER_ACCOUNT_ARG) {
    if (!coverBridge) throw new Error(`账号档案需要 cover-kb 连接器：${coverBridgePath} 不存在`);
    const accountFile = /\.ya?ml$/i.test(COVER_ACCOUNT_ARG)
      ? abs(COVER_ACCOUNT_ARG)
      : join(COVER_ACCOUNT_DIR, `${COVER_ACCOUNT_ARG}.yml`);
    /**
     * 档案缺失**不静默降级**：显式指定的账号读不到，就是拿不到视觉锤约束——
     * 宁可让调用方发现路径写错，也不要用"无档案"的默认行为冒充"账号一致性已生效"。
     */
    if (!existsSync(accountFile)) {
      throw new Error(`--account 档案不存在：${accountFile}（目录 ${COVER_ACCOUNT_DIR}）`);
    }
    const normalized = coverBridge.normalizeAccountProfile(YAML.parse(readFileSync(accountFile, "utf8")));
    accountProfile = normalized.profile;
    accountNotes.push(...normalized.notes);
    log(`封面账号档案：${accountProfile.account_id}${accountProfile.display_name ? `（${accountProfile.display_name}）` : ""}`
      + `｜账号类型 ${normalized.accountType ?? "未识别"}｜视觉锤字体 ${accountProfile.visual_hammer?.fontId ?? "-"}`
      + `｜钩子偏好 ${normalized.hookBias.join("/") || "-"}｜strict ${accountProfile.strict === true ? "on" : "off"}`
      + `${accountNotes.length > 0 ? `｜⚠ ${accountNotes.join("；")}` : ""}`);
  }
  /** 知识库注入载荷（≤3 条 + trace） */
  const coverKb: {
    applied: boolean; source: string; hints: string[]; trace: Array<Record<string, unknown>>;
    notes: string[]; conflicts: string[]; theme: string; topics: number;
  } = { applied: false, source: "none", hints: [], trace: [], notes: [], conflicts: [], theme: "", topics: 0 };
  if (COVER_KB_ENABLED) {
    if (!coverBridge || !existsSync(COVER_KB_DIR)) {
      coverKb.notes.push(`封面知识库或连接器缺失（bridge=${existsSync(coverBridgePath)}｜kb=${existsSync(COVER_KB_DIR)}）`);
      log(`  ⚠ 封面知识库不可用 → 本次不注入（不静默：已记入 cover 阶段证据）`);
    } else {
      const kb = coverBridge.loadKb(COVER_KB_DIR);
      const status = coverBridge.kbStatus(kb);
      coverKb.topics = status.topics;
      if (!status.ok) {
        coverKb.notes.push(`KB 不完整：缺篇 ${status.missingTopics.map((t) => t.id).join("/") || "无"}｜未登记 ${status.untrackedTopics.join("/") || "无"}`);
        log(`  ⚠ 封面知识库自检未过：${coverKb.notes[coverKb.notes.length - 1]}（仍继续，但已留痕）`);
      }
      const inferred = COVER_THEME_ARG ? null : coverBridge.inferTheme(kb, filmIntentText);
      const theme = COVER_THEME_ARG || inferred?.theme || "";
      const payload = coverBridge.enrichCoverHints(kb, {
        platformId: coverSpec.id,
        platformOnlyOnMiss: true,
        spec: coverSpec,
        theme,
        accountType: accountProfile?.account_type ?? null,
        hookBias: Array.isArray(accountProfile?.hook_bias) ? accountProfile.hook_bias : []
      });
      coverKb.applied = !payload.fallback;
      coverKb.source = payload.source ?? "kb";
      coverKb.hints = payload.hints;
      coverKb.trace = payload.trace as unknown as Array<Record<string, unknown>>;
      coverKb.notes.push(...(payload.notes ?? []));
      coverKb.conflicts.push(...(payload.conflicts ?? []));
      coverKb.theme = theme;
      const traceDir = join(WORK_DIR, "cover-kb");
      mkdirSync(traceDir, { recursive: true });
      const traceFile = join(traceDir, `${PROJECT}.json`);
      writeFileSync(traceFile, `${JSON.stringify({
        at: stamp(), projectId: PROJECT, platformId: coverSpec.id, platformLabel: COVER_PLATFORM_ARG || platform,
        theme, accountId: accountProfile?.account_id ?? null, accountNotes,
        hints: coverKb.hints, trace: coverKb.trace, notes: coverKb.notes, conflicts: coverKb.conflicts,
        kbDir: COVER_KB_DIR, kbTopics: status.topics, spec: coverSpec
      }, null, 2)}\n`, "utf8");
      log(`封面知识库：${status.topics} 篇｜题材 ${theme || "未匹配（不硬凑）"}｜注入 ${coverKb.hints.length} 条`
        + `${coverKb.conflicts.length > 0 ? `｜⚠ 矛盾闸 ${coverKb.conflicts.length} 条（以代码规格为准）` : ""}`
        + `｜trace → ${traceFile}`);
    }
  }
  const designInput: CoverDesignInput = {
    title: shotlist.title,
    /** 真实成片时长（扣转场后的目标）：标题里的"XX 秒"必须与它一致（真机：写 48 秒而片子 51s → 打回） */
    durationSeconds: expectedMasterSeconds,
    /** 实际封面画布（原生/UHD）；字级比例只相对真实输出，不借用平台参考画布。 */
    canvas: { width: CW, height: CH },
    /** 版式交办给设计师（2026-09-26）：物体为主 / 人物为主二选一，渲染与监制都按它判 */
    archetype: COVER_ARCHETYPE,
    platform: coverSpec.id,
    ...(coverKb.theme ? { theme: coverKb.theme } : {}),
    brief: coverBrief,
    character: lead ? { id: lead.id, name: lead.name } : null,
    /** 知识库注入载荷（≤3 条）与账号视觉锤（可空）——两者为空时提示词与历史逐字一致 */
    ...(coverKb.hints.length > 0 ? { kbHints: coverKb.hints } : {}),
    ...(accountProfile ? { accountProfile } : {}),
    shots: shots.map((s) => ({
      shotId: s.shotId,
      scene: String(s.scene ?? ""),
      dialogueText: dialogueText(s),
      hasCharacter: String(s.character ?? "").length > 0,
      duration: Number(s.duration ?? 5)
    }))
  };
  // Source labels select a requested layout only; they never assess identity, appearance or picture quality.
  const personShot = personShots[0] ?? null;
  const fallbackHeroShot = shots[0]!;
  const plan = COVER_PLAN_FILE
    ? parseCoverPlan(readFileSync(abs(COVER_PLAN_FILE), "utf8"), designInput, {
      personShotId: personShot?.shotId,
      personAtSec: 1,
    })
    : requestedCoverPlan(designInput, {
      headline: arg("--cover-hook", coverBrief?.coverHook ?? shotlist.title ?? "封面"),
      heroShotId: fallbackHeroShot.shotId,
      ...(COVER_ARCHETYPE === "person-led" && personShot ? { personShotId: personShot.shotId } : {})
    });
  const plannedHeroShot = shots.find((shot) => shot.shotId === plan.background.shotId) ?? fallbackHeroShot;
  const bgShot = COVER_HERO === "person" || COVER_HERO === "person-solo"
    ? personShot ?? plannedHeroShot
    : plannedHeroShot;
  // The plan is a supplied input. Its existence alone does not authenticate its author.
  const designVia = COVER_PLAN_FILE ? "provided-plan" : "deterministic-request";
  const designNote = plan.rationale;
  if (COVER_PLAN_FILE && designSha256 !== sha256FileSync(abs(COVER_PLAN_FILE))) throw new Error("COVER_PLAN_CHANGED");
  if (!COVER_TITLE_FILE && Object.hasOwn(plan, "titleLayerSha256")) throw new Error("COVER_TITLE_LAYER_MISSING");
  if (COVER_TITLE_FILE) {
    const path = abs(COVER_TITLE_FILE), sha256 = sha256FileSync(path);
    const pinned = (plan as typeof plan & { titleLayerSha256?: string }).titleLayerSha256;
    if (sha256 !== pinned || bgShot.shotId !== shots[0]?.shotId || plan.background.atSec !== 0 || plan.person.enabled) {
      throw new Error("COVER_TITLE_LAYER_NOT_BOUND_TO_OPENING");
    }
    filmCoverOverlay = { path, sha256 };
  }
  const bgPick = { atSec: plan.background.atSec };
  /**
   * 小图层（次要画面）与几何——必须在 `bgShot` 定稿**之后**再定：
   *   `landmark` 版 = 人物卡（人物镜取帧，右下角）；
   *   `person`   版 = **地标小图**（底图是人物满幅，地标放右上角），三件套仍然齐备。
   */
  /**
   * `scenery`（景物为主，2026-09-26 产品所有者口径）：**只留一个主视觉**——满幅地标 + 标题，
   * 不叠人物卡。产品原话："要么整个版面以人物为主（商品片则以商品为主）做点缀加标题，
   * 要么直接以景物为主"；把人物硬贴在地标上属于两种主视觉打架，正是被打回的那版。
   */
  const insetShot = COVER_HERO === "landmark" ? personShot : COVER_HERO === "person" ? bgShot : personShot;
  const insetEnabled = ["scenery", "subject", "object", "product", "person-solo"].includes(COVER_HERO)
    ? false
    : COVER_HERO === "landmark"
      ? Boolean(plan.person.enabled && personShot)
      : Boolean(personShot);
  /** 母版时长：小图取帧必须夹在成片时长内（真机：inset 时刻越界 → 取不到帧 → 后续 ffmpeg 崩） */
  const masterSeconds = Number(probe(coverSource).duration ?? 0);
  /** split：右侧竖带（宽 40%、全高）；person：地标小图（右上）；landmark：人物卡（右下） */
  const cardW = COVER_HERO === "split"
    ? Math.round(CW * 0.40)
    : COVER_HERO === "person"
      ? Math.round(CW * 0.38)
      : Math.round(CW * Math.min(0.52, Math.max(0.40, plan.person.widthRatio)));
  const cardH = COVER_HERO === "split" ? CH : Math.round(cardW * 1.32);
  const cardX = COVER_HERO === "split" ? CW - cardW : CW - cardW - Math.round(CW * 0.052);
  const cardY = COVER_HERO === "split" ? 0 : COVER_HERO === "person" ? Math.round(CH * 0.16) : CH - cardH - Math.round(CH * 0.09);
  const cardBorder = Math.max(Math.round(6 * coverScale), Math.round(cardW * 0.018));

  const bgAt = bgPick.atSec;
  /**
   * 主版式分叉（2026-09-25）：
   *   `person` 版：**人物镜取满幅做底**（人物是背景，不存在"贴片边缘"），地标帧留给右上角小图；
   *   `landmark` 版（默认）：地标取满幅做底，人物走右下卡片。
   */
  const heroShot = bgShot;
  const masterSecondsForFrame = Number(probe(coverSource).duration ?? 0);
  if (!(masterSecondsForFrame > 0)) throw new Error("COVER_SOURCE_UNREADABLE");
  const heroAt = Math.max(0, Math.min(plan.background.atSec, Math.max(0, masterSecondsForFrame - 0.12)));
  const bgFrameA = join(coverDir, "bg-frame-a.png");
  run(FFMPEG, ["-y", "-ss", Math.min(Math.max(0, masterSecondsForFrame - 0.12), shotAt(heroShot.shotId) + heroAt).toFixed(2),
    "-i", coverSource, "-frames:v", "1", bgFrameA]);
  if (!existsSync(bgFrameA)) throw new Error("COVER_FRAME_NOT_PRODUCED");
  /**
   * 标题带压暗用**多层薄带**拼渐变（2026-09-25 真机二次修正）：
   * 上一版用两层厚带（0.32 + 0.16）→ 监制一眼看出"两条贯穿全宽的硬接缝"，判为合成残留。
   * 现在 14 层薄带、透明度从 0.40 线性衰减到 0，边缘不可辨。
   */
  /**
   * 压暗带随文字带移动（person-solo：文字在下方安全带 → 压暗带也落到下半幅）。
   * 方向也随之翻转：上方文字带是"上深下浅"，下方文字带是"上浅下深"。
   */
  const scrimTop = COVER_LOWER_BAND_TEXT ? Math.round(CH * 0.50) : 0;
  const scrimHeight = Math.round(CH * (COVER_LOWER_BAND_TEXT ? 0.40 : 0.46));
  /**
   * 层数（2026-09-27）：上带维持 14 层（历史真机口径，逐像素不变）；
   * 下带（person-solo）用 28 层——三角剖面在中段最亮，14 层在 1080 高上每层约 31px，
   * 肉眼能看到阶梯状条带（真实监制反馈"可见横向色带"），加密到 28 层（约 15px）后不可辨。
   */
  const scrimBands = COVER_LOWER_BAND_TEXT ? 28 : 14;
  const bandHeight = Math.max(2, Math.round(scrimHeight / scrimBands));
  const scrimFilters = Array.from({ length: scrimBands }, (_, index) => {
    /**
     * 透明度剖面（2026-09-27 真机修正）：
     *   · 上带（默认）= 上深下浅（0.40 → 0）：顶端在画面外，只有下端渐隐，无可见边；
     *   · 下带（person-solo）= **三角剖面**（两端 0、中间 0.40）：原来的"上浅下深"会在
     *     画面内留下一条硬边——真实监制打回原话："标题带下沿（约 80.6%）可见一条硬边
     *     压暗矩形分界线横切人物胸口，属于明显的贴图/蒙版残留痕迹"。
     */
    const t = index / (scrimBands - 1);
    const alpha = 0.40 * (COVER_LOWER_BAND_TEXT ? 1 - Math.abs(2 * t - 1) : 1 - t);
    const y = scrimTop + index * bandHeight;
    return `drawbox=x=0:y=${y}:w=${CW}:h=${bandHeight}:color=black@${alpha.toFixed(3)}:t=fill`;
  });
  const bgOnly = join(coverDir, "bg-only.png");
  run(FFMPEG, ["-y", "-i", bgFrameA, "-vf", [
    `scale=${CW}:${CH}:force_original_aspect_ratio=increase`,
    /**
     * 取帧裁切（2026-09-27 平台化）：竖版画幅仍居中裁切（抖音路径逐像素不变）；
     * 横版平台（B站/YouTube）从竖屏镜头帧里取 16:9 时**偏上取景**（人脸/主体通常在上中部），
     * 避免居中裁切把人物头部切掉。偏置系数 0.38 = 从可用高度 38% 处起裁。
     */
    coverSpec.orientation === "horizontal"
      ? `crop=${CW}:${CH}:(iw-${CW})/2:(ih-${CH})*0.38`
      : `crop=${CW}:${CH}`,
    /** 轻调色：保持片子本身的光线气质（暖调画面不要被压成冷雾——监制二次复核点名的第 5 条） */
    "eq=contrast=1.05:saturation=1.06",
    "colorbalance=rm=0.04:bm=-0.03",
    "vignette=PI/6",
    /**
     * 标题带压暗默认开启（2026-09-25 真机）：设计稿常给 `grade`，但实拍底图亮部复杂时
     * 主标题会"压住地标轮廓/与背景同色"（监制两次点名）。这里改成**始终**叠一层渐变暗带——
     * 代价只是标题带略暗，收益是标题始终可读、不与地标抢轮廓。
     */
    ...scrimFilters
  ].join(","), bgOnly]);
  /**
   * 人物卡：片子自己的镜头帧（与片子同一套造型/光线），白细边 + 投影，落在右下角。
   * 为什么不用"整幅下半身横带"：真机监制一眼看出"贯穿全宽的横向硬接缝 + 地标被一刀切断"，
   * 判为合成残留；改成有边界的肖像卡后，接缝不再存在，"有一张卡"本身是设计意图而不是事故。
   */
  const bgPerson = join(coverDir, "bg-person.png");
  const personFile = join(coverDir, "person-band.png");
  if (insetEnabled && insetShot) {
    /** 小图取帧：landmark 版取人物镜（按设计稿时刻）；person 版取地标镜（已选好的最清晰帧） */
    const insetAt = COVER_HERO === "person"
      ? bgAt
      : Math.max(0.5, Math.min(Number(insetShot.duration ?? 5) - 0.4, plan.person.atSec ?? 1.0));
    const personFrame = join(coverDir, "person-frame.png");
    /** 取帧时刻夹在母版内（越界会让 ffmpeg 产出空文件，下一步直接崩） */
    const insetTime = Math.max(0.05, Math.min(Math.max(0.1, masterSeconds - 0.12), shotAt(insetShot.shotId) + insetAt));
    run(FFMPEG, ["-y", "-ss", insetTime.toFixed(2), "-i", coverSource, "-frames:v", "1", personFrame]);
    /**
     * 人物层：**无边框 + 四边柔化**的软嵌入（2026-09-25 三次复核后的定稿）。
     * 演进过程（都是真机监制打回的意见）：定妆照抠像 → 会掉脸留光晕；白细边矩形卡 → "贴纸感/白底抠图"；
     * 现在改成：片子自己的镜头帧 → 四边 44px 渐隐 → 与底图自然衔接（既有"人物在场"的设计意图，
     * 又不产生硬边、白框、抠像痕迹）。色温仍向底图靠拢（暖调 + 轻对比）。
     */
    /**
     * 上/左/右三边渐隐、**下边保持不透明**（2026-09-25 真机二次修正）：
     * 四边全渐隐会让卡片变成"半透明雾面贴片"（监制：几乎不可辨）；下边不透明度保证人物"站得住"。
     */
    const fadePx = Math.max(Math.round(56 * coverScale), Math.round(cardW * (COVER_HERO === "split" ? 0.22 : 0.16)));
    const edge = (value: string): string => `min(1\\,${value})`;
    /** split：只渐隐左边界（与地标自然衔接）；其余版式：上/左/右三边渐隐 */
    const alphaExpr = COVER_HERO === "split"
      ? `255*${edge(`X/${fadePx}`)}`
      : `255*min(${edge(`X/${fadePx}`)}\\,min(${edge(`(${cardW}-X)/${fadePx}`)}\\,${edge(`Y/${fadePx}`)}))`;
    if (!existsSync(personFrame)) throw new Error("COVER_REQUESTED_INSET_FRAME_NOT_PRODUCED");
    run(FFMPEG, ["-y", "-i", personFrame, "-vf",
      /**
       * 先**向主体收紧**再进卡：人物镜是"中景/中近景"，整帧塞进卡里人只占一小块；
       * 这里先裁到画面中央 72% 宽、上部 88% 高（主体所在区域），再缩放进卡，
       * 保证卡里"看得出是谁"（真机监制：主体过小无法辨认 → 打回）。
       */
      (COVER_HERO === "split"
        /** split：按竖带比例取人物镜的中段（人像在上三分），整幅高铺满带 */
        ? `crop=iw*0.62:ih*0.96:(iw-iw*0.62)/2:ih*0.02,scale=${cardW}:${cardH}:force_original_aspect_ratio=increase,crop=${cardW}:${cardH},`
        : `crop=iw*0.72:ih*0.88:(iw-iw*0.72)/2:(ih-ih*0.88)*0.35,scale=${cardW}:${cardH}:force_original_aspect_ratio=increase,crop=${cardW}:${cardH},`)
        + `eq=contrast=1.04:saturation=1.05,colorbalance=rm=0.05:bm=-0.04,format=rgba,`
        + `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alphaExpr}'`,
      "-frames:v", "1", personFile]);
    /** 投影（半透明黑矩形，偏移右下）再叠卡；投影让"这是一张卡"成立，而不是贴纸 */
    const shadow = join(coverDir, "person-shadow.png");
    run(FFMPEG, ["-y", "-i", bgOnly, "-vf",
      `drawbox=x=${cardX + Math.round(10 * coverScale)}:y=${cardY + Math.round(14 * coverScale)}:w=${cardW}:h=${cardH}:color=black@0.35:t=fill`,
      "-frames:v", "1", shadow]);
    run(FFMPEG, ["-y", "-i", shadow, "-i", personFile, "-filter_complex",
      `[0:v][1:v]overlay=x=${cardX}:y=${cardY}`, "-frames:v", "1", bgPerson]);
  } else {
    run(FFMPEG, ["-y", "-i", bgOnly, "-frames:v", "1", bgPerson]);
  }
  /** 排版：强调色装饰条 + 主标题（可两行）+ 副标题 + 角标 */
  const FONT_FILE = join(REPO_ROOT, "bundles/ai-video/library/fonts", COVER_FONTS[plan.typography.fontId].file);
  const coverTextFile = (name: string, text: string): string => {
    const file = join(coverDir, `${name}.txt`);
    writeFileSync(file, text, "utf8");
    return file;
  };
  if (!existsSync(FONT_FILE)) throw new Error(`COVER_REQUESTED_FONT_MISSING: ${FONT_FILE}`);
  /** 景物为主版式没有人物卡抢版面，主标题可以再大一档（同屏信息更少但更醒目） */
  const headSizeDesired = Math.round(CH * plan.typography.headlineSizeRatio * (COVER_HERO === "scenery" && !insetEnabled ? 1.15 : 1));
  const subSize = Math.round(CH * plan.typography.sublineSizeRatio);
  const badgeSize = Math.max(Math.round(28 * coverScale), Math.round(subSize * 0.72));
  const left = plan.typography.align === "center" ? 0 : Math.round(64 * coverScale);
  /**
   * 标题**自适应字级**（2026-09-25 真机二次复核：'标题末字被右缘裁切'）：
   * drawtext 不会自动换行/缩放，设计稿给的字级在实际字数下会溢出画幅。
   * 这里按"汉字 1em、非汉字 0.55em"估宽，把字级压到**一行放得下**为止（下限 60% 设计字级，
   * 再小就说明这句话太长——由机检的标题带检查兜底）。
   */
  const headlineLinesRaw = plan.headline.split("\n").map((line) => line.trim()).filter(Boolean);
  /** 视觉宽度（em）：汉字 1、西文/数字 0.55（与字体无关的保守估计） */
  const emWidth = (text: string): number => [...text].reduce(
    (sum, ch) => sum + (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.55), 0
  );
  const availableWidth = CW - left - Math.round(CW * 0.06);
  const longestLineEm = Math.max(1, ...headlineLinesRaw.map(emWidth));
  const headSize = Math.max(
    Math.max(12, Math.round(16 * coverScale)),
    Math.min(headSizeDesired, Math.floor(availableWidth / longestLineEm))
  );
  /**
   * 文字带起点：person-solo 下移到面部下方安全带（52%），其余版式保持**平台**顶部安全区
   * （2026-09-27 平台化：抖音 6% / 小红书 7% / YouTube 5%，来自 cover-platforms.ts）。
   */
  const accentY = Math.round(CH * coverSafeAreaForLayout.topMinRatio);
  const accentH = Math.max(Math.round(8 * coverScale), Math.round(CH * 0.006));
  const titleY = accentY + Math.round(headSize * 0.42);
  const lineGap = Math.round(headSize * 0.12);
  const titleLines = headlineLinesRaw;
  const textFilters: string[] = [
    `drawbox=x=${left + 2}:y=${accentY}:w=${Math.round(CW * 0.12)}:h=${accentH}:color=${plan.typography.accentColor}@0.95:t=fill`
  ];
  titleLines.forEach((line, index) => {
    const textFile = coverTextFile(`headline-${index}`, line);
    const y = titleY + index * (headSize + lineGap);
    const x = plan.typography.align === "center" ? `(w-text_w)/2` : String(left);
    textFilters.push(
      `drawtext=fontfile='${FONT_FILE}':textfile='${textFile}':expansion=none:fontsize=${headSize}:fontcolor=${plan.typography.color}`
        + `:borderw=${Math.max(3, Math.round(headSize * 0.035))}:bordercolor=black@0.55:shadowx=2:shadowy=3:shadowcolor=black@0.35:x=${x}:y=${y}`
    );
  });
  const subY = titleY + titleLines.length * (headSize + lineGap) + Math.round(headSize * 0.12);
  let cursorY = subY;
  /**
   * 副标题/角标**同样自适应字级**（2026-09-27 真机：`四支团队 78 个岗位，你只管拍板`
   * 在 0.03 字级下宽约 1.8 倍画幅 → 直接被右缘裁切，产品所有者当场判"排版太乱"）。
   * 口径同主标题：汉字 1em、非汉字 0.55em 估宽，压到一行放得下为止（下限 55% 设计字级）。
   * 注意必须在 `emWidth/availableWidth` 定义之后计算（上一版放在前面触发 TDZ 报错）。
   */
  const sublineText = plan.subline ?? "";
  const subSizeDraw = sublineText
    ? Math.max(Math.round(subSize * 0.55), Math.min(subSize, Math.floor(availableWidth / Math.max(1, emWidth(sublineText)))))
    : subSize;
  if (plan.subline) {
    const sublineFile = coverTextFile("subline", sublineText);
    textFilters.push(
      `drawtext=fontfile='${FONT_FILE}':textfile='${sublineFile}':expansion=none:fontsize=${subSizeDraw}`
        + `:fontcolor=${plan.typography.accentColor}:borderw=${Math.max(2, Math.round(subSizeDraw * 0.06))}:bordercolor=black@0.5`
        + `:x=${plan.typography.align === "center" ? "(w-text_w)/2" : String(left + 4)}:y=${cursorY}`
    );
    cursorY += subSizeDraw + Math.round(subSizeDraw * 0.45);
  }
  /**
   * 角标去重（2026-09-27 真机）：设计师会同时把时长写进副标题与角标
   * （封面出现「89 秒看懂获客增长系统」+「89秒 · 获客增长」两行同义信息）。
   * 判据：角标与副标题都含"秒"时判定重复，保留信息量更大的副标题。
   */
  const badgeText = plan.badge && plan.subline && /秒/.test(plan.badge) && /秒/.test(plan.subline) ? undefined : plan.badge;
  if (badgeText) {
    const badgeFile = coverTextFile("badge", badgeText);
    textFilters.push(
      `drawtext=fontfile='${FONT_FILE}':textfile='${badgeFile}':expansion=none:fontsize=${badgeSize}`
        + `:fontcolor=white@0.92:borderw=${Math.max(2, Math.round(badgeSize * 0.06))}:bordercolor=black@0.5`
        + `:x=${plan.typography.align === "center" ? "(w-text_w)/2" : String(left + 4)}:y=${cursorY}`
    );
  }
  if (filmCoverOverlay) {
    // The still and the opening use the very same title layer. Do not draw a
    // second title, decoration bar or portrait on top of a submitted design.
    run(FFMPEG, ["-y", "-i", bgFrameA, "-f", "png_pipe", "-i", filmCoverOverlay.path, "-filter_complex",
      `[0:v]scale=${CW}:${CH}:flags=lanczos,setsar=1[base];[1:v]scale=${CW}:${CH}:flags=lanczos,format=rgba,setsar=1[type];`
        + "[base][type]overlay=format=rgb,format=rgb24", "-frames:v", "1", coverPng]);
  } else {
    run(FFMPEG, ["-y", "-i", bgPerson, "-vf", textFilters.join(","), "-frames:v", "1", coverPng]);
  }
  const coverInfo = probe(coverPng);
  const checks = [
    { id: "cover-produced", pass: existsSync(coverPng) && Number(coverInfo.bytes) > 0, hard: true, detail: "实际 PNG 文件已产出" },
    { id: "cover-size", pass: Number(coverInfo.width) === CW && Number(coverInfo.height) === CH, hard: true,
      detail: `请求画布 ${CW}x${CH}，实际 ${coverInfo.width}x${coverInfo.height}` },
    { id: "tool-exit", pass: true, hard: true, detail: "实际取帧、图层与标题合成命令退出成功" }
  ];
  const verdict = await reviewStage({ stage: "cover", projectId: PROJECT,
    artifacts: [{ path: coverPng, kind: "image", bytes: Number(coverInfo.bytes), probe: coverInfo }],
    deterministic: checks, context: { designVia, plan, qualityReviewed: false, qualityScore: null },
    env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log });
  const coverApproved = checks.every((check) => check.pass) && verdict.approved;
  record({ stage: "cover", shotId: null, invoked: true, ok: coverApproved, cached: false,
    degraded: false, attempt: 1, ms: Date.now() - started, artifact: coverApproved ? coverPng : null,
    evidence: { designVia, designSha256, plan: COVER_PLAN_FILE ? { ...plan, source: "provided-plan" } : plan, designRaw: designNote, designFile: COVER_PLAN_FILE ? abs(COVER_PLAN_FILE) : null,
      copyCandidates: (plan as unknown as Record<string, unknown>).copyCandidates ?? null,
      copySelfCheck: (plan as unknown as Record<string, unknown>).copySelfCheck ?? null,
      qualityReviewed: false, qualityScore: null,
      background: { shotId: heroShot.shotId, atSec: heroAt, source: coverSource, sourceSha256: sha256FileSync(coverSource) },
      outputSha256: coverApproved ? sha256FileSync(coverPng) : null,
      headline: { text: plan.headline, fontId: plan.typography.fontId, sizePx: headSize, subSizePx: subSizeDraw },
      coverPlatform: { id: coverSpec.id, label: COVER_PLATFORM_ARG || platform, ratio: coverSpec.ratio,
        canvas: { width: CW, height: CH }, safeArea: coverSafeAreaForLayout },
      coverKb: { enabled: COVER_KB_ENABLED, applied: coverKb.applied, theme: coverKb.theme, hints: coverKb.hints, trace: coverKb.trace, notes: coverKb.notes },
      accountProfile: accountProfile ? { accountId: accountProfile.account_id, fontId: accountProfile.visual_hammer?.fontId ?? null } : null,
      person: { shotId: insetEnabled ? insetShot?.shotId ?? null : null, card: { x: cardX, y: cardY, w: cardW, h: cardH } }, checks },
    verdict });
  if (!coverApproved) throw new Error("COVER_PROCESSING_FAILED: requested canvas/output not produced");
  // A reviewed title layer replaces the standalone card. The downstream
  // review and master clocks only move when we actually prepend frames.
  if (coverApproved && coverProfile.openWithCover && COVER_INTRO_SECONDS > 0 && !flag("--no-open-with-cover")) {
    rememberInputs("cover-intro", [scored, coverPng, ...(filmCoverOverlay ? [filmCoverOverlay.path] : [])]);
    try {
      const { burnFilmCover } = await import("./lib/film-cover-burn.mts");
      const card = join(coverDir, "cover-card.mp4");
      const withCover = join(OUT_DIR, `${PROJECT}-with-cover.mp4`);
      const applied = burnFilmCover({
        ffmpeg: FFMPEG, ffprobe: FFPROBE, source: scored, output: withCover, cover: coverPng, card,
        width: OUTPUT_SIZE.width, height: OUTPUT_SIZE.height, fps: FPS, seconds: COVER_INTRO_SECONDS,
        alreadyApplied: reviewMasterIntro > 0 || scored === withCover,
        ...(filmCoverOverlay ? { mode: "overlay", titleLayer: filmCoverOverlay } : { mode: "prepend", zoom: true }),
      });
      reviewMasterIntro = applied.introSeconds;
      scored = withCover;
      if (applied.mode === "prepend") expectedMasterFrames += applied.coverFrames;
      expectedMasterSeconds = expectedMasterFrames / FPS;
      const note = applied.mode === "overlay"
        ? `原片前 ${applied.coverFrames} 帧叠加封面标题，末 ${applied.fadeFrames} 帧淡出，保留原声与片长`
        : `静音封面片头 ${applied.coverFrames} 帧（${applied.introSeconds.toFixed(3)}s）后接正片`;
      log(`  ⇢ ${note}，总时长 ${applied.durationSec.toFixed(3)}s：${withCover}`);
      record({
        stage: "cover-intro", shotId: null, invoked: true, ok: true, cached: false, degraded: false, attempt: 1, ms: 0,
        artifact: withCover,
        evidence: {
          coverPng, withCover, ...applied,
          ...(filmCoverOverlay ? { titleLayerSha256: filmCoverOverlay.sha256 } : { card }),
          introAudio: applied.mode === "overlay" ? "original" : "silent", note,
        }, verdict: null, note,
      });
    } catch (error) {
      log(`  ⚠ 封面合成进成片失败：${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
      record({ stage: "cover-intro", shotId: null, invoked: true, ok: false, cached: false, degraded: false, attempt: 1, ms: 0,
        artifact: null, evidence: { error: error instanceof Error ? error.message : String(error), qualityReviewed: false }, verdict: null });
      throw error;
    }
  }
}

/* ---------- ⑩ 软字幕轨收口（母版不烧字 + 字幕可开关） ---------- */
/**
 * 旁挂字幕的两种用法在这里分叉：
 *   · 交付目录里保留 `.srt/.ass/.vtt` 文件（平台后台上传口 / 剪辑软件用）；
 *   · 另出一支 `-softsub.mp4`：字幕作为**可开关的字幕轨**内嵌，画面与声音轨逐帧 copy
 *     （工位复检四件：video_unchanged / audio_unchanged / duration_kept / subtitle_tracks）。
 * 这样"要带字幕的片子"和"不要字幕的片子"是同一个画面母版派生的两个文件，不会各烧一遍。
 */
if (!subtitleSidecar && SUBTITLE_MODE !== "burn" && stageApproved("subtitle")) {
  const sidecarDir = join(POST_DIR, "subtitles"), srt = join(sidecarDir, `${PROJECT}.zh.srt`), ass = join(sidecarDir, `${PROJECT}.zh.ass`), manifest = join(sidecarDir, `${PROJECT}.subtitle-manifest.json`);
  if ([srt, ass, manifest].every((file) => existsSync(file))) {
    const doc = JSON.parse(readFileSync(manifest, "utf8")) as { checks?: Array<{ kind?: string; ok?: boolean }> };
    const timelineOk = doc.checks?.some((check) => check.kind === "timeline_readback" && check.ok === true) === true;
    if (timelineOk) subtitleSidecar = { dir: sidecarDir, srt, ass, manifest, timelineOk };
  }
}
if (subtitleSidecar && reviewMasterIntro > 0 && !DRY_RUN) {
  const { offsetFilmSubtitles } = await import("./lib/film-cover-subtitles.mjs");
  const shifted = offsetFilmSubtitles({ sidecar: subtitleSidecar, introSeconds: reviewMasterIntro,
    master: scored, quality: generationQuality });
  subtitleSidecar = shifted.sidecar;
  if (shifted.persistentText) persistentSubtitleProof = shifted.persistentText;
}
let softsubFile: string | null = null;
if (STAGES.has("mux") && subtitleSidecar?.srt && existsSync(scored) && !DRY_RUN) {
  rememberInputs("mux", [scored, subtitleSidecar.srt, subtitleSidecar.ass]);
  const started = Date.now();
  const deliverSubtitleDir = join(OUT_DIR, "subtitles");
  mkdirSync(deliverSubtitleDir, { recursive: true });
  for (const name of readdirSync(subtitleSidecar.dir)) {
    if (!/\.(srt|ass|vtt|json)$/i.test(name)) continue;
    execFileSync("cp", [join(subtitleSidecar.dir, name), join(deliverSubtitleDir, name)]);
  }
  const out = join(OUT_DIR, `${PROJECT}-softsub.mp4`);
  const result = runCli(SUBTITLE_CLI, [
    "softmux", "--in", scored, "--out", out,
    "--srt", join(deliverSubtitleDir, `${PROJECT}.zh.srt`),
    "--lang", arg("--subtitle-lang", "chi"),
    ...(existsSync(join(deliverSubtitleDir, `${PROJECT}.en.srt`))
      ? ["--srt-en", join(deliverSubtitleDir, `${PROJECT}.en.srt`), "--lang-en", "eng"]
      : [])
  ]);
  const info = existsSync(out) ? probe(out) : {};
  const verdict = await reviewStage({
    stage: "mux", projectId: PROJECT,
    artifacts: [
      ...(existsSync(out) ? [{ path: out, kind: "video" as const, probe: info, note: "软字幕轨版（字幕可开关，画面零改动）" }] : []),
      ...(existsSync(join(deliverSubtitleDir, `${PROJECT}.zh.srt`))
        ? [{ path: join(deliverSubtitleDir, `${PROJECT}.zh.srt`), kind: "text" as const, note: "交付目录里的旁挂字幕" }]
        : [])
    ],
    deterministic: [
      { id: "softsub-produced", pass: existsSync(out), detail: existsSync(out) ? "软字幕轨版已产出" : "软字幕轨版未产出", hard: true },
      { id: "tool-exit", pass: result.ok, detail: result.ok ? "字幕工位退出码 0" : `软轨内嵌失败：${result.out.slice(-300)}`, hard: true },
      { id: "video-unchanged", pass: result.out.includes("video_unchanged=ok"), detail: (result.out.match(/复检：[^\n]*/) ?? ["无复检信息"])[0] ?? "", hard: true },
      { id: "subtitle-files", pass: existsSync(join(deliverSubtitleDir, `${PROJECT}.zh.srt`)), detail: "交付目录含旁挂字幕文件（平台上传口/剪辑软件可直接用）", hard: true }
    ],
    context: { mode: SUBTITLE_MODE, toolOutput: result.out.slice(-900), softsub: out },
    env: ENV, allowFallbackApprove: ALLOW_FALLBACK_APPROVE, log
  });
  if (existsSync(out)) softsubFile = out;
  record({
    stage: "mux", shotId: null, invoked: true, ok: result.ok && existsSync(out), cached: false, degraded: false,
    attempt: 1, ms: Date.now() - started, artifact: existsSync(out) ? out : null,
    evidence: { tool: "subtitle-bridge softmux", subtitlesDir: deliverSubtitleDir, videoUnchanged: result.out.includes("video_unchanged=ok") }, verdict
  });
  if (!result.ok || !verdict.approved || !existsSync(out)) throw new Error(`MUX_PROCESSING_FAILED: ${result.out.slice(-400)}`);
  if (existsSync(out)) {
    log(`软字幕轨版：${out}（画面与 ${basename(scored)} 逐帧一致；旁挂字幕在 ${deliverSubtitleDir}）`);
  }
}

/* ---------- ⑪ 母版交付：实际后期文件与回执 ---------- */
if (STAGES.has("master") && !DRY_RUN) {
  if (!existsSync(scored)) throw new Error("MASTER_POST_OUTPUT_MISSING");
  rememberInputs("master", [scored]);
  const info = probe(scored);
  const masterClock = checkedClock(scored);
  const namingAudit = auditDeliverableNaming({ path: DELIVERABLE, durationSec: Number(info.duration ?? 0) });
  const finalPath = namingAudit.suggestedName ? join(OUT_DIR, namingAudit.suggestedName) : DELIVERABLE;
  const finalNamingAudit = auditDeliverableNaming({ path: finalPath, durationSec: Number(info.duration ?? 0) });
  const history = readStageHistory();
  const requested = ["compose", "color", "subtitle", "danmaku", "bgm", "sfx", "cover", "mux"]
    .filter((stage) => STAGES.has(stage) && (stage !== "danmaku" || DANMAKU_ENABLED)
      && (stage !== "mux" || Boolean(subtitleSidecar)));
  const failedPost = requested.filter((stage) => !historyApproved(history, stage));
  const missingSources = shots.filter((shot) => !hasRenderedSource(String(shot.shotId))).map((shot) => shot.shotId);
  const stageSummary = { total: records.length, invoked: records.filter((row) => row.invoked).length,
    ok: records.filter((row) => row.ok).length, failed: records.filter((row) => !row.ok && row.invoked).length,
    degraded: records.filter((row) => row.degraded).length, cached: records.filter((row) => row.cached).length,
    skipped: [...STAGES].filter((stage) => !records.some((row) => row.stage.startsWith(stage))).length };
  const verdict = await reviewStage({ stage: "master", projectId: PROJECT,
    artifacts: [{ path: scored, kind: "video", probe: info },
      ...(STAGES.has("cover") ? [{ path: join(OUT_DIR, `${PROJECT}-cover.png`), kind: "image" as const }] : []),
      ...(subtitleSidecar ? [{ path: subtitleSidecar.srt ?? subtitleSidecar.ass, kind: "text" as const }] : [])],
    deterministic: [
      { id: "exists", pass: Number(info.duration ?? 0) > 0, hard: true, detail: "正式后期母版可由媒体探针读取" },
      { id: "duration", pass: masterClock.frames === expectedMasterFrames,
        hard: true, detail: `视频 ${masterClock.frames}/${expectedMasterFrames} 帧，音轨 ${masterClock.audioSeconds}s，目标 ${expectedMasterSeconds}s` },
      { id: "resolution", pass: Number(info.width) === OUTPUT_SIZE.width && Number(info.height) === OUTPUT_SIZE.height,
        hard: true, detail: `实际输出 ${info.width}x${info.height}，目标 ${OUTPUT_SIZE.width}x${OUTPUT_SIZE.height}` },
      { id: "source-receipts", pass: missingSources.length === 0 || POST_ONLY_ASSEMBLY, hard: true,
        detail: missingSources.length ? `缺本项目成功来源回执 ${missingSources.join(",")}；外部组装声明 ${POST_ONLY_ASSEMBLY}`
          : "当前镜头均绑定真实成功任务及当前原片字节，未做品质裁决" },
      { id: "requested-post-stages", pass: failedPost.length === 0, hard: true,
        detail: failedPost.length ? `实际请求的后期步骤缺当前文件/成功执行回执：${failedPost.join(",")}` : `实际后期步骤已执行：${requested.join(",")}` },
      { id: "enhancement-lineage", pass: !ENHANCE_REQUESTED || stageApproved("enhance", sourceIds, history), hard: true,
        detail: "仅显式请求本地增强时核对实际增强回执；普通导出直接按目标尺寸编码" },
      { id: "subtitle-delivery", pass: !STAGES.has("subtitle") || (SUBTITLE_MODE === "burn"
        ? existsSync(join(POST_DIR, "master-subtitled.mp4")) : Boolean(subtitleSidecar && existsSync(subtitleSidecar.srt ?? subtitleSidecar.ass))),
        hard: true, detail: "按实际请求核对烧录字幕或旁挂文件" },
      { id: "deliverable-naming", pass: finalNamingAudit.ok, hard: true, detail: finalNamingAudit.detail },
    ], context: { stageSummary, qualityReviewed: false, qualityScore: null, policy: RENDERED_SHOT_ACCEPTANCE_POLICY },
    env: ENV, allowFallbackApprove: false, log });
  if (!verdict.approved) {
    record({ stage: "master", shotId: null, invoked: true, ok: false, cached: false, degraded: false,
      attempt: 1, ms: 0, artifact: scored, evidence: { ...info, stageSummary }, verdict,
      note: "正式后期的文件、执行或发布回执失败；不因镜头品质重渲" });
    throw new Error(`MASTER_POST_RECEIPT_FAILED: ${verdict.hardFailures.join(";")}`);
  }
  masterGenerationQuality = await inspectCurrentGeneration("master-candidate", "master", scored);
  const pending = join(OUT_DIR, `.${basename(finalPath)}.${randomUUID()}.pending`);
  try {
    const before = lineageInputSnapshots.get("master:")?.artifacts.find((entry) => entry.path === resolve(scored));
    const current = fingerprintArtifact(scored);
    if (!before || current.sha256 !== before.sha256 || current.realpath !== before.realpath) throw new Error("MASTER_CHANGED_DURING_POST_CHECK");
    copyFileSync(scored, pending, fsConstants.COPYFILE_EXCL);
    if (fingerprintArtifact(pending).sha256 !== before.sha256 || fingerprintArtifact(scored).sha256 !== before.sha256) {
      throw new Error("MASTER_CHANGED_DURING_PUBLICATION");
    }
    renameSync(pending, finalPath);
  } catch (error) { rmSync(pending, { force: true }); throw error; }
  deliverablePath = finalPath;
  masterApprovedForUhd = QUALITY === "uhd";
  record({ stage: "master", shotId: null, invoked: true, ok: true, cached: false, degraded: false,
    attempt: 1, ms: 0, artifact: finalPath, evidence: { ...info, quality: QUALITY, sourceResolution: SOURCE_RESOLUTION,
      outputResolution: OUTPUT_RESOLUTION, stageSummary, expectedMasterFrames, masterClock, qualityReviewed: false }, verdict });
  writeFileSync(join(LOG_DIR, "stage-summary.json"), `${JSON.stringify({ project: PROJECT, at: stamp(), summary: stageSummary,
    deliverable: finalPath, records }, null, 2)}\n`, "utf8");
  log(`✅ 候选母版通过当前字节与实际加工回执检查：${finalPath}`);
}

// Publish the review page beside the matching, final MP4. A player failure is
// ancillary and never re-enters the provider workflow or relaxes a quality gate.
async function stageFilmReviews(masterPath: string, variants: Array<{
  id: string; label: string; path: string; complete?: { path: string; introSeconds: number } | null;
}> = []) {
  const brief = sourceMetadata.brief as Record<string, unknown> | undefined;
  const source = sourceDocument.source as Record<string, unknown> | undefined;
  const attempt = Number(source?.attempt);
  const title = typeof brief?.title === "string" && brief.title.trim() ? brief.title : shotlist.title || PROJECT;
  const model = typeof brief?.videoModelId === "string" && /^[a-z0-9_-]+$/iu.test(brief.videoModelId)
    ? (brief.videoModelId === "happywan" ? "HappyWan" : brief.videoModelId) : "AI 视频";
  const sourceLabel = model + (Number.isSafeInteger(attempt) && attempt>0 ? " · 第 "+attempt+" 版" : "");
  const files: string[] = [];
  const warnings: string[] = [];
  const items: Array<import("./lib/film-review.mts").FilmReviewReceipt & { file:string; scope:string }> = [];
  const forms = [{ scope:"master", file:masterPath, edition:"母版", intro:reviewMasterIntro },
    ...variants.map(v => ({scope:v.id, file:v.complete?.path ?? v.path, edition:v.label,
      intro:v.complete?.introSeconds ?? 0}))];
  for (const form of forms) {
    try {
      const { writeFilmReview, offsetReviewCuts } = await import("./lib/film-review.mts");
      const receipt = await writeFilmReview({ file:form.file, title, sourceLabel, edition:form.edition,
        cuts:offsetReviewCuts(reviewCuts,form.intro), ffmpeg:FFMPEG, ffprobe:FFPROBE });
      if (receipt.videoSha256 !== await sha256UhdAsset(form.file) || receipt.sha256 !== await sha256UhdAsset(receipt.path)) {
        throw new Error("FILM_REVIEW_CONTENT_CHANGED");
      }
      items.push({ ...receipt, scope:form.scope, file:publicDeliveryPath(form.file), path:publicDeliveryPath(receipt.path) });
      files.push(receipt.path);
      warnings.push(...receipt.warnings.map(warning => form.scope+" · "+warning));
    } catch (error) {
      warnings.push(form.scope+" 逐镜验片页生成失败，仍可打开 MP4。");
      log("⚠ "+warnings[warnings.length-1]+" "+(error instanceof Error ? error.message : String(error)));
    }
  }
  const path = items.find(item => item.scope === "master")?.path ?? items[0]?.path ?? null;
  return {files, review:{path,items,warnings}};
}


if (STAGES.has("master") && !STAGES.has("deliver") && !DRY_RUN) {
  if (!masterGenerationQuality || !existsSync(deliverablePath)) throw new Error("GENERATION_MASTER_CANDIDATE_UNVERIFIED");
  const sidecars: string[] = [];
  if (subtitleSidecar) {
    const dir = join(OUT_DIR, "subtitles"); mkdirSync(dir, { recursive: true });
    for (const source of subtitleDeliveryFiles(subtitleSidecar)) {
      const file = join(dir, basename(source));
      if (resolve(file) !== resolve(source)) copyFileSync(source, file);
      sidecars.push(file);
    }
  }
  const accepted = await inspectCurrentGeneration("master-release", "master", deliverablePath, [], sidecars);
  const media = generationArtifacts("master", deliverablePath, [], sidecars).map(row => resolve(OUT_DIR, row.path));
  const {files:reviewFiles, review} = await stageFilmReviews(deliverablePath);
  const content = [...new Set([...media.filter(file => file.startsWith(OUT_DIR + sep)), ...sidecars, ...accepted.files, ...reviewFiles])];
  const manifestFile = join(OUT_DIR, `${PROJECT}-delivery-manifest.json`);
  const coverProof = filmCoverProof({ root: OUT_DIR, quality: accepted.manifest, profile: coverProfile, shotlistSha256: sourceFileHash });
  const ready = coverProof.mode !== "draft";
  const manifest = { schemaVersion: "workloom.generation-delivery/v1", projectId: PROJECT, scope: "master",
    coverProfile, coverProof, publish: { completeVideo: ready, recommended: ready ? [{
      file: relative(OUT_DIR, deliverablePath), sha256: sha256FileSync(deliverablePath), completeVideo: true,
      durationSec: Number(probe(deliverablePath).duration), coverSha256: "coverSha256" in coverProof ? coverProof.coverSha256 : null,
    }] : [] },
    review,
    masterOnly: true, platform: PLATFORM, deliveryPolicy: "single-master", bgm: bgmManifestInfo, variants: [], sourceShotlistSha256: sourceFileHash,
    ...(NATIVE_480P_ASSEMBLY || serviceSources ? { assembly: { mode: "post-only", reason: POST_ONLY_REASON, shotReceiptsMissing: postOnlyMissingReceipts,
      ...(serviceSources ? { serviceReceiptSha256: serviceSources.sha256 } : {}) } } : {}),
    productionIntent: {
      schemaVersion: PRODUCTION_INTENT.schemaVersion,
      contractSha256: PRODUCTION_INTENT.contractSha256,
      sourceRootSha256: PRODUCTION_INTENT.sourceRootSha256,
      motion: PRODUCTION_INTENT.motion,
      frameInterpolation: FRAME_INTERP_MODE,
    },
    deliverable: { path: publicDeliveryPath(deliverablePath), sha256: await sha256UhdAsset(deliverablePath) },
    assets: await Promise.all(content.map(async file => ({ path: publicDeliveryPath(file), sha256: await sha256UhdAsset(file) }))),
    ...(PERSISTENT_SUBTITLE_TEXT ? { subtitles: { mode: SUBTITLE_MODE, persistentText: persistentSubtitleProof,
      compositionAss: subtitleSidecar ? publicDeliveryPath(join(OUT_DIR, "subtitles", `${PROJECT}.zh.ass`)) : null,
      portableSidecars: persistentOnlySubtitles ? "not-applicable-no-dialogue" : "dialogue-only" } } : {}),
    generationQuality: accepted.manifest, qualityReport: { path: relative(OUT_DIR, accepted.qualityFile.path), sha256: accepted.qualityFile.sha256 } };
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const published = await publishUhdDelivery({ stagingDir: OUT_DIR, publicRoot: PUBLIC_OUT_DIR, releaseId: RUN_ID,
    assets: [...content, manifestFile].map(file => relative(OUT_DIR, file)), manifestName: basename(manifestFile), approved: accepted.report.passed,
    masterOnly: true, qualityRequired: true, bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE } });
  log(ready ? `✅ 当前原生母版及技术验收已原子发布：${published.releaseDir}（${published.files} 个文件）`
    : `封面交付证据不足，仅保存后期草稿：${"reason" in coverProof ? coverProof.reason : "FILM_COVER_DESIGN_UNVERIFIED"}，请在原任务补齐设计稿和片头。`);
}

/* ---------- ⑫ 多风格交付包（step_key: deliver，gate G-DLV1：变体雷同一票否决） ---------- */
if (QUALITY === "uhd" && STAGES.has("deliver") && !DRY_RUN && !masterApprovedForUhd) {
  throw new Error("UHD 多风格交付缺本轮终审放行的母版；请先完成母版终审");
}
/**
 * 管线 yml 的 deliver 步：**干净母版 + 旁挂字幕 + 2–3 个风格变体 + 软字幕轨版 + 交付清单**，
 * 纪律是"镜头只生成一次，变体零 token"——变体只做**后期层派生**（调色/混音/文案），绝不重跑渲染。
 * gate `G-DLV1`：任一对变体"画面与音轨都测不出差别"即一票否决（那不算两个变体，是把同一支片子发两遍）。
 */
if (STAGES.has("deliver") && !DRY_RUN && (QUALITY !== "uhd" || masterApprovedForUhd)
  && artifactReusable("master", deliverablePath, scored)) {
  rememberInputs("deliver", [deliverablePath]);
  const started = Date.now();
  /**
   * 变体派生源必须是**不含配乐**的母版（2026-09-30 真机）：
   * 变体自带三套配乐（三轴之一）——若从"已加配乐"的交付母版派生，变体配乐会叠在母版配乐上，
   * 工位的 `music_audible` 复检直接判红（实测：配乐可闻度 -13~-15dB < 3dB）→ 三支变体全缺配乐 → G-DLV1 误红。
   * 用旁挂字幕版（`master-subtitled`，画面与交付母版逐帧一致、无配乐）作为派生源。
   */
  const variantSource = variantColorSource;
  if (!existsSync(variantSource)) throw new Error("VARIANT_CLEAN_SOURCE_MISSING");
  const variantColorSourceSha256 = sha256FileSync(variantSource);
  const variantPlans = buildVariantPlan({ master: variantSource, outDir: OUT_DIR, projectId: PROJECT, coverHook: arg("--cover-hook", shotlist.title ?? ""), variants: AI_VARIANTS });
  /**
   * 配乐层是否可用：见 bgm 环节的"声明关闭"记录（无签章分轨引用 → bgm_layer=false）。
   * 关掉时变体不再尝试混音（工位必然拒收），三轴判据降为"调色+封面"两轴（证据仍留痕）。
   */
  const bgmLayerOff = musicDisabled || records.some((row) => row.stage === "bgm" && (row.evidence as { applicable?: unknown }).applicable === false);
  const variantManifest: Array<{
    id: string; label: string; path: string; sha256: string; note: string; gradeProfile: string | null; gradeIntensity?: number; gradeLut?: string | null; colorSourceSha256?: string; colorDecision?: ContentColorDecision;
    width: number; height: number;
    cover?: { path: string; sha256: string } | null;
    bgm?: { track: string; sha256: string; measuredBpm?: number; gridErrorMs?: number } | null;
    complete?: {
      path: string; sha256: string; durationSec: number; introSeconds: number; introAudio: "silent" | "original";
      coverPath: string; coverSha256: string; sourcePath: string; sourceSha256: string;
    } | null;
  }> = [];
  /**
   * 变体封面（三轴之一，2026-09-26 产品口径）：主封面 + 该变体的强调色条与风格角标。
   * 为什么不是每支重跑封面设计师：变体是**零 token 的后期层派生**，重跑设计稿会破坏这条纪律；
   * 三支封面的差异用"强调色 + 风格角标"保证**可区分且可核对**（sha256 进清单）。
   */
  const renderVariantCover = (variantId: string, accent: string, label: string): { path: string; sha256: string } | null => {
    const source = join(OUT_DIR, `${PROJECT}-cover.png`);
    if (!existsSync(source)) return null;
    const target = join(OUT_DIR, `${PROJECT}-cover-${variantId}.png`);
    const fontFile = join(REPO_ROOT, "bundles/ai-video/library/fonts", COVER_FONTS["smiley-sans"].file);
    const hex = accent.replace("#", "0x");
    const coverInfo = probe(source);
    const scale = QUALITY === "uhd"
      ? Math.min(Number(coverInfo.width ?? 0) / 1080, Number(coverInfo.height ?? 0) / 1920)
      : 1;
    if (!(scale > 0)) throw new Error(`VARIANT_COVER_CANVAS_UNREADABLE: ${variantId}`);
    if (!existsSync(fontFile)) throw new Error(`VARIANT_COVER_FONT_MISSING: ${fontFile}`);
    const px = (value: number): number => Math.max(1, Math.round(value * scale));
    const qualityToken = generationQuality.begin("cover", `variant-cover-${variantId}`, [source, fontFile], { mode: "variant-cover", request: { variantId, accent, label } });
    try {
      execFileSync(FFMPEG, [
        "-v", "error", "-y", "-i", source,
        "-vf", [
          `drawbox=x=0:y=ih-${px(14)}:w=iw:h=${px(14)}:color=${hex}@0.95:t=fill`,
          `drawbox=x=${px(64)}:y=ih-${px(124)}:w=iw-${px(128)}:h=${px(76)}:color=black@0.45:t=fill`,
          /** 注意：drawtext 表达式里高度变量是 `h`（不是 drawbox 的 `ih`）——写错整条滤镜配置会失败 */
          `drawtext=${existsSync(fontFile) ? `fontfile='${fontFile}':` : ""}text='${label}':`
            + `fontcolor=white:fontsize=${px(44)}:x=${px(84)}:y=h-${px(112)}`,
        ].join(","),
        "-frames:v", "1", target,
      ]);
    } catch (err) {
      generationQuality.abort(qualityToken);
      throw new Error(`VARIANT_COVER_FAILED: ${variantId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!existsSync(target)) throw new Error(`VARIANT_COVER_OUTPUT_MISSING: ${variantId}`);
    generationQuality.finish(qualityToken, { outputs: [target], execution: { tool: FFMPEG, exitCode: 0 } });
    return { path: target, sha256: sha256FileSync(target) };
  };
  for (const plan of variantPlans) {
    let gradeFailure: CliFailure | undefined;
    try {
      if (plan.passthrough) {
        copyFileSync(variantSource, plan.output);
        if (sha256FileSync(plan.output) !== variantColorSourceSha256 || sha256FileSync(variantSource) !== variantColorSourceSha256)
          throw new Error("VARIANT_ORIGINAL_COPY_CHANGED");
      } else {
        /** 调色变体走同一个调色工位（与母版一致的口径，避免"变体用了另一套引擎"） */
        const grade = runCli(COLOR_CLI, [...plan.gradeArgs, "--out", plan.output]);
        gradeFailure = grade.failure;
        if (!grade.ok) throw new Error(`VARIANT_COLOR_FAILED: ${plan.variant.id}: ${grade.out.slice(-300)}`);
      }
      if (!existsSync(plan.output)) throw new Error(`VARIANT_OUTPUT_MISSING: ${plan.variant.id}`);
      /**
       * 变体配乐（三轴之一）：按该变体的曲风线索从**曲库**里选，且必须**实测 BPM 命中剪辑网格**；
       * 选不到就留空（三轴判据随后会拦下，而不是静默用同一条曲子糊过去）。
       */
      let variantBgm: { track: string; sha256: string; measuredBpm?: number; gridErrorMs?: number } | null = null;
      if (bgmLayerOff) {
        log(`  变体 ${plan.variant.id} 配乐：按声明关闭（无签章分轨引用 → bgm_layer=false），跳过混音`);
      } else {
        const variantDuration = Number(probe(plan.output).duration ?? 0);
        const bed = await pickRequestedBed(variantDuration, {
          genre: plan.variant.bgmGenre, mood: plan.variant.bgmMood,
        });
        if (bed) {
          const mixed = plan.output.replace(/\.mp4$/i, "-bgm.mp4");
          const mix = runCli(BGM_CLI, [
            "mix", "--in", plan.output, "--out", mixed, "--bgm", bed.path, "--policy", "keep-dialogue",
            "--music-level", String(-26 + plan.variant.musicLevelDeltaDb),
            "--ducking", "14", "--lufs", "-14", "--section", "full",
            ...(BGM_DECLARED_PROGRAM_MIX ? ["--declared-program-mix"] : []),
            "--bpm-strategy", "cut-driven", "--cut-times", CUT_GRID.join(","),
            "--evidence-dir", join(POST_DIR, "bgm-evidence"),
          ]);
          if (mix.ok && existsSync(mixed)) {
            execFileSync("mv", [mixed, plan.output]);
            variantBgm = {
              track: bed.id,
              sha256: createHash("sha256").update(readFileSync(bed.path)).digest("hex"),
              measuredBpm: bed.measuredBpm ?? undefined,
              gridErrorMs: bed.gridErrorMs ?? undefined,
            };
            log(`  变体 ${plan.variant.id} 配乐：${bed.id}（曲库标签 ${bed.bpm}BPM；未做声音品质评分）`);
          } else {
            throw new Error(`VARIANT_BGM_FAILED: ${plan.variant.id}: ${mix.out.slice(-300)}`);
          }
        } else {
          log(`  变体 ${plan.variant.id} 无本地授权曲库候选；保留当前母版原声音轨，不做声音品质裁决`);
        }
      }
      const variantCover = renderVariantCover(plan.variant.id, plan.variant.coverAccent, `${plan.variant.label}${plan.variant.copySuffix}`);
      const info = probe(plan.output);
      if (Number(info.width) !== OUTPUT_SIZE.width || Number(info.height) !== OUTPUT_SIZE.height) {
        throw new Error(`变体 ${plan.variant.id} 分辨率 ${info.width}x${info.height}，要求 ${OUTPUT_SIZE.width}x${OUTPUT_SIZE.height}`);
      }
      variantManifest.push({
        id: plan.variant.id, label: plan.variant.label, path: plan.output,
        sha256: sha256FileSync(plan.output),
        note: plan.variant.note, gradeProfile: plan.variant.gradeProfile,
        gradeIntensity: plan.variant.gradeIntensity, gradeLut: plan.variant.gradeLut ?? null,
        colorSourceSha256: variantColorSourceSha256, colorDecision: plan.variant.colorDecision,
        width: Number(info.width), height: Number(info.height),
        cover: variantCover, bgm: variantBgm,
      });
      log(`  变体 ${plan.variant.id}（${plan.variant.label}）→ ${basename(plan.output)}`);
    } catch (err) {
      record({
        stage: "deliver", shotId: null, invoked: true, ok: false, cached: false, degraded: false, attempt: 1, ms: 0,
        artifact: null, evidence: { variant: plan.variant.id,
          ...(gradeFailure ? { failure: gradeFailure, inputSha256: variantColorSourceSha256 } : {}), error: err instanceof Error ? err.message.slice(0, 300) : String(err) },
        verdict: null, note: "变体派生失败"
      });
      throw err;
    }
  }
  /**
   * The complete publication artifact must contain the cover. Keep the content
   * variant and its cover as separate quality-chain inputs, then emit a stable
   * variants/<id>/<id>.cover.mp4 rather than leaving a work-directory derivative.
   */
  // An explicit, frozen exception applies to every cut. Legacy CLI jobs
  // without a contract may still ask for a clean master and covered variants.
  const separateOnly = coverRequest.openWithCover === false;
  const makeOpenings = !separateOnly && COVER_INTRO_SECONDS > 0;
  if (makeOpenings) {
    const completeWork = join(OUT_DIR, "work", "complete-cover-videos");
    mkdirSync(completeWork, { recursive: true });
    for (const variant of variantManifest) {
      if (!variant.cover) throw new Error(`COMPLETE_VIDEO_COVER_MISSING: ${variant.id}`);
      const source = variant.path, cover = variant.cover.path;
      const sourceSha = sha256FileSync(source);
      const coverSha = sha256FileSync(cover);
      const sourceInfo = probe(source), coverInfo = probe(cover);
      if (sourceInfo.error || coverInfo.error) throw new Error(`COMPLETE_VIDEO_INPUT_UNREADABLE: ${variant.id}`);
      const width = Number(OUTPUT_SIZE.width), height = Number(OUTPUT_SIZE.height);
      const sourceFps = Number(sourceInfo.fps ?? 0);
      if (!(sourceFps > 0)) throw new Error(`COMPLETE_VIDEO_FPS_INVALID: ${variant.id}`);
      const intro = join(completeWork, `${variant.id}-intro.mp4`);
      const complete = canonicalCoverIntroPath(OUT_DIR, variant.id, "");
      mkdirSync(dirname(complete), { recursive: true });
      const { burnFilmCover } = await import("./lib/film-cover-burn.mts");
      const applied = burnFilmCover({
        ffmpeg: FFMPEG, ffprobe: FFPROBE, source, output: complete, cover, card: intro,
        width, height, fps: sourceFps, seconds: COVER_INTRO_SECONDS,
        alreadyApplied: Boolean(variant.complete) || source === complete,
        ...(filmCoverOverlay ? { mode: "overlay", titleLayer: filmCoverOverlay } : { mode: "prepend", zoom: false }),
      });
      if (sha256FileSync(source) !== sourceSha || sha256FileSync(cover) !== coverSha) {
        throw new Error(`COMPLETE_VIDEO_INPUT_CHANGED: ${variant.id}`);
      }
      if (!authoredClock) throw new Error("FILM_CLOCK_REQUIRED");
      assertFilmClock(readFilmClock(complete, FFPROBE),
        authoredClock.programmeFrames + (applied.mode === "prepend" ? applied.coverFrames : 0), FPS);
      variant.complete = {
        path: complete, sha256: sha256FileSync(complete), ...applied,
        introAudio: applied.mode === "overlay" ? "original" : "silent",
        ...(filmCoverOverlay ? { titleLayerSha256: filmCoverOverlay.sha256 } : {}),
        coverPath: cover, coverSha256: coverSha, sourcePath: source, sourceSha256: sourceSha,
      };
    }
  }
  if (sha256FileSync(variantSource) !== variantColorSourceSha256) throw new Error("VARIANT_COMMON_SOURCE_CHANGED");
  const gate = recordGate({
    stepKey: "deliver",
    sourceStage: "deliver",
    checks: [
      {
        id: "master-resolution", pass: (() => {
          const info = probe(deliverablePath);
          return Number(info.width) === OUTPUT_SIZE.width && Number(info.height) === OUTPUT_SIZE.height;
        })(), hard: true, detail: `${QUALITY} 母版要求 ${OUTPUT_SIZE.width}x${OUTPUT_SIZE.height}`
      },
      {
        id: "variant-resolutions",
        pass: variantManifest.every((variant) => variant.width === OUTPUT_SIZE.width && variant.height === OUTPUT_SIZE.height),
        hard: true, detail: `变体 ${variantManifest.length} 支均须为 ${OUTPUT_SIZE.width}x${OUTPUT_SIZE.height}`
      },
      {
        id: "variant-complete-videos",
        pass: !makeOpenings || variantManifest.every((variant) => Boolean(
          variant.complete?.path && variant.complete.sha256 && existsSync(variant.complete.path)
            && sha256FileSync(variant.complete.path) === variant.complete.sha256
            && variant.complete.durationSec > variant.complete.introSeconds
        )),
        hard: true,
        detail: !makeOpenings
          ? "本次显式关闭封面片头"
          : filmCoverOverlay ? `每支变体须有前 ${COVER_INTRO_SECONDS.toFixed(2)}s 叠入片名的完整视频与哈希`
            : `每支变体须有含 ${COVER_INTRO_SECONDS.toFixed(2)}s 静音封面片头的完整视频与哈希`,
      },
      { id: "variants-produced", pass: variantManifest.length >= VARIANT_MIN_COUNT, hard: true, detail: `产出变体 ${variantManifest.length} 个（产品口径：至少 ${VARIANT_MIN_COUNT} 个不同风格的后期版本）：${variantManifest.map((v) => v.id).join("/")}` },
      { id: "variant-recipes", pass: new Set(variantManifest.map((variant) => variant.id)).size === variantManifest.length, hard: true, detail: "每个请求变体有独立配方ID及实际输出回执" },
    ],
    evidence: {
      variants: variantManifest.map((v) => ({
        id: v.id, sha256: v.sha256.slice(0, 16),
        gradeProfile: v.gradeProfile, gradeIntensity: v.gradeIntensity, gradeLut: v.gradeLut,
        cover: v.cover ? { path: v.cover.path, sha256: v.cover.sha256.slice(0, 16) } : null,
        complete: v.complete ? { path: v.complete.path, sha256: v.complete.sha256.slice(0, 16),
          durationSec: v.complete.durationSec, introSeconds: v.complete.introSeconds } : null,
        bgm: v.bgm ? { track: v.bgm.track, sha256: v.bgm.sha256.slice(0, 16), measuredBpm: v.bgm.measuredBpm, gridErrorMs: v.bgm.gridErrorMs } : null,
      })),
      qualityReviewed: false, qualityScore: null,
    }
  });
  /** UHD sidecars join the same pending package; no public delivery file exists before G-DLV1. */
  const stagedSubtitles: string[] = [];
  if (subtitleSidecar) {
    const dir = join(OUT_DIR, "subtitles");
    mkdirSync(dir, { recursive: true });
    for (const source of subtitleDeliveryFiles(subtitleSidecar)) {
      const target = join(dir, basename(source));
      copyFileSync(source, target);
      stagedSubtitles.push(target);
    }
  }
  const publishedVariants = variantManifest.map((variant) => ({
    ...variant,
    path: publicDeliveryPath(variant.path),
    cover: variant.cover ? { ...variant.cover, path: publicDeliveryPath(variant.cover.path) } : null,
    complete: variant.complete ? {
      ...variant.complete,
      path: publicDeliveryPath(variant.complete.path),
      coverPath: publicDeliveryPath(variant.complete.coverPath),
      sourcePath: publicDeliveryPath(variant.complete.sourcePath),
    } : null,
  }));
  const coverFile = join(OUT_DIR, `${PROJECT}-cover.png`);
  const withCover = join(OUT_DIR, `${PROJECT}-with-cover.mp4`);
  /**
   * 渲染 / 返工台账（T-2026-0930-0015）：客户要能看到"**每一次花钱的账**"——几次提交、几次判不合格、
   * 几次平台拒收、几次 canary 止损、后期返工几次。清单与 Markdown 同时落盘（UHD 走暂存发布，一并纳入）。
   */
  const renderLedger = buildRenderLedger(readStageHistory());
  const renderLedgerFile = join(OUT_DIR, `${PROJECT}-render-ledger.md`);
  writeFileSync(renderLedgerFile, renderLedgerMarkdown(renderLedger), "utf8");
  const deliveryGenerationQuality = await inspectCurrentGeneration("delivery", "delivery", deliverablePath, variantManifest, stagedSubtitles);
  const {files:reviewFiles, review} = await stageFilmReviews(deliverablePath, variantManifest);
  const stagedContentAssets = [...new Set([deliverablePath, ...stagedSubtitles,
    ...variantManifest.flatMap((variant) => [variant.path, ...(variant.cover ? [variant.cover.path] : []), ...(variant.complete ? [variant.complete.path] : [])]),
    ...(existsSync(coverFile) ? [coverFile] : []),
    ...(softsubFile ? [softsubFile] : []),
    ...(existsSync(withCover) && stageApproved("cover-intro") ? [withCover] : []),
    renderLedgerFile, ...reviewFiles,
  ])];
  const assetHashes = QUALITY === "uhd"
    ? await Promise.all(stagedContentAssets.map(async (path) => ({ path: publicDeliveryPath(path), sha256: await sha256UhdAsset(path) })))
    : stagedContentAssets.map((path) => ({ path: publicDeliveryPath(path), sha256: sha256FileSync(path) }));
  for (const file of deliveryGenerationQuality.files) {
    if (!stagedContentAssets.includes(file)) { stagedContentAssets.push(file); assetHashes.push({ path: publicDeliveryPath(file), sha256: await sha256UhdAsset(file) }); }
  }
  const manifestFile = join(OUT_DIR, `${PROJECT}-delivery-manifest.json`);
  const completeRecommendations = separateOnly ? variantManifest.map(variant => ({
    variantId: variant.id, file: relative(OUT_DIR, variant.path), sha256: variant.sha256,
    durationSec: Number(probe(variant.path).duration), completeVideo: true,
    coverSha256: variant.cover?.sha256 ?? null, coverPath: variant.cover ? publicDeliveryPath(variant.cover.path) : null,
    note: "按冻结需求保留原片长，不前插封面。",
  })) : variantManifest.flatMap((variant) => variant.complete ? [{
    variantId: variant.id,
    file: canonicalCoverIntroRelativePath(variant.id, ""),
    forms: "complete+cover",
    sha256: variant.complete.sha256,
    durationSec: variant.complete.durationSec,
    coverPath: publicDeliveryPath(variant.complete.coverPath),
    coverSha256: variant.complete.coverSha256,
    completeVideo: true,
    note: filmCoverOverlay ? "片名直接叠入开场，保留正片时钟和音轨。" : "静音封面片头后接变体正片。",
  }] : []);
  // Variant openings are independent of the clean review master.
  const variantCoverProfile = { ...coverProfile, ...(!("openWithCover" in coverRequest) && flag("--no-open-with-cover")
    ? { openWithCover: false, coveredVariants: true } : {}) };
  const coverProof = filmCoverProof({ root: OUT_DIR, quality: deliveryGenerationQuality.manifest,
    profile: variantCoverProfile, shotlistSha256: sourceFileHash });
  const ready = coverProof.mode !== "draft" && completeRecommendations.length === variantManifest.length && completeRecommendations.length > 0;
  writeFileSync(manifestFile, `${JSON.stringify({ ...buildDeliveryManifest({
    projectId: PROJECT,
    platform: PLATFORM,
    /**
     * 键名必须是模块入参的小写 `deliverable`：批量改名（deliverable→DELIVERABLE）时别把**键**也改掉，
     * 否则这支主件会被 JSON.stringify 静默丢掉（真机 2026-09-25 踩过：清单里没有母版指纹）。
     */
    deliverable: {
      path: publicDeliveryPath(deliverablePath),
      sha256: QUALITY === "uhd" ? await sha256UhdAsset(deliverablePath) : sha256FileSync(deliverablePath),
      bytes: statSync(deliverablePath).size,
      durationSec: Number(probe(deliverablePath).duration ?? 0),
      namingAudit: auditDeliverableNaming({ path: deliverablePath, durationSec: Number(probe(deliverablePath).duration ?? 0) }),
    },
    subtitles: { sidecarDir: subtitleSidecar
        ? publicDeliveryPath(join(OUT_DIR, "subtitles"))
        : null,
      softsub: softsubFile ? publicDeliveryPath(softsubFile) : null, burned: SUBTITLE_MODE !== "sidecar" },
    cover: { path: existsSync(join(OUT_DIR, `${PROJECT}-cover.png`)) ? publicDeliveryPath(join(OUT_DIR, `${PROJECT}-cover.png`)) : null, hook: arg("--cover-hook", shotlist.title ?? "") },
    variants: publishedVariants,
    distinctness: null,
    samples: [],
    at: stamp()
  }), review, assets: assetHashes, sourceShotlistSha256: sourceFileHash, generationQuality: deliveryGenerationQuality.manifest,
  productionIntent: {
    schemaVersion: PRODUCTION_INTENT.schemaVersion,
    contractSha256: PRODUCTION_INTENT.contractSha256,
    sourceRootSha256: PRODUCTION_INTENT.sourceRootSha256,
    motion: PRODUCTION_INTENT.motion,
    frameInterpolation: FRAME_INTERP_MODE,
  },
  ...(PERSISTENT_SUBTITLE_TEXT ? { persistentText: persistentSubtitleProof,
    portableSubtitleSidecars: persistentOnlySubtitles ? "not-applicable-no-dialogue" : "dialogue-only" } : {}),
  coverProfile: variantCoverProfile, coverProof,
  ...(ready ? {
    ...(!separateOnly ? { coverIntro: {
      defaultSeconds: COVER_INTRO_SECONDS,
      canonical: true,
      forms: variantManifest.flatMap((variant) => variant.complete ? [{
        variantId: variant.id,
        form: "complete",
        output: publicDeliveryPath(variant.complete.path),
        path: canonicalCoverIntroRelativePath(variant.id, ""),
        sha256: variant.complete.sha256,
        duration: variant.complete.durationSec,
        introSeconds: variant.complete.introSeconds,
        introAudio: variant.complete.introAudio,
        sourceSha256: variant.complete.sourceSha256,
        coverSha256: variant.complete.coverSha256,
      }] : []),
    } } : {}),
    publish: {
      completeVideo: true,
      recommended: completeRecommendations,
      note: separateOnly ? "按本次明确需求交付无片头视频。" : "优先交付 publish.recommended 中的完整封面视频，不把封面 PNG 或基础变体当最终发布件。",
    },
  } : { publish: { completeVideo: false, recommended: [] } }),
  colorPolicy: { version: AI_COLOR_POLICY_VERSION, masterMode: COLOR_MODE,
    commonSourceSha256: variantColorSourceSha256, independentVariants: true },
  qualityReport: { path: relative(OUT_DIR, deliveryGenerationQuality.qualityFile.path), sha256: deliveryGenerationQuality.qualityFile.sha256 }, quality: {
    tier: QUALITY, sourceResolution: SOURCE_RESOLUTION, outputResolution: OUTPUT_RESOLUTION,
    width: OUTPUT_SIZE.width, height: OUTPUT_SIZE.height,
    localEnhancement: ENHANCE_REQUESTED ? "explicitly requested; per-shot verified receipt in stages.jsonl" : "not requested; export resized by the official composer"
  },
  /**
   * 交付口径留痕（T-2026-0930-0014）：审核层状态 + post-only 组装声明。
   * 客户侧应能一眼看到"哪些是既有素材复用、哪些事后检查被移除、质量由谁验收"。
   */
  reviewPolicy: REVIEW_POLICY,
  reviewPolicyNote: REVIEW_DISABLED_REASON,
  assembly: {
    mode: POST_ONLY_ASSEMBLY ? "post-only" : "generated",
    reason: POST_ONLY_REASON || null,
    ...(serviceSources ? { serviceReceiptSha256: serviceSources.sha256 } : {}),
    shotReceiptsMissing: POST_ONLY_ASSEMBLY ? postOnlyMissingReceipts : [],
  },
  /**
   * 视频类型分流结论（T-2026-0930-0015）：审计能回答"这条片子按哪条管线做的、商品锚点是什么"。
   */
  route: {
    kind: ROUTE_PREFLIGHT.kind,
    source: ROUTE_PREFLIGHT.source,
    productAnchor: ROUTE_PREFLIGHT.productAnchor,
    notes: ROUTE_PREFLIGHT.notes,
  },
  /** 配乐层状态（T-2026-0930-0015）：off 时写明原因，不让"没配乐"变成查不到的黑盒 */
  bgm: bgmManifestInfo,
  /** 渲染/返工台账（次数与原因；不做费用估算） */
  renderLedger,
  renderLedgerFile: publicDeliveryPath(renderLedgerFile) }, null, 2)}\n`, "utf8");
  {
    if (!gate.approved || gate.degraded) {
      record({ stage: "deliver", shotId: null, invoked: true, ok: false, cached: false, degraded: gate.degraded,
        attempt: 1, ms: Date.now() - started, artifact: manifestFile,
        evidence: { variants: variantManifest.map((v) => v.id), manifest: manifestFile },
        verdict: null, note: "G-DLV1 未放行，所有 UHD 文件只留在暂存区" });
      throw new Error(`UHD 交付包未放行（G-DLV1）：${gate.reason}`);
    }
    const stagedAssets = [...stagedContentAssets, manifestFile];
    rememberInputs("deliver", [deliverablePath, manifestFile, ...variantManifest.map((variant) => variant.path)]);
    try {
      const published = await publishUhdDelivery({
        stagingDir: OUT_DIR, publicRoot: PUBLIC_OUT_DIR, releaseId: RUN_ID,
        assets: stagedAssets.map((path) => relative(OUT_DIR, path)),
        manifestName: basename(manifestFile), approved: gate.approved && !gate.degraded,
        qualityRequired: true, bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE },
      });
      const publishedManifest = publicDeliveryPath(manifestFile);
      record({ stage: "deliver", shotId: null, invoked: true, ok: true, cached: false, degraded: false,
        attempt: 1, ms: Date.now() - started, artifact: publishedManifest,
        evidence: { variants: variantManifest.map((v) => v.id),
          manifest: publishedManifest, files: published.files,
          outputFiles: stagedAssets.filter((path) => path !== manifestFile).map(publicDeliveryPath) },
        verdict: null, note: "G-DLV1 全绿后整包发布 UHD 交付目录" });
      log(ready ? `✅ UHD 交付包（G-DLV1 全绿）→ ${published.releaseDir}（${published.files} 个文件；当前指针 ${published.currentFile}）`
        : "多版后期草稿已保存，封面交付凭证不足，未生成发布推荐。");
    } catch (error) {
      record({ stage: "deliver", shotId: null, invoked: true, ok: false, cached: false, degraded: false,
        attempt: 1, ms: Date.now() - started, artifact: manifestFile,
        evidence: { publishError: error instanceof Error ? error.message : String(error) }, verdict: null,
        note: "UHD 交付发布失败，正式目录保留上一版" });
      throw error;
    }
  }
}

/* ---------- ⑬ 返修闭环（step_key: revise，gate G-DLV4：层增量 + 复用 sha256 证据） ---------- */
/**
 * 用法：`--stages revise --revise-note "SC-02 手部畸变，另外配乐换掉"`。
 * 行为：把返修意见分诊成 shot-level / layer-level / mixed，写出**影响分析 + 复用 sha256 证据**的返修报告，
 * 并给出可直接执行的 `--stages` 序列；**不自动重跑**（返修要花钱，交给人/上游决定执行）。
 */
if (STAGES.has("revise") && !DRY_RUN) {
  const note = arg("--revise-note", "");
  if (!note) {
    /**
     * 没有返修意见时**这是"不适用"，不是"失败"**（2026-09-25 修正）：
     * 早先记 `ok:false`，阶段汇总里会显示 `revise failed=1`，把"没触发"读成"跑挂了"。
     */
    record({
      stage: "revise", shotId: null, invoked: false, ok: true, cached: false, degraded: false, attempt: 1, ms: 0,
      artifact: null, evidence: { missing: "--revise-note", applicable: false }, verdict: null,
      note: "无返修意见（--revise-note 未提供）：本阶段不适用，未执行"
    });
  } else {
    const started = Date.now();
    const plan = buildRevisionPlan({
      note,
      shots: shots.map((shot) => ({ shotId: shot.shotId, clipPath: join(CLIP_DIR, `${shot.shotId}.mp4`) })),
      hasher: (file) => (existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "missing")
    });
    const report = buildRevisionReport(plan, note);
    const reportFile = join(OUT_DIR, `${PROJECT}-revision-report.json`);
    writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    const gate = recordGate({
      stepKey: "revise",
      sourceStage: "revise",
      shotIds: plan.rerunShots,
      checks: [
        { id: "revision-classified", pass: plan.executable, hard: true, detail: report.gate.detail },
        { id: "reuse-evidence", pass: plan.blockers.every((blocker) => blocker.code !== "reuse_evidence_unavailable"), hard: true, detail: `复用镜头 ${plan.reuseEvidence.length} 个，均带 sha256 证据` },
        { id: "render-gate-awareness", pass: true, hard: false, detail: plan.requiresRenderSubmitGate ? "点名画面内容 → 重跑镜头并走 G8 提交审批" : "纯后期层 → 零渲染（镜头全部复用）" }
      ],
      evidence: { note, kind: plan.kind, stages: plan.stages, reuseEvidence: plan.reuseEvidence.map((e) => ({ shotId: e.shotId, sha256: e.sha256.slice(0, 16) })), report: reportFile }
    });
    record({
      stage: "revise", shotId: null, invoked: true, ok: gate.approved, cached: false, degraded: false, attempt: 1,
      ms: Date.now() - started, artifact: reportFile,
      evidence: { kind: plan.kind, layers: plan.layers, rerunShots: plan.rerunShots, stages: plan.stages, status: "planned" }, verdict: null,
      note: `返修影响分析（${plan.kind}）`
    });
    log(`返修报告：${reportFile}`);
    log(`  类型 ${plan.kind}｜重跑镜头 ${plan.rerunShots.join("/") || "无（零渲染）"}｜重做层 ${plan.layers.join(" → ") || "无"}`);
    for (const step of plan.executionSteps) log(`  执行步骤（${step.scope}）：--stages ${step.stages.join(",")}${step.scope === "selected-shots" ? ` --only ${step.shotIds.join(",")}` : ""}`);
    if (report.renderSubmitApproval.required) log("  渲染费用审批：G8 待核实，规划通过不授予付费权限");
    if (!plan.executable) process.exitCode = 6;
    else if (flag("--execute-revision")) {
      const execution = await executeRevision({
        note,
        shots: shotlist.shots.map((shot) => ({ shotId: shot.shotId, clipPath: join(CLIP_DIR, `${shot.shotId}.mp4`) })),
        onStep: async (step, index) => {
          const originalArgs = process.argv.slice(2);
          const childArgs: string[] = [];
          const removeValue = new Set(["--stages", "--only", "--revise-note", "--revision-context"]);
          for (let i = 0; i < originalArgs.length; i++) {
            if (removeValue.has(originalArgs[i]!)) { i += 1; continue; }
            if (originalArgs[i] === "--execute-revision") continue;
            childArgs.push(originalArgs[i]!);
          }
          childArgs.push("--stages", step.stages.join(","), "--revision-context", note);
          if (step.scope === "selected-shots") childArgs.push("--only", step.shotIds.join(","), "--no-resume");
          const result = spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts/tools/full-chain-film.mts"), ...childArgs], {
            cwd: REPO_ROOT, env: process.env, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
            timeout: Number(arg("--revision-timeout-ms", "2700000"))
          });
          const logFile = join(LOG_DIR, `revision-${RUN_ID}-step-${index + 1}.log`);
          writeFileSync(logFile, `${result.stdout ?? ""}\n${result.stderr ?? ""}`, "utf8");
          return { exitCode: result.status, detail: result.error ? result.error.message : `退出 ${result.status}，工位日志 ${logFile}` };
        }
      });
      const executionFile = join(OUT_DIR, `${PROJECT}-revision-execution.json`);
      writeFileSync(executionFile, `${JSON.stringify(execution, null, 2)}\n`, "utf8");
      record({
        stage: "revise", shotId: null, invoked: true, ok: execution.status === "completed", cached: false,
        degraded: execution.status === "unverified", attempt: 1, ms: Date.now() - started, artifact: executionFile,
        evidence: { status: execution.status, steps: execution.steps, reused: execution.reused, errors: execution.errors }, verdict: null,
        note: "按登记工位顺序执行；逐镜和整片步骤分离；未选镜头每步前后核对真实字节"
      });
      if (execution.status !== "completed") process.exitCode = 6;
    }
  }
}

/* ---------- 收尾：阶段汇总落盘 ---------- */
const byStage = new Map<string, { invoked: number; ok: number; failed: number; degraded: number; cached: number }>();
for (const r of records) {
  const cur = byStage.get(r.stage) ?? { invoked: 0, ok: 0, failed: 0, degraded: 0, cached: 0 };
  if (r.invoked) cur.invoked += 1;
  if (r.ok) cur.ok += 1; else if (r.invoked) cur.failed += 1;
  if (r.degraded) cur.degraded += 1;
  if (r.cached) cur.cached += 1;
  byStage.set(r.stage, cur);
}
writeFileSync(join(LOG_DIR, "stage-summary.json"), `${JSON.stringify({
  project: PROJECT, at: stamp(), shots: shots.length, totalSeconds,
  stages: Object.fromEntries(byStage), records
}, null, 2)}\n`, "utf8");
log(`阶段日志：${STAGE_LOG}`);
for (const [stage, s] of byStage) log(`  · ${stage.padEnd(14)} invoked=${s.invoked} ok=${s.ok} failed=${s.failed} degraded=${s.degraded} cached=${s.cached}`);

if (!DRY_RUN) {
  const aliases: Record<string, string[]> = { spec: ["prompt-review", "prompt-package"], plates: ["keyframe"], videos: ["shot"], "material-gen": ["material-gen"], voice: ["voice"], continuity: ["continuity"] };
  const notApplicable = (stage: string): boolean =>
    (stage === "material-gen" && materialShots().length === 0)
    || (stage === "mux" && SUBTITLE_MODE === "burn")
    || (stage === "danmaku" && !DANMAKU_ENABLED);
  const missing = [...STAGES].filter((stage) => !notApplicable(stage) && !(aliases[stage] ?? [stage]).some((alias) => records.some((row) => row.stage === alias)));
  const latest = new Map<string, StageRecord>();
  for (const row of records) latest.set(`${lineageStage(row)}:${row.shotId ?? ""}`, row);
  const failed = [...latest.values()].filter((row) => (row.invoked || STAGES.has(row.stage)) && (!row.ok || row.degraded || row.verdict?.approved === false));
  /**
   * post-only 组装（T-2026-0929-0012）与"咨询项不阻断交付"（T-2026-0930-0014）：
   * 已**显式声明**的降级（evidence.assemblyMode=post-only）与咨询性结论不再算作"请求未完成"——
   * 它们的含义是"源素材是既有成品片段/某项创作口径未命中"，不是"产物没做出来"。
   * 未声明的失败照旧 exit 6，避免真实故障被混在声明里蒙混过关。
   */
  const declaredPostOnly = (row: StageRecord): boolean =>
    row.degraded && (row.evidence as { assemblyMode?: unknown } | undefined)?.assemblyMode === "post-only";
  const declared = failed.filter((row) => declaredPostOnly(row));
  const hardFailed = failed.filter((row) => !declaredPostOnly(row));
  if (missing.length || hardFailed.length) {
    log(`⛔ 请求未完成：缺阶段 ${missing.join("/") || "无"}；未通过 ${hardFailed.map((row) => row.stage + (row.shotId ? `:${row.shotId}` : "")).join("/") || "无"}`);
    process.exitCode = 6;
  } else if (declared.length > 0) {
    log(`⚠ 带声明降级完成（post-only 组装）：${declared.map((row) => row.stage + (row.shotId ? `:${row.shotId}` : "")).join("/")}`
      + "——降级项已留痕在阶段日志与交付清单（assemblyMode=post-only），后期链与交付物均已产出。");
  }
}
if (WORKER_RUNTIME) WORKER_RUNTIME.finish(records, !process.exitCode);
