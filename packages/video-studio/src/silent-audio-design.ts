import { isDeepStrictEqual } from "node:util";
import { FROZEN_NO_SPEECH_AUDIO_DISCIPLINE } from "./frozen-speech-policy.js";
import { nativeReasonBlankJson, nativeReasonFailure } from "./llm-adapter.js";
import { parseStrictSceneJsonObject } from "./scene-json-comma-recovery.js";

type Row = Record<string, unknown>;
const row = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const nativeSchema = { required: ["shots"], requiredArrays: ["shots"], rejectEmptyArray: true };
const nativeTail = '\n输出JSON: {"shots": [{"shotId":"SC01","backgroundSound":{"environment":"...","description":"...","intensity":"...","spatialLayer":"...","frequencySignature":"..."}}]}';
const sound = { environment: "", description: "", intensity: "", spatialLayer: "", frequencySignature: "" };
const vocabulary = {
  intensity: ["low", "medium", "high"],
  spatialLayer: ["foreground", "midground", "background"],
  frequencySignature: ["low", "mid", "high", "full-spectrum"],
};
const shape = (shotId: string) => ({ shotId, backgroundSound: { ...sound }, backgroundSoundString: "" });

function exactKeys(value: unknown, model: Row): value is Row {
  return row(value) && Object.keys(value).length === Object.keys(model).length
    && Object.keys(model).every(key => Object.hasOwn(value, key));
}

function audioProblem(result: unknown, ids: string[]): string | undefined {
  if (nativeReasonFailure(result) === "json-syntax") return "AUDIO_DESIGN_JSON_SYNTAX";
  if (nativeReasonBlankJson(result)) return "AUDIO_DESIGN_BLANK_JSON";
  if (!row(result) || result.success !== true || typeof result.content !== "string") return "AUDIO_DESIGN_UNAVAILABLE";
  const body = parseStrictSceneJsonObject(result.content);
  if (!body || !isDeepStrictEqual(body, result.data)) return "AUDIO_DESIGN_RAW_MISMATCH";
  if (!exactKeys(body, { shots: [] }) || !Array.isArray(body.shots) || body.shots.length !== ids.length) {
    return "AUDIO_DESIGN_SHOTS_INVALID";
  }
  for (const [i, item] of body.shots.entries()) {
    if (!exactKeys(item, shape(ids[i]!)) || item.shotId !== ids[i] || !exactKeys(item.backgroundSound, sound)) {
      return "AUDIO_DESIGN_FIELDS_INVALID";
    }
    const fields = item.backgroundSound;
    if ([item.backgroundSoundString, ...Object.values(fields)].some(value => typeof value !== "string" || !value.trim())) {
      return "AUDIO_DESIGN_VALUE_INVALID:" + ids[i] + ":empty";
    }
    for (const [key, allowed] of Object.entries(vocabulary)) {
      if (!allowed.includes(String(fields[key]))) return "AUDIO_DESIGN_VALUE_INVALID:" + ids[i] + ":" + key;
    }
  }
}

/** Native Phase 2 settles both agents, ignores AudioDesign.degraded, then saves
 * a checkpoint. Keep its parallel dispatch, but require verified audio before
 * continuity review or persistence. The receiver belongs to one execution. */
export async function runSilentAudioPhase(phase: Row, execute: (state: Row) => Promise<Row>, state: Row) {
  const agents = phase.agents;
  if (!row(agents) || !row(agents.audioDesign) || !row(agents.continuityReview) || !Array.isArray(state.shots)) {
    throw new Error("AUDIO_DESIGN_PHASE_INVALID");
  }
  const ids = state.shots.map(shot => {
    if (!row(shot) || typeof shot.shotId !== "string" || !shot.shotId.trim()) throw new Error("AUDIO_DESIGN_ID_INVALID");
    return shot.shotId;
  });
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error("AUDIO_DESIGN_ID_INVALID");
  // The vendor prints only the first 50 UTF-16 units of scene. Keep its
  // native context and supply the exact original as reference when longer.
  const longScenes = state.shots.flatMap((shot, index) => typeof shot.scene === "string" && shot.scene.length > 50
    ? ["\n镜号" + JSON.stringify(ids[index]) + "的完整场景原文 " + JSON.stringify(shot.scene)] : []).join("");
  const audio = Object.create(agents.audioDesign) as Row;
  const { process, _getSystemPrompt, _getLLMEngine } = audio;
  const review = agents.continuityReview, check = review.process, save = phase.saveCheckpoint;
  if (typeof process !== "function" || typeof _getSystemPrompt !== "function" || typeof _getLLMEngine !== "function"
    || typeof check !== "function" || typeof save !== "function") throw new Error("AUDIO_DESIGN_AGENT_INVALID");

  const system = Reflect.apply(_getSystemPrompt, audio, []);
  const marker = "\n输出JSON格式:\n";
  const at = typeof system === "string" ? system.lastIndexOf(marker) : -1;
  const example = at > 0 ? parseStrictSceneJsonObject(system.slice(at + marker.length)) : undefined;
  const item = Array.isArray(example?.shots) && example.shots.length === 1 ? example.shots[0] : undefined;
  if (!exactKeys(example, { shots: [] }) || !exactKeys(item, shape("SC01")) || item.shotId !== "SC01"
    || !exactKeys(item.backgroundSound, sound)) throw new Error("AUDIO_DESIGN_TEMPLATE_CHANGED");

  let started = false, sent = false, accepted = false, completed = false;
  let failure: string | undefined;
  const reject = (code: string) => ({ success: false, retryable: false, error: failure ??= code });
  const verify = () => {
    if (failure || !completed) throw new Error(failure ?? "AUDIO_DESIGN_UNVERIFIED");
  };
  audio._getLLMEngine = () => {
    const engine = Reflect.apply(_getLLMEngine, audio, []);
    if (!row(engine) || typeof engine.reasonStructured !== "function") return null;
    const send = engine.reasonStructured;
    const isolated = Object.create(engine) as Row;
    isolated.reasonStructured = async (prompt: unknown, schema: unknown, options: unknown) => {
      if (sent || failure) return reject("AUDIO_DESIGN_DUPLICATE");
      if (typeof prompt !== "string" || !prompt.startsWith(system + "\n\n## 镜头场景\n") || !prompt.endsWith(nativeTail)
        || !isDeepStrictEqual(schema, nativeSchema)) return reject("AUDIO_DESIGN_TEMPLATE_CHANGED");
      // Remove only the two incompatible output examples. The vendor keeps
      // the original validation schema, while the adapter receives actual IDs.
      const request = system.slice(0, at) + prompt.slice(system.length, -nativeTail.length) + longScenes
        + "\n" + FROZEN_NO_SPEECH_AUDIO_DISCIPLINE
        + "\n按字段各取一个原样英文值，不翻译，不并列，不将 intensity 的 medium 写入 frequencySignature。允许值 "
        + JSON.stringify(vocabulary)
        + "\n仅按【目标JSON结构示例】中给定镜号和顺序逐项填写，每镜一次，每个键只出现一次，不增删字段。"
        + "每个空字符串都替换为本镜的非空内容，各枚举仅选一个值。backgroundSoundString 用一句话写出完整声音设计。"
        + "字符串中的英文双引号、反斜杠和换行必须转义。相邻键值及数组元素用英文逗号隔开，末项无逗号，逐层闭合括号。";
      sent = true;
      let result: unknown;
      try { result = await Reflect.apply(send, engine, [request, { shots: ids.map(shape) }, options]); }
      catch { return reject("AUDIO_DESIGN_UNAVAILABLE"); }
      const problem = audioProblem(result, ids);
      if (problem) return reject(problem);
      accepted = true;
      return result;
    };
    return isolated;
  };
  audio.process = async (...args: unknown[]) => {
    started = true;
    const result = await Reflect.apply(process, audio, args);
    completed = accepted && result?.degraded === false;
    verify();
    return result;
  };
  const receiver = Object.create(phase) as Row;
  receiver.agents = { ...agents, audioDesign: audio, continuityReview: {
    process: (...args: unknown[]) => { verify(); return Reflect.apply(check, review, args); },
  } };
  receiver.saveCheckpoint = (...args: unknown[]) => { verify(); return Reflect.apply(save, phase, args); };
  // The original phase writes fallback strings into its input on failure.
  // Those temporary fields must not modify the caller's source shots.
  const result = await Reflect.apply(execute, receiver, [{ ...state, shots: state.shots.map(shot => ({ ...shot })) }]);
  if (started || result?.success === true) verify();
  return result;
}
