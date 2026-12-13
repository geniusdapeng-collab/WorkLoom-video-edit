import { isDeepStrictEqual } from "node:util";
import { parseStrictSceneJsonObject } from "./scene-json-comma-recovery.js";

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => Boolean(v && typeof v === "object" && !Array.isArray(v));
const example = '{"shots":[{"shotId":"SC01","fields":{...}}]}';
const flat = "每次仅返回一个 JSON 对象，镜号 shotId 与本镜 25 个字符串字段全部放在同一层。时间轴也是字符串，不使用数组、嵌套对象或额外键。";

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
  const keys = Object.keys(fields);
  if (keys.length !== 25 || keys.some(k => !/^[a-z_]+$/u.test(k) || fields[k] !== "")
    || !["portraits", "timeline", "action", "constraint", "dialogue"].every(k => keys.includes(k))) {
    throw new Error("FUSION_SINGLE_FIELDS_INVALID");
  }
  // Bound only the native system example and the last native output line.
  // Never run replacements over the customer description or the shot text.
  const system = "输出严格JSON:" + example;
  const end = "\n输出:" + example;
  const a = prompt.indexOf(system), b = prompt.lastIndexOf(end);
  if (a < 0 || a >= prompt.indexOf("【25个字段】") || b <= a + system.length) throw new Error("FUSION_SINGLE_TEMPLATE_CHANGED");
  const template: Record<string, string> = { shotId, ...Object.fromEntries(keys.map(k => [k, ""])) };
  const header = prompt.slice(0, prompt.indexOf("【最低字符数要求】"));
  if (header.includes('14. portraits: 固定为"无角色出场，不适用"')
    && header.includes('15. dialogue: 固定输出"无台词"。')) {
    // Give the model concrete examples only for literal run instructions.
    // None of these examples is copied into a response by the host.
    Object.assign(template, { costume: "无角色出场，不适用", makeup: "无角色出场，不适用",
      portraits: "无角色出场，不适用", dialogue: "无台词" });
  }
  const text = prompt.slice(0, a) + flat + prompt.slice(a + system.length, b)
    + "\n" + flat + prompt.slice(b + end.length) + "\n本次唯一镜号为 " + JSON.stringify(shotId)
    + "。按末尾模板原键逐项输出非空字符串。没有后镜也要写清落幅、环境音如何结束及与上镜的衔接。仅输出 JSON。";
  function verify(result: unknown, allowed: readonly string[]) {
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
      const message = text + "\n【本镜已生成的原文，仅供参照】\n" + primary.result.content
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
