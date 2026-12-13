import { createRequire } from "node:module";

type Shot = Record<string, unknown>;
interface ScaleMatrix {
  SHOT_SCALES: readonly string[];
  SCALE_NAMES: Readonly<Record<string, string>>;
  SHOCK_MOTIVATIONS: Readonly<Record<string, { name: string }>>;
  normalizeScale(value: unknown): string | null;
  judgeTransition(from: string, to: string): { diff: number | null };
}

const native = createRequire(import.meta.url);
function matrix(): ScaleMatrix {
  return native("../../../vendor/supermickey/systems/camera-coherence/shot-scale-matrix.js") as ScaleMatrix;
}

function row(value: unknown): Shot | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Shot : undefined;
}

function summary(value: unknown, limit: number): string {
  if (Array.isArray(value)) return summary(value.map(item => summary(item, limit)).join("，"), limit);
  const object = row(value);
  if (object) return summary(object.description ?? object.action ?? object.string ?? object.text, limit);
  if (typeof value !== "string") return "";
  const text = value.trim().replace(/\s+/gu, " ");
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
}

function key(shot: Shot): string {
  const id = shot.shotId ?? shot.shot_id;
  if (typeof id !== "string" || !id.trim()) throw new Error("NARRATIVE_CAMERA_ID_INVALID: 缺少镜号");
  return id;
}

function scale(value: unknown): string | undefined {
  const { normalizeScale, SHOT_SCALES } = matrix();
  const code = normalizeScale(value);
  return code && SHOT_SCALES.includes(code) ? code : undefined;
}

function visualIntent(shot: Shot, index: number, count: number) {
  const shotId = key(shot);
  const duration = Number(shot.duration ?? row(shot.timing)?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("NARRATIVE_CAMERA_DURATION_INVALID: 缺少有效镜头时长");
  const sceneType = summary(shot.sceneType ?? shot.scene_type, 36);
  const sceneFunction = summary(shot.sceneFunction ?? shot.scene_function, 84);
  const action = summary(shot.action ?? row(shot.fields)?.action, 128);
  const original = scale(row(shot.camera)?.shot_size ?? row(shot.visualDirection)?.shot_type ?? shot.shot_type);
  const subject = sceneFunction + " " + action;
  const detail = /微距|大特写|特写|细节|纹理|局部|纤维|细微|特征|close[-_ ]?up|macro/iu.test(subject);
  const motion = /跟拍|追逐|追赶|超越|转弯|转向|冲刺|加速|穿过|滑行|穿行|追近|越过|tracking/iu.test(subject);
  const peak = sceneType !== "resolution" && /climax|高潮(?!后)|峰值(?!后)|转折|关键时刻/iu.test(sceneType + " " + sceneFunction);
  // Camera position is a preference. Explicit detail beats take priority over
  // genre defaults. Long moving subjects need room around the trajectory.
  const target = detail ? (/微距|大特写/iu.test(subject) ? "ECU" : "CU")
    : index === 0 || sceneType === "opening" ? "LS"
    : index === count - 1 || sceneType === "establishing" ? "FS"
    : peak ? (motion ? "MCU" : "CU")
    : motion ? (duration >= 8 ? "FS" : "MS")
    : sceneType === "resolution" ? "MCU"
    : original ?? "MS";
  return { shotId, duration, sceneType, sceneFunction, action, original, target, priority: detail || peak ? 4 : 2 };
}

/** Shortest path through the native scale matrix. State includes whether the
 * previous two shots match. The planner never creates or edits a shot. */
export function planNarrativeCamera(shots: readonly Shot[]) {
  const { SHOT_SCALES: scales, judgeTransition } = matrix();
  const intents = shots.map((shot, index) => visualIntent(shot, index, shots.length));
  if (!intents.length || new Set(intents.map(intent => intent.shotId)).size !== intents.length) {
    throw new Error("NARRATIVE_CAMERA_ID_INVALID: 空镜头表或重复镜号");
  }
  type Step = { code: string; cost: number; repeated: boolean; previous?: Step };
  let paths: (Step | undefined)[] = [undefined];
  for (const intent of intents) {
    const next = new Map<string, Step>();
    for (const previous of paths) {
      for (const [level, code] of scales.entries()) {
        const repeated = previous?.code === code;
        if (repeated && previous.repeated) continue;
        const difference = previous ? judgeTransition(previous.code, code).diff : 0;
        if (difference === null || difference > 2) continue;
        const offset = level - scales.indexOf(intent.target);
        const cost = (previous?.cost ?? 0) + intent.priority * offset ** 2
          + (repeated ? 1 : 0) + (difference === 2 ? 0.5 : 0);
        const state = code + Number(repeated);
        if ((next.get(state)?.cost ?? Infinity) > cost) next.set(state, { code, cost, repeated, previous });
      }
    }
    paths = [...next.values()];
  }
  let best = paths.reduce((a, b) => a && b && a.cost <= b.cost ? a : b);
  const sequence: string[] = [];
  while (best) { sequence.push(best.code); best = best.previous; }
  if (sequence.length !== shots.length) throw new Error("NARRATIVE_CAMERA_PLAN_INVALID: 无可用景别序列");
  sequence.reverse();
  return intents.map(({ target, priority: _priority, ...source }, index) =>
    ({ ...source, preferred: target, suggested: sequence[index]! }));
}

function appendPrompt(prompt: unknown, guidance: string): string {
  if (typeof prompt !== "string") throw new Error("NARRATIVE_CAMERA_PROMPT_INVALID: 原生提示词缺失");
  return prompt + "\n\n" + guidance;
}

/** Bound on a private VisualLanguageAgent receiver before its native process()
 * splits the full sequence. Every _buildPrompt invocation retains both edges. */
export function bindNarrativeVisualPrompt(receiver: Shot, shots: Shot[]): void {
  const build = receiver._buildPrompt;
  if (typeof build !== "function") throw new Error("NARRATIVE_CAMERA_PROMPT_INVALID: 缺少视觉设计入口");
  const plan = planNarrativeCamera(shots);
  const curve = plan.map(shot => shot.suggested).join(" → ");
  const guide = [
    "【本片景别规划】按原镜顺序设计，不增删镜头或更改时长。以下是原镜摘要与摄影建议，原动作、空间和制作要求优先。",
    "建议曲线 " + curve,
    ...plan.map(shot => JSON.stringify(shot)),
    "original 是原镜参考，preferred 是单镜意图，suggested 是兼顾前后镜的全片建议。按 suggested 设计主景别，局部细节用焦点和镜内调度表现。",
    "即使跨批，相邻主景别最多相差两级，避免三镜同景别。高潮突出动作，不强制使用大特写。保持屏幕方向，前镜落幅接后镜起幅。",
    "每镜由你填写 camera.shot_size 的单个七级代码，composition、cameraString 和 timeline 与该景别一致。保持原 JSON 结构。",
  ].join("\n");
  receiver._buildPrompt = (batch: Shot[], ...rest: unknown[]) => {
    const ids = batch.map(key);
    if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !plan.some(item => item.shotId === id))) {
      throw new Error("NARRATIVE_CAMERA_ID_INVALID: 视觉批次与本片不符");
    }
    return appendPrompt(Reflect.apply(build, receiver, [batch, ...rest]),
      guide + "\n只为本批镜号输出 JSON " + JSON.stringify(ids));
  };
}

/** Only actual Phase 2 camera fields carry authority into fusion. Use the
 * shot ID, including when a serial checkpoint resumes in the middle. */
export function bindNarrativeFusionCamera(receiver: Shot, shots: readonly Shot[]): void {
  const batch = receiver._buildBatchPrompt;
  if (typeof batch !== "function") throw new Error("NARRATIVE_CAMERA_PROMPT_INVALID: 缺少逐镜融合入口");
  const { SCALE_NAMES, SHOCK_MOTIVATIONS, judgeTransition } = matrix();
  const actual = shots.map(shot => {
    const camera = row(shot.camera);
    return { shotId: key(shot), scale: scale(camera?.shot_size),
      movement: summary(camera?.movement, 32), description: summary(shot.cameraString, 88),
      action: summary(shot.action, 96) };
  });
  const indexes = new Map(actual.map((shot, i) => [shot.shotId, i]));
  if (indexes.size !== actual.length) throw new Error("NARRATIVE_CAMERA_ID_INVALID: 逐镜融合镜号重复");
  receiver._buildBatchPrompt = (single: Shot[], ...rest: unknown[]) => {
    const i = single.length === 1 ? indexes.get(key(single[0]!)) : undefined;
    if (i === undefined) throw new Error("NARRATIVE_CAMERA_ID_INVALID: 无法对应逐镜融合镜号");
    const previous = actual[i - 1], current = actual[i]!, next = actual[i + 1];
    // Neighbor facts are input only. Avoid supplying three competing JSON
    // objects with their own shot IDs and a different set of field names.
    const describe = (item: typeof current) => [
      "镜号" + JSON.stringify(item.shotId),
      "景别" + (item.scale ? item.scale + " " + SCALE_NAMES[item.scale] : "未提供可识别的主景别"),
      "运镜" + JSON.stringify(item.movement), "摄影说明" + JSON.stringify(item.description),
      "动作" + JSON.stringify(item.action),
    ].join("，");
    const difference = previous?.scale && current.scale ? judgeTransition(previous.scale, current.scale).diff : null;
    const incoming = !previous ? "首镜没有前镜，不虚构入镜转场。"
      : difference === null ? "相邻镜缺少可靠景别，不猜测级差或补写跳切动机。"
      : difference <= 1 ? "按动作和方向自然衔接，不需要跳切动机。"
      : difference === 2 ? "入镜差两级。用动作、轮廓或光线匹配软化切点，保留既定切点与转场要求。"
      : `入镜差${difference}级。仅当原镜中有明确可见的叙事依据，才在本镜 transition 写明具体依据和匹配的技术标记 motivation: <id>。可选 `
        + Object.entries(SHOCK_MOTIVATIONS).map(([id, entry]) => id + " " + entry.name).join("、")
        + "。依据不足时不得添加标记或编造理由，保留问题待审。";
    return appendPrompt(Reflect.apply(batch, receiver, [single, ...rest]), [
      "【本镜实际摄影衔接】构图与运镜遵守视觉设计的实际主景别和运动，保持方向与轴线。不得新增镜头或改变时长。",
      ...(previous ? ["上一镜 " + describe(previous)] : []),
      "本镜 " + describe(current),
      ...(next ? ["下一镜 " + describe(next)] : []),
      "transition 只描述从上一镜进入本镜的方式、时长、方向。下一镜只用于安排落幅，不把出镜动机写到本镜。",
      incoming, "摄影衔接仅供构图、运镜及转场取材，不新增输出键。",
    ].join("\n"));
  };
}
