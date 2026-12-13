import { isDeepStrictEqual } from "node:util";
import { nativeReasonBlankJson, nativeReasonFailure } from "./llm-adapter.js";
import { parseStrictSceneJsonObject } from "./scene-json-comma-recovery.js";

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => Boolean(v && typeof v === "object" && !Array.isArray(v));
const example = '{"shots":[{"shotId":"SC01","fields":{...}}]}';
const flat = "只输出一个扁平 JSON 对象。以【目标JSON结构示例】为唯一输出模板，按原键逐一填写非空字符串，每键恰好一次。"
  + "时间轴、排除项和转场动机都写在对应的字符串内，不添加键、数组或嵌套对象。"
  + "相邻字段用英文逗号分隔，正文引语用中文引号，英文双引号、反斜杠和换行须转义，最后一项不加逗号。"
  + "核对结尾的双引号和右花括号。相邻镜头、制作资料与审核记录仅供取材，不复制其键名。";

const lowerLimits = ` scene ≥ 100 | lighting ≥ 100 | composition ≥ 80 | action ≥ 100
 camera_movement ≥ 60 | timeline ≥ 100 | director_instruction ≥ 60
 color_palette ≥ 60 | depth_of_field ≥ 60 | audio ≥ 60`;
const labels = "2. 按标准字段输出:【约束】【基础】【场景】【灯光/照明】【构图】【色彩/色调】【景深】【运镜】【角色】【服装】【化妆】【动作】【道具】【定妆照】【台词】【时间轴】【情绪】【节奏】【转场】【音频】【负面约束】【明亮约束】【角色约束】【导演指令】【角色一致性】";

function replaceRule(text: string, rule: string, replacement: string) {
  const parts = text.split("\n" + rule + "\n");
  if (parts.length !== 2) throw new Error("FUSION_SINGLE_TEMPLATE_CHANGED");
  return parts.join("\n" + replacement + "\n");
}

/** A serial fusion dispatch has exactly one authoritative ID. Preserve every
 * value and the original response content. Only adapt the JSON envelope. */
export function singleShotRequest(prompt: unknown, schema: Row) {
  if (typeof prompt !== "string" || !Array.isArray(schema.shots) || schema.shots.length !== 1
    || !row(schema.shots[0]) || !row(schema.shots[0].fields) || typeof schema.shots[0].shotId !== "string"
    || !schema.shots[0].shotId.trim() || !isDeepStrictEqual(schema.required, ["shots"])
    || !isDeepStrictEqual(schema.requiredArrays, ["shots"]) || schema.rejectEmptyArray !== true) {
    throw new Error("FUSION_SINGLE_SCHEMA_INVALID");
  }
  const { shotId, fields } = schema.shots[0];
  const nativeKeys = Object.keys(fields);
  if (nativeKeys.length !== 25 || nativeKeys.some(k => !/^[a-z_]+$/u.test(k) || fields[k] !== "")
    || !["portraits", "timeline", "action", "constraint", "dialogue"].every(k => nativeKeys.includes(k))) {
    throw new Error("FUSION_SINGLE_FIELDS_INVALID");
  }
  // Keep the original material between the system and the pinned batch footer
  // intact. The native numbered list, Chinese labels and schema differ in order.
  const system = "输出严格JSON:" + example;
  const end = "\n输出:" + example;
  const a = prompt.indexOf(system), b = prompt.lastIndexOf(end);
  const list = prompt.indexOf("【25个字段】按此顺序:");
  const limits = prompt.indexOf("【最低字符数要求】");
  const footer = prompt.lastIndexOf("\n【字段最低字符数 - 硬性要求", b);
  if (a < 0 || list < a + system.length || limits <= list || footer <= limits || b <= footer) {
    throw new Error("FUSION_SINGLE_TEMPLATE_CHANGED");
  }
  const entries = [...prompt.slice(list, limits).matchAll(/^(\d+)\. ([a-z_]+): /gmu)];
  const keys = entries.map(match => match[2]!);
  if (new Set(keys).size !== 25 || keys.length !== 25
    || entries.some((match, i) => Number(match[1]) !== i + 1 || !nativeKeys.includes(match[2]!))) {
    throw new Error("FUSION_SINGLE_FIELDS_INVALID");
  }
  const template: Record<string, string> = { shotId, ...Object.fromEntries(keys.map(k => [k, ""])) };
  const header = prompt.slice(0, limits);
  if (header.includes('14. portraits: 固定为"无角色出场，不适用"')
    && header.includes('15. dialogue: 固定输出"无台词"。')) {
    // Give the model concrete examples only for literal run instructions.
    // None of these examples is copied into a response by the host.
    Object.assign(template, { costume: "无角色出场，不适用", makeup: "无角色出场，不适用",
      portraits: "无角色出场，不适用", dialogue: "无台词" });
  }
  let rules = replaceRule(prompt.slice(footer, b), lowerLimits, " 字符数采用上方【最低字符数要求】的较高下限。");
  rules = replaceRule(rules, labels, "2. 只用模板中的英文键名。中文字段标题只说明内容。");
  rules = replaceRule(rules, " 全部 25 个字段必须全部输出,禁止省略任何一个。", " 本次模板内各项均不得省略。");
  const context = prompt.slice(0, a) + flat + prompt.slice(a + system.length, footer) + rules
    + prompt.slice(b + end.length) + "\n本次唯一镜号为 " + JSON.stringify(shotId)
    + "。没有后镜也要写清落幅、环境音如何结束及与上镜的衔接。";
  const text = context + "\n只返回 shotId 及本镜 25 个字段，共 26 个键。";
  function verify(result: unknown, allowed: readonly string[]) {
    if (nativeReasonFailure(result) === "json-syntax") throw new Error("FUSION_SINGLE_JSON_SYNTAX");
    if (nativeReasonBlankJson(result)) throw new Error("FUSION_SINGLE_BLANK_JSON");
    if (!row(result) || result.success !== true || typeof result.content !== "string") throw new Error("FUSION_SINGLE_UNAVAILABLE");
    const parsed = parseStrictSceneJsonObject(result.content);
    if (!parsed || !isDeepStrictEqual(parsed, result.data)) throw new Error("FUSION_SINGLE_RAW_MISMATCH");
    if (parsed.shotId !== shotId) throw new Error("FUSION_SINGLE_ID_MISMATCH");
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== "shotId" && !allowed.includes(key)) throw new Error("FUSION_SINGLE_EXTRA_KEY");
      if (typeof value !== "string") throw new Error("FUSION_SINGLE_FIELD_TYPE");
    }
    const missing = allowed.filter(key => !Object.hasOwn(parsed, key) || !(parsed[key] as string).trim());
    return { result, parsed, missing };
  }
  function assemble(primary: ReturnType<typeof verify>, completion?: ReturnType<typeof verify>) {
    const values = { ...primary.parsed, ...completion?.parsed };
    if (keys.some(key => typeof values[key] !== "string" || !values[key].trim())) throw new Error("FUSION_SINGLE_INCOMPLETE");
    const fields = Object.fromEntries(keys.map(key => [key, values[key]]));
    return { ...primary.result, content: primary.result.content,
      ...(completion ? { completion: completion.result } : {}), data: { shots: [{ shotId, fields }] } };
  }
  return {
    prompt: text, schema: template, shotId,
    unpack(result: unknown) { return assemble(verify(result, keys)); },
    async complete(result: unknown, fill: (text: string, shape: Row) => Promise<unknown>) {
      const primary = verify(result, keys);
      const { missing } = primary;
      if (!missing.length) return assemble(primary);
      if (missing.length > 3) throw new Error("FUSION_SINGLE_INCOMPLETE");
      // A separate content request, scoped to absent text. Never resend the
      // original, override a value, or use a parser exception as authorization.
      const shape = { shotId, ...Object.fromEntries(missing.map(k => [k, template[k]])) };
      const message = context + "\n【本镜已生成的原文，仅供参照】\n" + primary.result.content
        + "\n【本次只输出缺少的字段】保持相同 shotId。仅生成 " + JSON.stringify(missing)
        + " 的新内容。上文的完整字段清单仅作要求参考。仅返回末尾小模板内的键，禁止重复已有正文。";
      const completion = verify(await fill(message, shape), missing);
      if (completion.missing.length) throw new Error("FUSION_SINGLE_FILL_INCOMPLETE");
      return assemble(primary, completion);
    },
  };
}

/** Applied only to the current silent no-cast receiver, after the normal
 * deadline bridge. A failure must not cause the vendor's truncated fallback
 * or the following shot to issue another billable request. */
export function bindSingleShotFusion(scoped: Row) {
  const getter = scoped._getLLMEngine;
  const process = scoped.process;
  if (typeof getter !== "function" || typeof process !== "function") throw new Error("FUSION_SINGLE_AGENT_INVALID");
  const call = scoped._callLLM;
  if (typeof call === "function") {
    scoped._callLLM = (prompt: unknown, schema: unknown, fallback: unknown, options: unknown) => {
      // Native critical recovery discards most of the shot brief and can also
      // send via another engine. A single-shot envelope has no such recovery.
      const bound = row(schema) && Object.hasOwn(schema, "shots")
        ? { ...(row(options) ? options : {}), critical: false, maxRetries: 1 } : options;
      return Reflect.apply(call, scoped, [prompt, schema, fallback, bound]);
    };
  }
  const sent = new Set<string>();
  let failure: Error | undefined;
  const rejected = () => ({ success: false, retryable: false, error: failure?.message ?? "FUSION_SINGLE_STOPPED" });
  scoped._getLLMEngine = () => {
    const engine = Reflect.apply(getter, scoped, []);
    if (!row(engine) || typeof engine.reasonStructured !== "function") return engine;
    const send = engine.reasonStructured;
    const privateEngine = Object.create(engine) as Row;
    privateEngine.reasonStructured = async (prompt: unknown, schema: unknown, options: unknown) => {
      if (failure) return rejected();
      if (!row(schema) || !Object.hasOwn(schema, "shots")) return Reflect.apply(send, engine, [prompt, schema, options]);
      try {
        const request = singleShotRequest(prompt, schema);
        if (sent.has(request.shotId)) throw new Error("FUSION_SINGLE_DUPLICATE");
        sent.add(request.shotId);
        const result = await Reflect.apply(send, engine, [request.prompt, request.schema, options]);
        return await request.complete(result, async (text, shape) =>
          Reflect.apply(send, engine, [text, shape, { ...(row(options) ? options : {}), maxRetries: 1 }]));
      } catch (error) {
        const code = error instanceof Error && /^FUSION_SINGLE_[A-Z_]+$/u.test(error.message)
          ? error.message : "FUSION_SINGLE_UNAVAILABLE";
        failure = new Error(code + ": 单镜生成未核实，停止本批后续请求");
        return rejected();
      }
    };
    return privateEngine;
  };
  scoped.process = async (...args: unknown[]) => {
    const result = await Reflect.apply(process, scoped, args);
    if (failure) throw failure;
    return result;
  };
}
