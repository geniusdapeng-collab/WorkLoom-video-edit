/** Isolated workshop bytes and mock text transport. No real profiles or services. */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compilePromptShot, promptFieldPolicy, type PromptCompileOptions } from "@hyperreality/video-studio";
import { productFixture } from "./product-binding.test-support.js";
import { attachProductBindings, productPin, productSelectionMetadata } from "./product-binding.js";
import { canonicalRenderJson } from "./gen/compiled-request.js";
import { fetchMarketingSource } from "./marketing-source-fetcher.js";
import { finalizeMarketingFacts, prepareMarketingFacts, verifyMarketingFacts } from "./marketing-authority.js";
import { g6ProductUse, productAuthorInput, reviewedProductUse } from "./marketing-product-review.js";

const scope = { tenantId: "t", workspaceId: "w", projectId: "p", runId: "r", attempt: 2 };
let dir: string;
beforeEach(async () => { dir = await realpath(await mkdtemp(path.join(tmpdir(), "workshop-review-"))); });
afterEach(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

function fixture(origin: "photo" | "catalog" = "catalog") {
  const { settings, shop, revision } = productFixture(dir, scope, scope.projectId, origin);
  const env = { ...settings, LLM_BASE_URL: "https://api.deepseek.com", LLM_API_KEY: "simulation-only", LLM_MODEL: "deepseek-flash" };
  const pin = productPin(env)!;
  const metadata = productSelectionMetadata({ brief: { product: revision.name } }, pin, false);
  const g1 = JSON.stringify({ facts: { scope }, requestedMetadata: metadata });
  const draft = ["桌上的茶杯", "雪耳兔摆件"].map((productText, index) => {
    const fields = Object.fromEntries(promptFieldPolicy("workloom.video-shot-card/v2", false).fields.map(f => [f.key, f.label + "完整内容"]));
    Object.assign(fields, { composition: productText, character: "无人物出镜", portraits: "NONE", negative: "不出现文字",
      constraint: "16:9画幅，480p，24fps", timeline: "0秒到5秒", dialogue: "无台词" });
    const compile: PromptCompileOptions = {
      model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "test",
        modes: ["t2v", "r2v"], maxPromptChars: 25000, maxReferenceImages: 50, durationSec: { min: 2, max: 45 },
        resolutions: ["480p"], aspectRatios: ["16:9"] },
      delivery: { aspectRatio: "16:9", fps: 24, resolution: "480p", format: "mp4", generateAudio: true },
    };
    return { source: { shotId: "shot-" + index, duration: 5, fields }, compile };
  });
  const bindingId = attachProductBindings(pin, scope, scope.attempt, draft)!;
  const results = draft.map(item => compilePromptShot(item.source, item.compile));
  expect(results.flatMap(r => r.hardErrors)).toEqual([]);
  const shots = results.map(item => ({ shotId: item.contract.shotId, prompt: item.prompt, fields: item.fieldValues }));
  const binding = { bindingId, contracts: results.map(item => item.contract) };
  const suspend = () => shop.suspend({ revisionId: revision.revisionId, view: "side", reason: "withdrawn", reviewer: "test" });
  return { env, g1, metadata, draft, binding, shots, suspend, revision };
}

describe("G6 workshop usage is host context only", () => {
  it("also preserves the implicit G4 authority appendix for a pre-upgrade G6 retry", () => {
    const f = fixture();
    const source: Parameters<typeof productAuthorInput>[0] = {
      schemaVersion: "workloom.prd-marketing-authority/v1", scope,
      g1Artifact: { content: f.g1, path: "fake", sha256: "a".repeat(64) },
      g1Proof: { gate: "G1_DOSSIER", approved: true, status: "passed", via: "llm", model: "test", degraded: false, evidence: [] },
    };
    const current = { ...source, productReview: { origin: "catalog" } };
    const old = { autoApproval: { checks: [{ id: "gate-content" }] } };
    expect(productAuthorInput(current, old)).toEqual(source);
    expect(productAuthorInput(current)).toBe(current);
    expect(productAuthorInput(source, old)).toBe(source);
    const bound = g6ProductUse(f.env, scope, f.g1, f.binding.bindingId, f.draft)!;
    const marker = { ...bound.check, category: "deterministic", status: "passed" };
    expect(productAuthorInput(current, { autoApproval: { checks: [marker] } })).toBe(current);
    expect(() => productAuthorInput(current, { autoApproval: { checks: [marker, marker] } })).toThrow();
    expect(() => productAuthorInput(current, { autoApproval: { checks: [{ ...marker, status: "failed" }] } })).toThrow();
    expect(current.productReview).toEqual({ origin: "catalog" });
  });

  it.each(["catalog", "photo"] as const)("distinguishes %s from research, only for bound shots, without disclosing private material", origin => {
    const f = fixture(origin);
    const original = canonicalRenderJson([f.shots, f.binding, f.draft]);
    const first = g6ProductUse(f.env, scope, f.g1, f.binding.bindingId, f.draft)!;
    const prior = { productBindingId: f.binding.bindingId, autoApproval: { checks: [
      { ...first.check, category: "deterministic", status: "passed" },
    ] } };
    expect(g6ProductUse(f.env, scope, f.g1, f.binding.bindingId, f.draft, prior)?.context).toEqual(first.context);
    expect(g6ProductUse(f.env, scope, f.g1, f.binding.bindingId, f.draft,
      { ...prior, autoApproval: { checks: [{ id: "old-check" }] } })).toBeUndefined();
    expect(() => g6ProductUse(f.env, scope, f.g1, f.binding.bindingId, f.draft,
      { ...prior, productBindingId: "0".repeat(64) })).toThrow();
    const selected = reviewedProductUse(f.env, scope, f.g1, f.shots, f.binding);
    expect(selected.context("shot-0")).toEqual({});
    const note = selected.context("shot-1").productReferenceUse!;
    expect(first.context.productReferenceUse).toContain(note);
    expect(note).toContain(origin === "catalog" ? "目录图" : "照片");
    expect(note).toMatch(/本次.*生成参考/);
    expect(note).toMatch(/商用.*背书/);
    for (const key of [dir, "https:", "display-item", "Pack-blue", "offline-test", "synthetic", "data:image",
      f.binding.bindingId, f.revision.revisionId, f.revision.views[0]!.sha256]) expect(note).not.toContain(key);
    expect(canonicalRenderJson([f.shots, f.binding, f.draft])).toBe(original);
    f.suspend();
    expect(selected.verify).toThrow();
  });

  it.each(["scope", "pin", "binding", "order", "field", "unbound", "missing", "origin", "revoke"])("rejects %s before review", variant => {
    const f = fixture();
    const g1 = JSON.parse(f.g1);
    if (variant === "scope") g1.facts.scope.runId = "other";
    if (variant === "pin") g1.requestedMetadata._requiredProductSelection = "a".repeat(64);
    if (variant === "binding") f.binding.bindingId = "1".repeat(64);
    if (variant === "order") f.shots.reverse();
    if (variant === "field") f.shots[1]!.fields.productReferences = { description: "untrusted" };
    if (variant === "unbound") f.shots[0]!.fields.productReferences = f.shots[1]!.fields.productReferences;
    if (variant === "missing") delete f.binding.contracts[1]!.productReference;
    if (variant === "origin") f.binding.contracts[1]!.productReference!.origin = "photo";
    if (variant === "revoke") f.suspend();
    expect(() => reviewedProductUse(f.env, scope, JSON.stringify(g1), f.shots, f.binding)).toThrow();
  });
});

async function setup() {
  const f = fixture();
  const root = path.join(dir, "archive", scope.workspaceId, scope.projectId);
  const g1 = path.join(dir, "workspaces", scope.workspaceId, "gates", scope.projectId, "attempt-2", "G1_DOSSIER.md");
  await mkdir(root, { recursive: true });
  await mkdir(path.dirname(g1), { recursive: true });
  for (const key of ["WORKLOOM_G3_EVIDENCE_MANIFEST", "WORKLOOM_G3_EVIDENCE_SHA256", "WORKLOOM_G3_RESEARCH_ROOT"]) vi.stubEnv(key, undefined);
  const calls: string[] = [];
  const outcomes: Array<"reject" | "unknown" | "suspend" | "pass"> = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    calls.push(String(init.body));
    const next = outcomes.shift();
    if (next === "unknown") throw new Error("simulated timeout");
    if (next === "suspend") f.suspend();
    const approved = next !== "reject";
    return new Response(JSON.stringify({ id: "simulation-" + calls.length, model: f.env.LLM_MODEL, choices: [{
      finish_reason: "stop", message: { content: JSON.stringify({ approved, score: approved ? 92 : 25, issues: [],
        suggestions: [], reason: approved ? "测试通过" : "测试退修" }) },
    }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70, completion_tokens_details: { reasoning_tokens: 10 } } }));
  }));
  const quote = "雪耳兔摆件的材料是陶瓷。";
  const prepared = await prepareMarketingFacts({ root, scope, metadata: f.metadata, intent: "介绍雪耳兔摆件", env: f.env,
    dependencies: { search: async () => [{ title: "摆件", url: "https://source.example.org/sample", snippet: "测试" }],
      fetchSource: async url => fetchMarketingSource(url, { resolver: async () => [{ address: "93.184.216.34", family: 4 }],
        transport: async () => ({ status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from(quote.repeat(5)) }) }) },
    llm: { reason: async prompt => {
      const match = /当前阶段：(A[123])\n(.*)$/s.exec(prompt)!;
      if (match[1] !== "A1") return { success: true, data: { payload: match[1] === "A2" ? { reviews: [] } : { competitors: [] },
        citations: [], noEvidenceReason: "没有可用正文" } };
      const sourceId = JSON.parse(match[2]!).sources[0].sourceId;
      return { success: true, data: { payload: { identity: { name: "雪耳兔摆件", specs: { 材料: "陶瓷" } }, images: [] },
        citations: ["/identity/name", "/identity/specs/材料"].map(pointer => ({ pointer, sourceId, quote })) } };
    } } });
  calls.length = 0;
  await writeFile(g1, prepared.g1Content, { flag: "wx" });
  const finish = (regional: boolean, legacy = false) => finalizeMarketingFacts(prepared, f.shots, f.env, undefined, undefined,
    regional ? "" : undefined, legacy ? undefined : f.binding);
  return { ...f, root, g1, prepared, calls, outcomes, finish };
}

describe("final fact review with exact workshop selection", () => {
  it.each([false, true])("only the bound shot gets usage context, regional = %s", async regional => {
    const f = await setup();
    const saved = await f.finish(regional);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]).not.toContain("productReferenceUse");
    expect(f.calls[1]).toContain("productReferenceUse");
    expect(f.calls[1]).not.toContain(f.revision.revisionId);
    expect(await readFile(f.g1, "utf8")).toBe(f.prepared.g1Content);
    const bundle = await verifyMarketingFacts({ ...saved, root: f.root, scope, shots: f.shots });
    for (const review of bundle.outputReviews) {
      expect(await readFile(path.join(f.root, review.ref), "utf8")).not.toContain("productReferenceUse");
    }
    if (regional) expect(await f.finish(true)).toEqual(saved);
    else await expect(f.finish(false)).rejects.toThrow();
    expect(f.calls).toHaveLength(2);
  });
  it("reads a completed legacy review unchanged without new calls", async () => {
    const f = await setup();
    const old = await f.finish(true, true);
    expect(f.calls.every(body => !body.includes("productReferenceUse"))).toBe(true);
    expect(await f.finish(true)).toEqual(old);
    expect(f.calls).toHaveLength(2);
  });
  it.each(["unknown", "reject", "suspend"] as const)("retains the receipt and blocks redispatch on %s", async answer => {
    const f = await setup();
    f.outcomes.push("pass", answer);
    await expect(f.finish(true)).rejects.toThrow();
    await expect(f.finish(true)).rejects.toThrow();
    expect(f.calls).toHaveLength(2);
  });
});
