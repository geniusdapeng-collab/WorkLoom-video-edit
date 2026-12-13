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

/** Owned by one Studio invocation. The native adapter preserves scene_id but drops source_scene_id. */
export class NarrativeTiming {
  private beats?: SceneBeat[];
  private complete = false;
  private readonly origins = new Map<string, SceneBeat>();

  constructor(private readonly currentContract: () => unknown) {}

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
