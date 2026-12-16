import { createRequire } from "node:module";
import { assertNoSpokenPromptPackage } from "./frozen-speech-policy.js";

/** The scene plan guides composition. Only a frozen segment contract fixes cuts. */
type Row = Record<string, unknown>;

interface SceneBeat {
  id: string;
  duration: number;
  purpose: string;
  actions: string[];
}

export interface NarrativeShotOrigin {
  sourceSceneId?: string;
  sourceSeconds?: number;
  sourceActionCount?: number;
  /** Temporal overlap is independent of what the writer says the shot depicts. */
  sceneOverlaps?: Array<{ sceneId: string; seconds: number }>;
}

function record(value: unknown): Row | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

/** Read only the current host's validated scene contract, never fields from the screenplay response. */
function readBeats(contract: unknown): SceneBeat[] {
  if (contract === undefined) return [];
  const scenes = record(contract)?.scenes;
  if (!Array.isArray(scenes) || !scenes.length) throw new Error("DURATION_SCENE_PLAN_INVALID: 上游场景计划缺失");
  return scenes.map((value, index) => {
    const row = record(value);
    const id = index === 0 ? "opening" : index === scenes.length - 1 ? "ending" : `scene-${index}`;
    if (row?.id !== id || typeof row.duration !== "number" || !Number.isFinite(row.duration) || row.duration <= 0
        || typeof row.purpose !== "string" || !row.purpose.trim() || !Array.isArray(row.actions) || !row.actions.length) {
      throw new Error(`DURATION_SCENE_PLAN_INVALID: 第 ${index + 1} 段来源或时长无效`);
    }
    const actions = row.actions.map(item => {
      const text = record(item)?.description;
      if (typeof text !== "string" || !text.trim()) throw new Error("DURATION_SCENE_PLAN_INVALID: 上游动作缺失");
      return text;
    });
    return { id, duration: row.duration, purpose: row.purpose, actions };
  });
}

/** Use the installed guard, including the scoped platform profile, at both review and delivery. */
export function nativePackageCheck(shots: unknown[], targetDuration?: number) {
  const guard = createRequire(import.meta.url)(
    "../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-delivery-guard.js"
  ) as { PromptDeliveryGuard: new () => {
    verifyPackage(list: unknown[], options: { targetDuration?: number }): { pass: boolean; issues: string[] };
  } };
  return new guard.PromptDeliveryGuard().verifyPackage(shots, { targetDuration });
}

/** Frozen marketing layouts use their own verifier. Do not invent replacement cuts. */
export function assertNarrativeRhythm(shots: unknown): void {
  if (!Array.isArray(shots) || !shots.length || !shots.every(shot => {
    const duration = record(shot)?.duration;
    return typeof duration === "number" && Number.isFinite(duration) && duration > 0;
  })) throw new Error("DURATION_PACKAGE_INVALID: 无法核验逐镜时长");
  const issue = nativePackageCheck(shots).issues.find(item => /^全部\d+个镜头时长相同/u.test(item));
  if (issue) throw new Error("DURATION_PACKAGE_UNIFORM: " + issue);
}

// Check authored values, never JSON keys or generated template headings. Omit
// only complete negative clauses, so a following instruction still blocks.
const speechCue = /台词|人声|口播|配音|旁白|画外音|对白|对话|独白|说话|讲话|说出|念出|朗读|低语|耳语|喊出|唱出|(?:说|喊|念|唱|道)\s*(?:道|[:：“「『"])|\b(?:voice[ -]?over|narration|spoken|dialogue|says?|speaks?)\b/iu;
const negativeLead = /^(?:全片|全程|本片|本镜|本场)?(?:无|零|禁止|没有|不要|不加|不做|不设|不使用|不添加|不新增|不得出现|不出现|不含|不需要)(?:任何)?/u;
const excludedItem = /^(?:可辨识的?)?(?:台词|人声|口播|配音|旁白|画外音|对白|对话|独白|说话|字幕卡?|标题卡?|字卡|配乐|音乐|背景音乐)$/u;

function isNegativeList(clause: string): boolean {
  const lead = negativeLead.exec(clause);
  if (!lead) return false;
  // A single negation can govern several nouns. Any extra verb, quoted
  // line, exception or unknown object keeps the original conflict check.
  return clause.slice(lead[0].length).split(/、|以及|和|与|及|或/u)
    .every(item => excludedItem.test(item.trim()));
}

function hasSpeechCue(value: unknown): boolean {
  if (typeof value === "string") {
    if (/[“「『"][^”」』"]+[。！？!?][”」』"]/u.test(value)) return true;
    return value.split(/[，,。；;\n]/u).some(clause => {
      if (isNegativeList(clause.trim())) return false;
      return clause.split("、").some(part => speechCue.test(part) && !isNegativeList(part.trim()));
    });
  }
  return !!value && typeof value === "object" && Object.values(value).some(hasSpeechCue);
}

/** Owned by one Studio invocation. The native adapter preserves scene_id but drops source_scene_id. */
export class NarrativeTiming {
  private beats?: SceneBeat[];
  private complete = false;
  private readonly origins = new Map<string, SceneBeat>();

  constructor(private readonly currentContract: () => unknown) {}

  private silentPortrait = false;

  get approvedNoDialogue(): boolean { return this.silentPortrait; }

  /** Called only on the private, consent-bound portrait run, after the native G4 verdict. */
  bindApprovedPortraitSpeech(prd: unknown, verdict: unknown, originalIntent: unknown): void {
    this.silentPortrait = false;
    const review = record(verdict);
    if (review?.approved !== true) return;
    const plan = record(record(prd)?.scenePlan)?.scenes;
    const contract = this.currentContract();
    const scenes = record(contract)?.scenes;
    const beats = readBeats(contract);
    if (review.prd !== prd || (review.suggestions != null && (!Array.isArray(review.suggestions) || review.suggestions.length))
      || !Array.isArray(plan) || !Array.isArray(scenes) || !beats.length || plan.length !== beats.length
      || !beats.every((beat, i) => {
        const scene = record(plan[i]);
        return scene?.sceneId === beat.id && scene.sequence === i + 1 && scene.duration === beat.duration
          && Object.hasOwn(scene, "dialogue") && typeof scene.dialogue === "string";
      })) {
      throw new Error("PRD_SPEECH_CONFLICT: 无法逐场核对本轮 G3、G4 的来源、顺序、时长和台词，禁止沿用未审版本");
    }
    // Never suppress a spoken line. Mixed plans keep the existing speech checks and timing floors.
    if (plan.some(scene => scene.dialogue !== "")) return;
    assertNoSpokenPromptPackage(scenes, "G3");
    assertNoSpokenPromptPackage(plan, "G4");
    if (hasSpeechCue(originalIntent) || hasSpeechCue(scenes) || plan.some(scene => hasSpeechCue(scene.audioRequirements))) {
      throw new Error("PRD_SPEECH_CONFLICT: 原文、场景或声音说明含发声要求，与逐场空台词不一致");
    }
    this.silentPortrait = true;
  }

  private scenes(): SceneBeat[] {
    return this.beats ??= readBeats(this.currentContract());
  }

  prompt(original: string, min: number, max: number): string {
    const beats = this.scenes();
    const pattern = /^3\. 场景数量建议 5-7 个，总时长严格等于 (.+) 秒$/gm;
    if ([...original.matchAll(pattern)].length !== 1) throw new Error("DURATION_PROMPT_UNVERIFIED: 原生剧本镜数指令已变化");
    const bound = original.replace(pattern,
      `3. 依据动作与叙事节奏自主决定镜数，每镜 ${min}–${max} 整秒，总时长严格等于 $1 秒`);
    return bound + "\n\n## 逐镜节奏\n"
      + "为每镜提供唯一 scene_id 和连续的 timing.start、timing.duration、timing.end。"
      + "根据动作起落、信息揭示、观众辨认细节和情绪停顿所需时间决定切点。短促反应可用短镜，复杂连续动作须留足时间，不按镜数均分。"
      + (beats.length ? "\n以下为本次场景数据。按顺序覆盖各段目的和动作，保留各段的节奏意图。允许按动作拆镜，拆镜共享该段预算。"
        + "每镜增加 source_scene_id，值取对应段的 id。逐镜复核总时长和转场连续性。\n" + JSON.stringify(beats) : "");
  }

  /** Accept only explicit links to a known scene. Never guess a scene from the shot ordinal. */
  link(records: Row[], shotIds: string[]): void {
    this.origins.clear();
    const scenes = this.scenes();
    records.forEach((row, index) => {
      const match = scenes.find(scene => scene.id === row.source_scene_id);
      if (match && (row.scene_id ?? row.shotId ?? row.shot_id) === shotIds[index]) {
        this.origins.set(shotIds[index]!, match);
      }
    });
    this.complete = this.origins.size === records.length && new Set(this.origins.values()).size === scenes.length;
  }

  singleSceneDuration(shotId: string): number | undefined {
    const beat = this.origins.get(shotId);
    if (!this.complete || !beat || [...this.origins.values()].filter(item => item === beat).length !== 1) return;
    return beat.duration;
  }

  describe(shotId: string, start: number, end: number): NarrativeShotOrigin {
    const beat = this.origins.get(shotId);
    const sceneOverlaps: NonNullable<NarrativeShotOrigin["sceneOverlaps"]> = [];
    let elapsed = 0;
    for (const scene of this.scenes()) {
      const next = elapsed + scene.duration;
      const seconds = Math.min(end, next) - Math.max(start, elapsed);
      if (seconds > 0) sceneOverlaps.push({ sceneId: scene.id, seconds });
      elapsed = next;
    }
    return {
      ...(beat ? { sourceSceneId: beat.id, sourceSeconds: beat.duration, sourceActionCount: beat.actions.length } : {}),
      ...(this.scenes().length ? { sceneOverlaps } : {}),
    };
  }
}
