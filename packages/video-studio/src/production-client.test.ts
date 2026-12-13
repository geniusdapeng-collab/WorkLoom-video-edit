import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProductionClient, renderServiceProject, type ProductionProjectResult, type ServiceShotList } from "./production-client.js";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");
const token = "test-workspace-token-never-log";
const qualificationToken = "test-qualification-never-log";
type Call = { route: string; body: Record<string, unknown>; method: string; authorization: string | null };
type Hook = (call: Call, value: unknown) => unknown | Promise<unknown>;
function fixture(hook?: Hook) {
  const calls: Call[] = [];
  const source: ServiceShotList = { projectId: "P", sourceStageRunId: "RUN", sourceAttempt: 2, promptsSha256: digest("archive"),
    shots: [{ shotId: "S1", durationSec: 6, prompt: '完整原稿\n"特殊字符"，片尾事实', fields: { scene: "无人庭院空镜" }, promptSha256: digest('完整原稿\n"特殊字符"，片尾事实') }] };
  const handle = async (call: Call): Promise<unknown> => {
    calls.push(call);
    const shot = String(call.body.shotId ?? "S1");
    const defaults: Record<string, unknown> = {
      "video.production.shots": structuredClone(source),
      "video.production.g8Status": {contract:{modelId:"model",aspectRatio:"16:9",resolution:"480p",generateAudio:true},
        ticket:{approvalId:"apr-1234567890abcdef1234",status:"approved",shotId:shot,modelId:"model",durationSec:6,
          scriptId:`SCRIPT-${shot}`,scriptVersion:1,qualificationId:`Q-${shot}`,payloadHash:digest("payload"),
          estimatedCny:2.5,allowOverage:false,requestHash:digest("request"),expiresAt:"2100-01-01T00:00:00Z",jobId:null}},
      "video.gen.estimate": { allowed: true, estimate: { cny: 2.5 } },
      "video.production.qualifyShot": { qualificationId: `Q-${shot}`, qualificationToken, scriptId: `SCRIPT-${shot}`, scriptVersion: 1,
        modelId: "model", params: call.body.params, mode: "auto", requestHash: digest("request"), payloadHash: digest("payload"), promptSha256: source.shots.find(s => s.shotId === shot)?.promptSha256, expiresAt: "2100-01-01T00:00:00Z" },
      "video.render.submit": { jobId: "J-S1", taskId: "T-S1", mock: false, durationSec: 6 },
      "video.render.poll": { checked: 1 },
      "video.gen.jobs": [{ id: "J-S1", project_id: "P", script_id: "SCRIPT-S1", script_version: 1, task_id: "T-S1", status: "done", mock: false, asset_id: "A-S1", local_path: "/trusted/media/s1.mp4", result_url: "https://cdn.example.test/file.mp4?signature=test-only", actual_cny: 2.3 }],
      "video.gen.catalog": { models: [{ id: "model", name: "fixture" }] },
    };
    const value = defaults[call.route];
    if (value === undefined) throw new Error(`Unexpected route ${call.route}`);
    return hook ? await hook(call, value) : value;
  };
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(init?.body ? String(init.body) : url.searchParams.get("input") ?? "{}");
    const value = await handle({ route: url.pathname.split("/").at(-1)!, body, method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization") });
    return value instanceof Response ? value : new Response(JSON.stringify({ result: { data: value } }));
  }) as typeof fetch;
  return { calls, source, handle, client: new ProductionClient({ api: "https://service.invalid", token, fetchImpl }) };
}
const run = (f: ReturnType<typeof fixture>, options: Partial<Parameters<typeof renderServiceProject>[0]> = {}) => renderServiceProject({ client: f.client, projectId: "P", modelId: "model", pollRounds: 1, pollIntervalMs: 0, wait: async () => undefined, ...options });

describe("service production client", () => {
  it("publishes a safe pending ticket and resumes the exact approved script without qualifying again", async () => {
    let approved = false;
    const f = fixture((call, value) => {
      if (call.route.endsWith("submit") && !approved) return new Response(JSON.stringify({error:{message:"G8_HUMAN_APPROVAL_REQUIRED:apr-1234567890abcdef1234"}}), { status: 412 });
      return value;
    });
    const pending = await run(f);
    expect(pending.shots[0]).toMatchObject({ status: "awaiting_approval", approvalId: "apr-1234567890abcdef1234" });
    expect(pending.status).toBe("unverified");
    expect(JSON.stringify(pending)).not.toContain(qualificationToken);
    approved = true;
    const result = await run(f, { only: ["S1"], resumeG8: pending, maxEstimatedCny: 2.5 });
    expect(result.status).toBe("done");
    expect(f.calls.filter(c => c.route.endsWith("qualifyShot"))).toHaveLength(1);
    expect(f.calls.filter(c => c.route.endsWith("submit")).at(-1)?.body).toEqual({
      g8ApprovalId: "apr-1234567890abcdef1234", modelId: "model", mode: "auto", durationSec: 6, scriptId: "SCRIPT-S1",
    });
  });
  it.each(["status","requestHash","payloadHash","qualificationId","scriptId","scriptVersion","approvalId","estimatedCny","durationSec","expiresAt","modelId","allowOverage","shotId"])("does not requalify or submit if the G8 ticket changed: %s", async key => {
    const f = fixture((call, value) => {
      if (call.route.endsWith("g8Status")) (value as {ticket: Record<string,unknown>}).ticket[key] = "changed";
      return value;
    });
    const pending = await run(f);
    Object.assign(pending.shots[0]!, {status:"awaiting_approval",approvalId:"apr-1234567890abcdef1234",jobId:undefined,taskId:undefined});
    f.calls.length=0;
    const r = await run(f,{only:["S1"],resumeG8:pending,maxEstimatedCny:2.5});
    expect(r.status).toBe("unverified");
    expect(f.calls.at(-1)?.route).toBe("video.production.g8Status");
    expect(f.calls.every(c=>c.method==="GET")).toBe(true);
  });
  it.each([
    ["payloadHash", digest("other payload")], ["qualificationId", "Q-other"], ["scriptVersion", 2],
    ["scriptId", "SCRIPT-other"], ["sourceStageRunId", "OUTDATED"], ["sourceAttempt", 4],
  ] as const)("checks the original shot receipt %s before resuming", async (key, altered) => {
    const f = fixture((call, value) => call.route.endsWith("submit")
      ? new Response(JSON.stringify({error:{message:"G8_HUMAN_APPROVAL_REQUIRED:apr-1234567890abcdef1234"}}), {status:412}) : value);
    const pending = await run(f);
    Object.assign(pending.shots[0]!, { [key]: altered });
    f.calls.length = 0;
    const result = await run(f, { only: ["S1"], maxEstimatedCny: 2.5, resumeG8: pending });
    expect(result.shots[0]?.error).toContain("G8_RESUME_INVALID");
    expect(f.calls.every(call => call.method === "GET")).toBe(true);
  });
  it.each(["pending", "approved", "consumed", "submitted", "outcome_unknown", "unexpected", "disabled", "wrong-model"])(
    "reads every HappyWan ticket before any review or receipt overwrite (%s)", async status => {
      const f = fixture((call, value) => {
        if (call.route.endsWith("g8Status")) {
          const contract = { modelId: "happywan", aspectRatio: "16:9", resolution: "480p", generateAudio: true };
          if (call.body.shotId === "S1") return { contract, ticket: null };
          if (status === "disabled") return { contract: null, ticket: null };
          if (status === "wrong-model") return { contract: { ...contract, modelId: "other" }, ticket: null };
          return { contract, ticket: { status, modelId: "happywan", shotId: "S2" } };
        }
        return value;
      });
      f.source.shots.push({ ...f.source.shots[0]!, shotId: "S2" });
      const saved: ProductionProjectResult[] = [];
      await expect(run(f, { modelId: "happywan", onProgress: result => { saved.push(result); } })).rejects.toThrow("G8_");
      expect(f.calls.filter(c => c.route.endsWith("g8Status")).map(c => c.body.shotId)).toEqual(["S1", "S2"]);
      expect(f.calls.every(c => c.method === "GET")).toBe(true);
      expect(saved).toHaveLength(0);
    });
  it.each([null, "expired", "stale", "rejected"])("allows fresh HappyWan qualification with no active ticket (%s)", async status => {
    const f = fixture((call, value) => {
      if (call.route.endsWith("g8Status")) return {
        contract: { modelId: "happywan", aspectRatio: "16:9", resolution: "480p", generateAudio: true },
        ticket: status === null ? null : { status, shotId: "S1", modelId: "happywan" },
      };
      if (call.route.endsWith("qualifyShot")) return { ...(value as object), modelId: "happywan" };
      if (call.route.endsWith("submit")) return new Response(JSON.stringify({error:{message:"G8_HUMAN_APPROVAL_REQUIRED:apr-1234567890abcdef1234"}}), {status:412});
      return value;
    });
    const result = await run(f, { modelId: "happywan" });
    expect(result.shots[0]?.status).toBe("awaiting_approval");
    expect(f.calls.map(c => c.route)).toEqual(["video.production.shots", "video.gen.estimate", "video.production.g8Status",
      "video.production.qualifyShot", "video.production.shots", "video.render.submit"]);
  });
  it("cannot mistake an expiring supplier URL for a local media receipt or expose it in a diagnostic", async () => {
    const signed = "https://cdn.example.test/file.mp4?signature=test-only";
    for (const fault of ["path", "error"]) {
      const f = fixture((call, value) => {
        if (call.route.endsWith("jobs")) {
          if (fault === "error") throw new Error("unavailable " + signed);
          return [{ ...(value as object[])[0], local_path: signed, result_url: signed }];
        }
        return value;
      });
      const result = await run(f);
      expect(result.status).toBe("unverified");
      expect(JSON.stringify(result)).not.toContain("signature=test-only");
    }
  });
  it("rejects isolated approval IDs, batch resumption and missing budgets before contacting the service", async () => {
    const f=fixture();
    await expect(run(f,{g8ApprovalId:"apr-any"})).rejects.toThrow("G8_RESUME");
    await expect(run(f,{resumeG8:{} as ProductionProjectResult})).rejects.toThrow("G8_RESUME");
    await expect(run(f,{only:["S1"],resumeG8:{} as ProductionProjectResult})).rejects.toThrow("G8_RESUME");
    expect(f.calls).toHaveLength(0);
  });

  it("accepts authenticated service contract defaults while preserving every explicit caller parameter", async () => {
    const defaults = { aspectRatio: "9:16", resolution: "1080p", generateAudio: true,
      cameraFixed: true, referenceImageUrls: ["data:image/png;base64,YXBwcm92ZWQ="] };
    const f = fixture((call, value) => call.route.endsWith("qualifyShot")
      ? { ...(value as object), params: { ...defaults, ...(call.body.params as object) } } : value);
    expect((await run(f)).status).toBe("done");
    expect(f.calls.find(call => call.route.endsWith("submit"))!.body).toEqual({ qualificationToken });
    const changed = fixture((call, value) => call.route.endsWith("qualifyShot")
      ? { ...(value as object), params: { ...(call.body.params as object), aspectRatio: "16:9" } } : value);
    expect((await run(changed, { params: { aspectRatio: "9:16" } })).status).toBe("unverified");
    expect(changed.calls.some(call => call.route.endsWith("submit"))).toBe(false);
  });
  it("quotes before review, submits only qualification, and persists exact service revision without credentials", async () => {
    const f = fixture(); const snapshots: ProductionProjectResult[] = [];
    const result = await run(f, { params: { aspectRatio: "16:9", generateAudio: false }, onProgress: value => { snapshots.push(value); } });
    expect(result).toMatchObject({ status: "done", estimatedCny: 2.5, sourceAttempt: 2, shots: [{ seconds: 6, status: "done", scriptId: "SCRIPT-S1", actualCny: 2.3 }] });
    expect(f.calls.map(c => c.route)).toEqual(["video.production.shots", "video.gen.estimate", "video.production.qualifyShot", "video.production.shots", "video.render.submit", "video.render.poll", "video.gen.jobs"]);
    expect(f.calls.find(c => c.route.endsWith("qualifyShot"))!.body.params).toEqual({ durationSec: 6, aspectRatio: "16:9", generateAudio: false });
    expect(f.calls.find(c => c.route.endsWith("submit"))!.body).toEqual({ qualificationToken });
    expect(f.calls.every(c => c.authorization === `Bearer ${token}`)).toBe(true);
    expect(JSON.stringify(snapshots)).not.toContain(token); expect(JSON.stringify(snapshots)).not.toContain(qualificationToken);
    expect(snapshots.some(s => s.shots[0]!.status === "submitted")).toBe(true);
    expect(JSON.stringify(snapshots)).not.toContain("signature=test-only");
  });
  it.each(["http://public.example", "https://user:pass@example.com", "https://example.com/?secret=1"])("rejects unsafe credential endpoint %s", api => {
    expect(() => new ProductionClient({ api, token })).toThrow("API_ENDPOINT_INVALID");
  });
  it("requires auth and rejects invalid limits before contacting service", async () => {
    expect(() => new ProductionClient({ api: "http://127.0.0.1", token: "" })).toThrow("AUTH_REQUIRED");
    const f = fixture(); await expect(run(f, { pollRounds: -1 })).rejects.toThrow("LIMIT_INVALID"); expect(f.calls).toHaveLength(0);
    await expect(run(f, { params: { durationSec: 12 } })).rejects.toThrow("DURATION_SOURCE_REQUIRED");
  });
  it.each(["hash", "duplicate", "empty", "scope"])("refuses invalid current source %s before paid operations", async mode => {
    const f = fixture((_call, value) => value);
    if (mode === "hash") f.source.shots[0]!.prompt += "changed";
    if (mode === "duplicate") f.source.shots.push(structuredClone(f.source.shots[0]!));
    if (mode === "empty") f.source.shots = [];
    if (mode === "scope") f.source.projectId = "OTHER";
    await expect(run(f)).rejects.toThrow("SOURCE_INVALID"); expect(f.calls).toHaveLength(1);
  });
  it("does not turn an unknown or repeated --only into full-project generation", async () => {
    for (const only of [["GHOST"], ["S1", "S1"]]) {
      const f = fixture(); await expect(run(f, { only })).rejects.toThrow("SHOT_SCOPE_INVALID"); expect(f.calls).toHaveLength(1);
    }
  });
  it("budget denial or aggregate limit stops before any review or generation", async () => {
    const f = fixture(); await expect(run(f, { maxEstimatedCny: 2 })).rejects.toThrow("BUDGET_EXCEEDED");
    expect(f.calls.every(c => c.method === "GET")).toBe(true);
    const denied = fixture((c, value) => c.route.endsWith("estimate") ? { allowed: false, reason: "budget closed" } : value);
    await expect(run(denied)).rejects.toThrow("BUDGET_UNVERIFIED"); expect(denied.calls.every(c => c.method === "GET")).toBe(true);
  });
  it("missing estimates and malformed/HTTP errors never become implicit success", async () => {
    for (const response of [new Response("invalid"), new Response(JSON.stringify({ error: { message: "denied" } }), { status: 403 }), new Response(JSON.stringify({ result: {} }))]) {
      const f = fixture(() => response); await expect(run(f)).rejects.toThrow(); expect(f.calls).toHaveLength(1);
    }
    const f = fixture((c, v) => c.route.endsWith("estimate") ? { allowed: true } : v);
    await expect(run(f)).rejects.toThrow("BUDGET_UNVERIFIED");
  });
  it.each(["params", "promptSha256", "modelId", "requestHash"])("different qualification %s cannot be submitted", async key => {
    const f = fixture((c, value) => c.route.endsWith("qualifyShot") ? { ...(value as object), [key]: key === "params" ? { durationSec: 30 } : "wrong" } : value);
    const result = await run(f); expect(result.status).toBe("unverified"); expect(f.calls.some(c => c.route.endsWith("submit"))).toBe(false);
  });
  it("unknown submit outcome stops the batch without retry and redacts both credentials", async () => {
    const f = fixture((c, value) => { if (c.route.endsWith("submit")) throw new Error(`${token} ${qualificationToken}: socket lost`); return value; });
    const result = await run(f); expect(result.shots[0]!.status).toBe("unknown");
    expect(f.calls.filter(c => c.route.endsWith("submit"))).toHaveLength(1); expect(f.calls.some(c => c.route.endsWith("poll"))).toBe(false);
    expect(JSON.stringify(result)).not.toContain(token); expect(JSON.stringify(result)).not.toContain(qualificationToken);
  });
  it("same prompt in a newer preproduction attempt cannot be mislabeled as the quoted revision", async () => {
    const f = fixture((call, value) => { if (call.route.endsWith("qualifyShot")) { f.source.sourceAttempt += 1; f.source.sourceStageRunId = "NEW-RUN"; } return value; });
    const result = await run(f);
    expect(result.status).toBe("unverified"); expect(result.shots[0]!.error).toContain("SOURCE_CHANGED");
    expect(f.calls.some(c => c.route.endsWith("submit"))).toBe(false);
  });
  it("mock or malformed submission receipt cannot claim a real delivery", async () => {
    for (const reply of [{ jobId: "J-S1", taskId: "T-S1", mock: true, durationSec: 6 }, { jobId: "J-S1", mock: false, durationSec: 6 }]) {
      const f = fixture((c, value) => c.route.endsWith("submit") ? reply : value);
      expect((await run(f)).status).toBe("unverified"); expect(f.calls.filter(c => c.route.endsWith("submit"))).toHaveLength(1);
    }
  });
  it.each(["project_id", "script_id", "script_version", "task_id", "mock", "asset_id", "local_path"])("does not reuse a mismatched or incomplete job %s", async key => {
    const f = fixture((c, value) => c.route.endsWith("jobs") ? [{ ...(value as object[])[0], [key]: key === "script_version" ? 2 : key === "mock" ? true : key === "asset_id" || key === "local_path" ? null : "OTHER" }] : value);
    expect((await run(f)).status).toBe("unverified");
  });
  it("finishes the first accepted shot when a later POST is lost, without submitting the rest", async () => {
    let submitted = 0;
    const f = fixture((call, value) => {
      if (call.route.endsWith("submit") && ++submitted === 2) return new Response("no ACK", { status: 503 });
      return value;
    });
    for (const shotId of ["S2", "S3"]) f.source.shots.push({ ...f.source.shots[0]!, shotId });
    const result = await run(f);
    expect(result.status).toBe("unverified");
    expect(result.shots.map(s => s.status)).toEqual(["done", "unknown", "ready"]);
    expect(submitted).toBe(2);
    expect(f.calls.filter(c => c.route.endsWith("qualifyShot"))).toHaveLength(2);
  });
  it("keeps querying an accepted task through transient poll, job lookup and delayed ingest", async () => {
    let polls = 0, reads = 0;
    const f = fixture((call, value) => {
      if (call.route.endsWith("poll") && ++polls === 1) throw new Error("socket reset");
      if (call.route.endsWith("jobs")) {
        reads++;
        if (reads === 1) return new Response("gateway timeout", { status: 504 });
        if (reads === 2) return [{ ...(value as object[])[0], asset_id: null, local_path: null }];
      }
      return value;
    });
    const r = await run(f, { pollRounds: 4 });
    expect(r.status).toBe("done");
    expect(r.shots[0]?.error).toBeUndefined();
    expect(f.calls.filter(c => c.route.endsWith("submit"))).toHaveLength(1);
    expect(f.calls.filter(c => c.route.endsWith("qualifyShot"))).toHaveLength(1);
    expect(polls).toBe(4);
  });
  it("preserves an accepted job on exhausted query retries and stops on permission denial", async () => {
    for (const [status, count] of [[429, 3], [503, 3], [403, 1]] as const) {
      const f = fixture((c, value) => c.route.endsWith("jobs") ? new Response("denied", { status }) : value);
      const r = await run(f, { pollRounds: 3 });
      expect(r.shots[0]).toMatchObject({ taskId: "T-S1", status: "unknown" });
      expect(f.calls.filter(c => c.route.endsWith("jobs"))).toHaveLength(count);
      expect(f.calls.filter(c => c.route.endsWith("submit"))).toHaveLength(1);
    }
  });
  it("does not reject an exact budget due to binary decimal accumulation", async () => {
    const f = fixture((c, value) => c.route.endsWith("estimate")
      ? { allowed: true, estimate: { cny: c.body.seconds === 6 ? 0.1 : 0.2 } } : value);
    f.source.shots.push({ ...f.source.shots[0]!, shotId: "S2", durationSec: 7 });
    const r = await run(f, { maxEstimatedCny: 0.3, pollRounds: 0 });
    expect(r.estimatedCny).toBe(0.3);
    expect(f.calls.some(c => c.route.endsWith("qualifyShot"))).toBe(true);
  });
  it("records failed and poll-limited jobs without resubmission", async () => {
    const failed = fixture((c, value) => c.route.endsWith("jobs") ? [{ ...(value as object[])[0], status: "failed" }] : value);
    expect((await run(failed)).status).toBe("failed");
    const timeout = fixture(); const r = await run(timeout, { pollRounds: 0 });
    expect(r).toMatchObject({ status: "unverified", shots: [{ status: "unknown" }] });
    expect(timeout.calls.filter(c => c.route.endsWith("submit"))).toHaveLength(1);
  });
  it("failed local persistence prevents starting paid work", async () => {
    const f = fixture(); await expect(run(f, { onProgress: () => { throw new Error("disk full"); } })).rejects.toThrow("disk full");
    expect(f.calls.every(c => c.method === "GET")).toBe(true);
  });
});

async function command(args: string[], api: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/tools/render-project.mts", ...args], {
      cwd: root, env: { ...process.env, WORKLOOM_API: api, WORKLOOM_TOKEN: token, ARK_API_KEY: "", VOLCENGINE_ARK_API_KEY: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = ""; child.stdout.on("data", data => { output += data; }); child.stderr.on("data", data => { output += data; });
    child.on("error", reject); child.on("close", code => resolveCommand({ code, output }));
  });
}
describe("real render-project CLI over authenticated HTTP", () => {
  it("normal service entry uses only token submit, saves safe receipt, and never creates CMS or calls a provider", async () => {
    const f = fixture(); const server = createServer(async (req, res) => {
      try {
        const parts: Buffer[] = []; for await (const part of req) parts.push(Buffer.from(part));
        const url = new URL(req.url!, "http://127.0.0.1");
        const body = JSON.parse(parts.length ? Buffer.concat(parts).toString() : url.searchParams.get("input") ?? "{}");
        const value = await f.handle({ route: url.pathname.split("/").at(-1)!, body, method: req.method!, authorization: req.headers.authorization ?? null });
        res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ result: { data: value } }));
      } catch (error) { res.statusCode = 500; res.end(JSON.stringify({ error: { message: String(error) } })); }
    });
    await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
    const api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const dir = mkdtempSync(join(tmpdir(), "production-cli-")); dirs.push(dir); const summary = join(dir, "receipt.json");
    try {
      const result = await command(["--project", "P", "--model", "model", "--poll-rounds", "1", "--poll-interval-ms", "0", "--summary-out", summary], api);
      expect(result.code, result.output).toBe(0);
      const saved = readFileSync(summary, "utf8"); expect(JSON.parse(saved).status).toBe("done"); expect(saved).not.toContain(qualificationToken); expect(result.output).not.toContain(token);
      expect(f.calls.find(c => c.route.endsWith("submit"))!.body).toEqual({ qualificationToken });
      expect(JSON.parse(saved).shots[0].localPath).toBe("/trusted/media/s1.mp4");
      expect(saved + result.output).not.toContain("signature=test-only");
      const beforeResume = f.calls.length;
      const resume = ["--project","P","--model","model","--resume-g8-from",summary,"--max-estimated-cny","2.5","--only","S1"];
      const overwrite = await command([...resume,"--summary-out",summary],api);
      expect(overwrite.code).not.toBe(0);
      expect(readFileSync(summary,"utf8")).toBe(saved);
      expect(f.calls).toHaveLength(beforeResume);
      const done = await command([...resume,"--summary-out",join(dir,"resume.json")],api);
      expect(done.code).not.toBe(0);
      expect(f.calls.slice(beforeResume).every(c => c.method === "GET")).toBe(true);
      const count = f.calls.length;
      const rejected = await command(["--project", "P", "--model", "model", "--shots", "local.json"], api);
      expect(rejected.code).not.toBe(0); expect(rejected.output).toContain("LOCAL_PRODUCTION_OVERRIDE_REJECTED"); expect(f.calls).toHaveLength(count);
      const models = await command(["--list-models"], api); expect(models.code, models.output).toBe(0); expect(models.output).toContain('"model"');
    } finally { server.closeAllConnections(); await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())); }
  }, 30_000);
});
