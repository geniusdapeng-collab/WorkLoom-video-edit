import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { nativeReasonCompleted, nativeReasonFailure, type LLMReasonResult } from "./llm-adapter.js";

type Row = Record<string, unknown>;
type Ref = { path: string; sha256: string; bytes?: number };
type Input = { directory: string; priorDirectory?: string; priorFiles?: Ref[]; verify: () => void };
const active = new AsyncLocalStorage<Input>();
const version = "workloom.marketing-fusion/v1";
const limit = 32 * 1024 * 1024;
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const validHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const row = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error("MARKETING_FUSION_" + reason);
}

function fingerprint(value: unknown) {
  return digest(JSON.stringify(value, (_key, item: unknown) => row(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item));
}

function shotId(shot: unknown) {
  check(row(shot), "SHOT");
  const id = shot.shotId ?? shot.shot_id;
  check(typeof id === "string" && id.trim() && id.trim() === id
    && (shot.shot_id === undefined || shot.shot_id === id), "SHOT_ID");
  return id;
}

function eligible(result: unknown, id: string, proof: unknown): result is Row {
  if (!row(result) || result.degraded !== false || result.degradeReason || result.degradedReason
    || result.degraded_reason || result._pf_fallback || result.error || result.receiptUnverified
    || typeof result.prompt !== "string" || !result.prompt.trim() || !row(result.fields)
    || !Object.values(result.fields).some(v => typeof v === "string" && v.trim())
    || (result.shotId ?? result.shot_id) !== id || result.shot_id !== undefined && result.shot_id !== id) return false;
  if (!row(proof) || !Array.isArray(proof.receipts) || !proof.receipts.length || !proof.receipts.every(validHash)
    || proof.primary !== proof.receipts[0]) return false;
  const semantic = result.semanticRefinement;
  if (semantic !== undefined) {
    if (!row(semantic) || proof.receipts.length < 2 || proof.refinement !== proof.receipts.at(-1)
      || proof.primary === proof.refinement || !validHash(proof.refinedPromptSha256)) return false;
    // A rejected optional refinement can leave the authenticated original
    // draft intact. It confers no G6 approval, and model failures never qualify.
    if (semantic.applied === false) {
      if (typeof semantic.fallbackReason !== "string" || !/^守卫拦截\([1-9]\d*项\):\S/u.test(semantic.fallbackReason)
        || proof.originalPromptSha256 !== digest(result.prompt)) return false;
    } else if (semantic.applied !== true || semantic.fallbackReason || proof.refinedPromptSha256 !== digest(result.prompt)) return false;
  } else if (proof.refinement !== undefined) return false;
  return [result.degradedFields, result.degraded_fields, result._degradedFields]
    .every(v => !v || typeof v === "object" && !Object.keys(v).length);
}

function directory(path: string) {
  check(realpathSync(path) === path && lstatSync(path).isDirectory(), "DIRECTORY");
  return path;
}

function read(path: string, maximum: number) {
  check(realpathSync(path) === path, "PATH");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= maximum, "FILE");
    const bytes = readFileSync(fd);
    const current = lstatSync(path);
    check(bytes.length === stat.size && current.nlink === 1 && current.dev === stat.dev
      && current.ino === stat.ino && realpathSync(path) === path, "CHANGED");
    return bytes;
  } finally { closeSync(fd); }
}

function original(ref: Ref) {
  const bytes = read(ref.path, limit);
  check(validHash(ref.sha256) && digest(bytes) === ref.sha256
    && (ref.bytes === undefined || ref.bytes === bytes.length)
    && read(ref.path + ".sha256", 128).toString("utf8") === ref.sha256 + "\n", "DIGEST");
  return new TextDecoder("utf8", { fatal: true }).decode(bytes);
}

function publish(root: string, name: string, text: string) {
  const path = join(directory(root), name), sha256 = digest(text);
  for (const [file, body] of [[path, text], [path + ".sha256", sha256 + "\n"]] as const) {
    directory(root);
    const fd = openSync(file, "wx", 0o600);
    try {
      writeFileSync(fd, body, "utf8");
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }
  const ref = { path, sha256, bytes: Buffer.byteLength(text) };
  check(original(ref) === text, "WRITE");
  return ref;
}

/** Never store provider settings, secrets, or a lossy redaction as replayable data. */
function archiveText(data: Row) {
  let safe = true;
  const text = JSON.stringify(data, (key, value: unknown) => {
    if (/^(api_?key|authorization|authToken|access_?token|secret|password|cookie|agentConfig|llmConfig|engineConfig|credentials|__proto__)$/iu.test(key)
      || typeof value === "string" && /(?:\[redacted\]|Bearer\s+[A-Za-z0-9._-]{8,}|(?:gh[pousr]_|sk-)[a-zA-Z0-9_-]{18,})/iu.test(value)) safe = false;
    return value;
  });
  return safe && Buffer.byteLength(text) <= limit ? text : undefined;
}

function previous(input: Input) {
  const refs = new Map<number, Ref>();
  for (const ref of input.priorFiles ?? []) {
    const name = basename(ref.path);
    if (!name.startsWith("fusion-")) continue;
    const index = Number(/^fusion-([1-9]\d*)\.json$/u.exec(name)?.[1]);
    check(input.priorDirectory && input.priorDirectory !== input.directory && Number.isSafeInteger(index)
      && !refs.has(index) && ref.path === join(directory(input.priorDirectory), "native", name)
      && validHash(ref.sha256), "REFERENCE");
    refs.set(index, ref);
  }
  return refs;
}

export function withMarketingFusionCheckpoint<T>(input: Input, fn: () => T): T {
  return active.run({ ...input, priorFiles: input.priorFiles?.map(ref => ({ ...ref })) }, fn);
}

type Proof = { receipts: string[]; primary?: string; refinement?: string;
  originalPromptSha256?: string; refinedPromptSha256?: string };
type Calls = { scope: Input; id: string; invalid: boolean; proof: Proof };
const generating = new AsyncLocalStorage<Calls>();
const usedResponses = new WeakSet<LLMReasonResult>();

/** Called by the production bridge after verification. Bad evidence only
 * disables reuse. Never turn a recording failure into a billable retry. */
export function recordMarketingFusionCompletion(response: LLMReasonResult) {
  const calls = generating.getStore();
  if (!calls || calls.scope !== active.getStore()) return;
  const { proof } = calls;
  try {
    if (response?.success !== true || !nativeReasonCompleted(response) || nativeReasonFailure(response) || usedResponses.has(response)
      || typeof response.content !== "string" || !row(response.data)
      || !isDeepStrictEqual(JSON.parse(response.content), response.data)) {
      calls.invalid = true;
      return;
    }
    usedResponses.add(response);
    const hash = fingerprint([response.content, response.usage]);
    if (Object.hasOwn(response.data, "shots")) {
      const shots = response.data.shots;
      if (proof.primary || !Array.isArray(shots) || shots.length !== 1 || shots[0]?.shotId !== calls.id
        || !row(shots[0].fields) || !Object.keys(shots[0].fields).length) calls.invalid = true;
      else proof.primary = hash;
    } else if (typeof response.data.prompt === "string" && response.data.prompt.trim() && Array.isArray(response.data.actions)) {
      if (proof.refinement) calls.invalid = true;
      proof.refinement = hash;
      proof.refinedPromptSha256 = digest(response.data.prompt.trim());
    }
    proof.receipts.push(hash);
  } catch {
    calls.invalid = true;
  }
}

/** The native process retries and swallows checkpoint errors, then deletes
 * the shared file even on partial failure. Keep its serial shot loop, but
 * replace that storage only on this invocation's private receiver. */
export function bindMarketingFusionCheckpoint(scoped: Row, blueprintHash: string, shots: Row[]): void {
  const input = active.getStore();
  if (!input) return;
  const process = scoped.process, fuse = scoped._fuseSingleShotWithDeadline;
  check(typeof process === "function" && typeof fuse === "function" && validHash(blueprintHash)
    && Array.isArray(shots) && shots.length, "BINDING");
  const ids = shots.map(shotId);
  check(new Set(ids).size === ids.length, "DUPLICATE");
  const inputs = shots.map(fingerprint);
  const order = fingerprint({ ids, inputs });
  let started = false;
  scoped.process = async (cards: Row[], blueprint: Row, options: Row = {}) => {
    check(!started && active.getStore() === input && options.blueprintHash === blueprintHash
      && Array.isArray(cards) && cards.length === shots.length && cards.every((card, i) => fingerprint(card) === inputs[i]), "BATCH");
    started = true;
    input.verify();
    const root = join(directory(input.directory), "native");
    mkdirSync(root, { mode: 0o700, recursive: true });
    check(!readdirSync(directory(root)).some(name => name.startsWith("fusion-")), "EXISTS");
    const prior = previous(input);
    const sources = new Map<number, { ref: Ref; text: string; result: Row }>();
    const keys = ids.map((id, i) => ({ schemaVersion: version, blueprintHash, order, position: i + 1, shotId: id, shotSha256: inputs[i] }));
    for (const [position, ref] of prior) {
      const text = original(ref);
      const saved: unknown = JSON.parse(text);
      check(row(saved) && row(saved.key) && saved.key.schemaVersion === version && saved.key.position === position
        && typeof saved.key.shotId === "string" && validHash(saved.key.blueprintHash) && validHash(saved.key.order)
        && validHash(saved.key.shotSha256) && eligible(saved.result, saved.key.shotId, saved.proof) && !Object.hasOwn(saved.result, "_blueprint")
        && saved.resultSha256 === fingerprint(saved.result) && text === archiveText(saved), "SNAPSHOT");
      if (isDeepStrictEqual(saved.key, keys[position - 1])) sources.set(position, { ref, text, result: saved.result });
    }
    // Native process can finish later shots after an earlier failure. Carry
    // authenticated drafts forward before the first new dispatch, so a second
    // interruption at that gap cannot erase progress after it.
    const written: Ref[] = [];
    for (const [position, source] of sources) {
      input.verify();
      check(original(source.ref) === source.text, "CHANGED");
      written.push(publish(root, "fusion-" + position + ".json", source.text));
    }
    let calls: Calls | undefined, failure: Error | undefined;
    let completed = -1;
    // A failed fill or refinement can be caught inside the native agent.
    // Require a measured response for every participating model call.
    const finalize = scoped._finalizeShotResult;
    if (typeof finalize === "function") {
      scoped._finalizeShotResult = (shot: unknown, draft: unknown, ...args: unknown[]) => {
        const slot = generating.getStore();
        if (slot && row(draft) && typeof draft.prompt === "string") slot.proof.originalPromptSha256 = digest(draft.prompt);
        return Reflect.apply(finalize, scoped, [shot, draft, ...args]);
      };
    }
    const call = scoped._callLLM;
    if (typeof call === "function") {
      scoped._callLLM = async (...args: unknown[]) => {
        if (failure) throw failure;
        const slot = generating.getStore();
        if (!slot) return Reflect.apply(call, scoped, args);
        const count = slot.proof.receipts.length;
        try {
          const answer = await Reflect.apply(call, scoped, args);
          if (!row(answer) || answer.degraded !== false) slot.invalid = true;
          return answer;
        } finally {
          if (slot.proof.receipts.length !== count + 1) slot.invalid = true;
        }
      };
    }
    scoped._fuseSingleShotWithDeadline = async (shot: Row, ...args: unknown[]) => {
      if (failure) throw failure;
      const index = scoped._currentShotIdx;
      try {
        input.verify();
        check(typeof index === "number" && Number.isSafeInteger(index) && !calls && active.getStore() === input
          && index > completed && shotId(shot) === ids[index] && fingerprint(shot) === inputs[index], "ORDER");
        const position = index + 1;
        const source = sources.get(position);
        if (source) {
          check(original(source.ref) === source.text, "CHANGED");
          completed = index;
          return shot._blueprint === undefined ? source.result : { ...source.result, _blueprint: shot._blueprint };
        }
        calls = { scope: input, id: ids[index]!, invalid: false, proof: { receipts: [] } };
      } catch (error) {
        failure = error instanceof Error ? error : new Error("MARKETING_FUSION_INPUT");
        throw failure;
      }
      const observed = calls;
      let result: unknown;
      try { result = await generating.run(observed, () => Reflect.apply(fuse, scoped, [shot, ...args])); }
      finally { calls = undefined; }
      completed = index;
      try {
        input.verify();
        if (!observed.invalid && eligible(result, ids[index]!, observed.proof) && isDeepStrictEqual(result._blueprint, shot._blueprint)) {
          // The native shot retains a shared, potentially large blueprint. Its
          // digest is already bound by the key. Restore only the current copy.
          const { _blueprint, ...draft } = result;
          const text = archiveText({ key: keys[index], result: draft, resultSha256: fingerprint(draft), proof: observed.proof });
          if (text) written.push(publish(root, "fusion-" + (index + 1) + ".json", text));
        }
      } catch (error) {
        // Throw outside process, never let a persistence fault retry the paid call.
        failure = error instanceof Error ? error : new Error("MARKETING_FUSION_WRITE");
      }
      return result;
    };
    const output = await Reflect.apply(process, scoped, [cards, blueprint, { ...options, checkpointManager: undefined }]);
    if (failure) throw failure;
    input.verify();
    for (const { ref } of sources.values()) original(ref);
    for (const ref of written) original(ref);
    return output;
  };
}
