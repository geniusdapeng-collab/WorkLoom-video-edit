import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkloomLLMEngine, nativeReasonCompleted, type LLMReasonResult } from "./llm-adapter.js";
import { bindMarketingFusionCheckpoint, recordMarketingFusionCompletion, withMarketingFusionCheckpoint } from "./marketing-fusion-checkpoint.js";

const { PromptFusionAgent } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const plan = sha("bound blueprint with approved skill plan");
const roots: string[] = [];
function fresh() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fusion-test-")));
  roots.push(root);
  mkdirSync(join(root, "native"), { mode: 0o700 });
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: false });
  vi.restoreAllMocks();
});
function refs(dir: string) {
  const native = join(dir, "native");
  const files = readdirSync(native).sort();
  const names = files.filter(file => /^[a-zA-Z0-9_-]+\.json$/u.test(file));
  expect(files).toHaveLength(names.length * 2);
  return names.map(name => {
    const path = join(native, name), data = readFileSync(path);
    expect(readFileSync(path + ".sha256", "utf8")).toBe(sha(data) + "\n");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    return { path, sha256: sha(data), bytes: data.length };
  });
}

type Card = { shotId: string; duration: number; _skillContext: string };
const card = (n: number): Card => ({ shotId: "SC0" + n, duration: 5, _skillContext: "slow tilt " + n });
const cards = [card(1), card(2), card(3)];
const responseData = (id: string) => ({ shots: [{ shotId: id, fields: { scene: "棚顶逐渐开启 " + id } }] });
const draft = (shot: Card) => ({ ...shot, prompt: "镜头 " + shot.shotId, fields: { scene: "开场" }, degraded: false });

/** Exercise the real adapter's completion marker with an in-memory transport. */
async function measured(data: unknown, id = "offline-answer") {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
    id, model: "deepseek-flash", object: "chat.completion",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(data) } }],
    usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 },
  }));
  const engine = new WorkloomLLMEngine({ baseUrl: "https://provider.invalid", apiKey: "test-only", model: "deepseek-flash", fetchImpl });
  const response = await engine.reasonStructured("原生逐镜输入", { type: "object" });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(nativeReasonCompleted(response)).toBe(Boolean(id));
  return response;
}

type Config = Parameters<typeof withMarketingFusionCheckpoint>[0];
const config = (priorDirectory?: string): Config => ({
  directory: fresh(), verify: vi.fn(),
  ...(priorDirectory ? { priorDirectory, priorFiles: refs(priorDirectory) } : {}),
});
type Generate = (shot: Card) => Promise<unknown>;
async function generate(shot: Card) {
  recordMarketingFusionCompletion(await measured(responseData(shot.shotId)));
  return draft(shot);
}
function batch(input: Config, create: Generate = generate, shots = cards, blueprintHash = plan) {
  const calls = vi.fn(create);
  const agent = {
    _currentShotIdx: -1,
    _fuseSingleShotWithDeadline: calls,
    async process(rows: Card[], _blueprint: unknown, opts: { checkpointManager?: unknown; blueprintHash: string }) {
      expect(opts.checkpointManager).toBeUndefined();
      const result = [];
      for (const [i, shot] of rows.entries()) {
        this._currentShotIdx = i;
        result.push(await this._fuseSingleShotWithDeadline(shot));
      }
      return result;
    },
  };
  const run = () => withMarketingFusionCheckpoint(input, async () => {
    bindMarketingFusionCheckpoint(agent, blueprintHash, shots);
    return agent.process(structuredClone(shots), {}, { checkpointManager: {}, blueprintHash });
  });
  return { run, calls, agent };
}

describe("same-attempt marketing fusion", () => {
  it("does nothing outside the active scope", () => {
    const agent = { process: vi.fn() };
    const original = agent.process;
    bindMarketingFusionCheckpoint(agent, "ignored", []);
    recordMarketingFusionCompletion({ success: false });
    expect(agent.process).toBe(original);
    expect(withMarketingFusionCheckpoint(config(), () => 42)).toBe(42);
  });

  it("persists each completed shot before the next one and retains exact bytes across repeated interruptions", async () => {
    const first = config();
    const partial = batch(first, async shot => {
      if (shot.shotId === "SC03") throw new Error("local stop");
      return generate(shot);
    });
    await expect(partial.run()).rejects.toThrow("local stop");
    const source = refs(first.directory);
    expect(source.map(x => basename(x.path))).toEqual(["fusion-1.json", "fusion-2.json"]);
    const second = config(first.directory), next = batch(second);
    expect(await next.run()).toEqual(cards.map(draft));
    expect(next.calls.mock.calls.map(([s]) => s.shotId)).toEqual(["SC03"]);
    expect(refs(second.directory).slice(0, 2).map(x => x.sha256)).toEqual(source.map(x => x.sha256));
    const third = config(second.directory), final = batch(third);
    expect(await final.run()).toEqual(cards.map(draft));
    expect(final.calls).not.toHaveBeenCalled();
    expect(refs(third.directory)).toHaveLength(3);
  });

  it("replays only verified shots around a gap", async () => {
    const first = config();
    await batch(first, async s => ({ ...await generate(s), degraded: s.shotId === "SC02" })).run();
    expect(refs(first.directory).map(x => basename(x.path))).toEqual(["fusion-1.json", "fusion-3.json"]);
    const replay = batch(config(first.directory));
    expect(await replay.run()).toEqual(cards.map(draft));
    expect(replay.calls.mock.calls.map(([s]) => s.shotId)).toEqual(["SC02"]);
  });

  it("runs the native serial fusion loop, retaining only the original draft on measured guard rejection", async () => {
    const first = config();
    const execute = (input: Config) => withMarketingFusionCheckpoint(input, async () => {
      const original = new PromptFusionAgent({ llmTimeout: 45_000 });
      const scoped = Object.create(original);
      const calls = vi.fn(async (_prompt: string, schema: { shots?: Array<{ fields: Record<string, string> }> }) => {
        const fields = schema.shots?.[0]?.fields;
        const data = fields ? { shots: [{ shotId: "SC01", fields: Object.fromEntries(Object.keys(fields)
          .map(key => [key, "天文观测台镜头细节".repeat(32)])) }] } : { prompt: "过短", actions: [] };
        const result = await measured(data);
        recordMarketingFusionCompletion(result);
        return { result: result.data, degraded: false };
      });
      scoped._callLLM = calls;
      scoped._semanticPass = Object.create(original._semanticPass);
      scoped._semanticPass.callLLM = (...args: unknown[]) => scoped._callLLM(...args);
      const load = vi.spyOn(original, "_loadSubCheckpoint");
      bindMarketingFusionCheckpoint(scoped, plan, [card(1)]);
      const result = await scoped.process([card(1)], {}, { checkpointManager: {}, blueprintHash: plan });
      expect(result.stats).toMatchObject({ total: 1, success: 1, failed: 0 });
      expect(load).not.toHaveBeenCalled();
      expect(result.shots[0].semanticRefinement).toMatchObject({ applied: false, fallbackReason: expect.stringMatching(/^守卫拦截/u) });
      expect(result.shots[0].prompt).not.toBe("过短");
      expect(result.shots[0].degraded).toBe(false);
      return { calls, result };
    });
    const initial = await execute(first);
    expect(initial.calls).toHaveBeenCalledTimes(2);
    expect(refs(first.directory)).toHaveLength(1);
    const replay = await execute(config(first.directory));
    expect(replay.calls).not.toHaveBeenCalled();
    expect(replay.result).toEqual(initial.result);
  });

  it.each(["blueprint", "skills", "duration", "order", "no ledger"] as const)("does not adopt stale evidence (%s)", async change => {
    const first = config();
    await batch(first).run();
    const next = config(first.directory);
    const shots = structuredClone(cards);
    if (change === "skills") shots[0]!._skillContext = "固定机位";
    if (change === "duration") shots[0]!.duration++;
    if (change === "order") shots.reverse();
    if (change === "no ledger") delete next.priorFiles;
    const replay = batch(next, generate, shots, change === "blueprint" ? sha("new blueprint") : plan);
    await replay.run();
    expect(replay.calls).toHaveBeenCalledTimes(3);
  });

  it.each(["no marker", "counterfeit", "missing response id", "wrong id", "fenced", "degraded", "partial",
    "guard without second call", "empty fields", "error", "credentials", "fill only"] as const)(
    "does not retain or retry a non-reusable result (%s)", async issue => {
      const root = config();
      const one = batch(root, async shot => {
        const data = issue === "fill only" ? { fields: { scene: "local" } } : responseData(issue === "wrong id" ? "wrong" : shot.shotId);
        const answer: LLMReasonResult = await measured(data, issue === "missing response id" ? "" : "offline-answer");
        if (issue === "fenced") answer.content = "invalid json";
        if (issue !== "no marker") recordMarketingFusionCompletion(issue === "counterfeit" ? { ...answer } : answer);
        return { ...draft(shot), degraded: issue === "degraded",
          ...(issue === "error" ? { error: "timeout" } : {}),
          ...(issue === "empty fields" ? { fields: {} } : {}),
          ...(issue === "credentials" ? { agentConfig: { local: true } } : {}),
          ...(issue === "partial" ? { degradedFields: ["scene"] } : {}),
          ...(issue === "guard without second call" ? { semanticRefinement: { applied: false, fallbackReason: "守卫拦截(1项):过短" } } : {}),
        };
      }, [card(1)]);
      await one.run();
      expect(one.calls).toHaveBeenCalledTimes(1);
      expect(refs(root.directory)).toHaveLength(0);
    });

  it.each(["sha", "sidecar", "links", "symlink", "size", "scope", "duplicate", "digest and sidecar", "path", "output link"] as const)(
    "rejects changed evidence before invoking a model (%s)", async issue => {
      const first = config();
      await batch(first, generate, [card(1)]).run();
      const next = config(first.directory), ref = next.priorFiles![0]!;
      const file = ref.path;
      if (issue === "sha") ref.sha256 = sha("replaced");
      if (issue === "sidecar") writeFileSync(file + ".sha256", sha("incorrect") + "\n");
      if (issue === "links") linkSync(file, join(first.directory, "link"));
      if (issue === "symlink") { renameSync(file, file + ".old"); symlinkSync(file + ".old", file); }
      if (issue === "size") ref.bytes = 1;
      if (issue === "scope") next.priorDirectory = fresh();
      if (issue === "duplicate") next.priorFiles!.push(ref);
      if (issue === "digest and sidecar") {
        const changed = readFileSync(file, "utf8").replace("镜头", "坏稿");
        writeFileSync(file, changed);
        writeFileSync(file + ".sha256", sha(changed) + "\n");
      }
      if (issue === "path") ref.path = join(first.directory, "fusion-1.json");
      if (issue === "output link") {
        const target = join(next.directory, "native");
        renameSync(target, target + ".old");
        symlinkSync(target + ".old", target);
      }
      const replay = batch(next, generate, [card(1)]);
      await expect(replay.run()).rejects.toThrow();
      expect(replay.calls).not.toHaveBeenCalled();
    });

  it("refuses duplicate IDs, stale scope and reuse of output files", async () => {
    await expect(batch(config(), generate, [card(1), card(1)]).run()).rejects.toThrow("DUPLICATE");
    const first = config();
    await batch(first, generate, [card(1)]).run();
    const stored = refs(first.directory);
    const repeat = batch(first);
    await expect(repeat.run()).rejects.toThrow("EXISTS");
    expect(repeat.calls).not.toHaveBeenCalled();
    expect(refs(first.directory)).toEqual(stored);
    const invalid = config(first.directory);
    invalid.verify = () => { throw new Error("scope changed"); };
    await expect(batch(invalid).run()).rejects.toThrow("scope changed");
  });

  it("does not overwrite or retry after a concurrent publish", async () => {
    const first = config(), path = join(first.directory, "native", "fusion-1.json");
    const run = batch(first, async shot => {
      writeFileSync(path, "reserved", { flag: "wx" });
      return generate(shot);
    }, [card(1)]);
    await expect(run.run()).rejects.toThrow("EEXIST");
    expect(run.calls).toHaveBeenCalledTimes(1);
    expect(readFileSync(path, "utf8")).toBe("reserved");
  });

  it("keeps later verified shots when another interruption happens at the first gap", async () => {
    const first = config();
    await batch(first, async shot => shot.shotId === "SC01" ? draft(shot) : generate(shot)).run();
    const second = config(first.directory);
    await expect(batch(second, async () => { throw new Error("interrupted again"); }).run()).rejects.toThrow("interrupted again");
    expect(refs(second.directory).map(x => basename(x.path))).toEqual(["fusion-2.json", "fusion-3.json"]);
    const last = batch(config(second.directory));
    expect(await last.run()).toEqual(cards.map(draft));
    expect(last.calls).toHaveBeenCalledTimes(1);
  });

  it("rebinds an inherited blueprint from the current hash-matching input without copying it to every file", async () => {
    const first = config();
    const shots = [{ ...card(1), _blueprint: { config: { scene: "private upstream text" } } }];
    const before = await batch(first, generate, shots).run();
    const ref = refs(first.directory)[0]!;
    expect(readFileSync(ref.path, "utf8")).not.toContain("private upstream text");
    const restored = batch(config(first.directory), generate, shots);
    expect(await restored.run()).toEqual(before);
    expect(restored.calls).not.toHaveBeenCalled();
    shots[0]!._blueprint.config.scene = "revised";
    const after = batch(config(first.directory), generate, shots);
    await after.run();
    expect(after.calls).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a completion object from another execution", async () => {
    const same = await measured(responseData("SC01"));
    const old = config(), next = config();
    for (const result of [old, next]) {
      await batch(result, async shot => {
        recordMarketingFusionCompletion(same);
        return draft(shot);
      }, [card(1)]).run();
    }
    expect(refs(old.directory)).toHaveLength(1);
    expect(refs(next.directory)).toHaveLength(0);
  });

  it("fails closed when a verified source changes mid-process", async () => {
    const first = config();
    await batch(first, async shot => shot.shotId === "SC01" ? draft(shot) : generate(shot)).run();
    const next = config(first.directory);
    const replay = batch(next, async shot => {
      writeFileSync(next.priorFiles![0]!.path, "{}");
      return generate(shot);
    });
    await expect(replay.run()).rejects.toThrow("DIGEST");
    expect(replay.calls).toHaveBeenCalledTimes(1);
  });

  it.each(["applied", "rule", "different", "network", "missing", "degraded"] as const)(
    "requires both measured sources and the matching selected draft for refinement (%s)", async mode => {
      const input = config();
      const owner = {
        _currentShotIdx: 0,
        async process(shots: Card[], _blueprint: unknown, _options: unknown) {
          return this._fuseSingleShotWithDeadline(shots[0]!);
        },
        async _callLLM() {
          const response = await measured({ prompt: "精炼稿", actions: [] });
          if (mode !== "missing") recordMarketingFusionCompletion(response);
          return { result: response.data, degraded: mode === "degraded" };
        },
        async _finalizeShotResult(_shot: Card, original: ReturnType<typeof draft>) {
          await this._callLLM();
          const applied = mode === "applied";
          return { ...original, prompt: applied ? "精炼稿" : mode === "different" ? "异稿" : original.prompt,
            semanticRefinement: { applied, actions: [], fallbackReason: applied ? null
              : mode === "network" ? "LLM调用异常:timeout" : "守卫拦截(2项):台词过长" } };
        },
        async _fuseSingleShotWithDeadline(shot: Card) {
          const original = await generate(shot);
          return this._finalizeShotResult(shot, original);
        },
      };
      await withMarketingFusionCheckpoint(input, async () => {
        bindMarketingFusionCheckpoint(owner, plan, [card(1)]);
        await owner.process([card(1)], {}, { blueprintHash: plan });
      });
      expect(refs(input.directory)).toHaveLength(mode === "applied" || mode === "rule" ? 1 : 0);
    });

  it("isolates simultaneous attempts with the same shot ids", async () => {
    const a = config(), b = config();
    const jobs = [a, b].map((input, n) => batch(input, async shot => ({ ...await generate(shot), prompt: "film-" + n })));
    await Promise.all(jobs.map(j => j.run()));
    for (const [n, input] of [a, b].entries()) {
      const replay = batch(config(input.directory));
      expect((await replay.run()).map(s => (s as { prompt: string }).prompt)).toEqual(cards.map(() => "film-" + n));
      expect(replay.calls).not.toHaveBeenCalled();
    }
  });
});
