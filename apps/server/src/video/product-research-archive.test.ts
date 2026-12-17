/** Real host/Jenny assembly and image decode; only LLM transport and public-source fetch are controlled test doubles. */
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prepareMarketingFacts, type PreparedMarketingFacts } from "./marketing-authority.js";
import { sourceDocument, type SourceSnapshot } from "./marketing-source-fetcher.js";
import { canonicalRenderJson, renderSha256 as sha } from "./gen/compiled-request.js";
import { importProductResearchArchive, type ProductResearchImageSelection } from "./product-research-archive.js";

const temporary: string[] = [];
const imageFixtures: Buffer[] = [];
beforeAll(() => {
  // Synthetic test patterns only. Distinct spatial layouts exercise the real decoder.
  // The last raster repeats the first layout with different noise and a new SHA.
  for (let index = 0; index <= 10; index++) {
    const source = `testsrc2=size=640x640,rotate=${(index % 10) * 0.59},noise=alls=50:allf=t:all_seed=${index + 1}`;
    const result = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", source, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"], { maxBuffer: 8_000_000 });
    if (result.error || result.status !== 0) throw new Error("Real ffmpeg image fixture failed");
    imageFixtures.push(result.stdout);
  }
});
afterEach(() => { vi.unstubAllGlobals(); for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const pageUrl = "https://research.example.com/rc";
const pages = [pageUrl, "https://studio.example.com/rc", "https://exhibit.example.com/rc"];
const neighbour = "https://media.example.com/neighbour-rc-2.png";
const angles = ["front", "side", "rear", "three-quarter", "detail", "top", "action"] as const;
const scenes = ["展台展示", "摄影棚白底", "赛道试车", "维修区检查"];
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
function cli(args: string[]) {
  return spawnSync(process.execPath, [path.join(repoRoot, "node_modules/tsx/dist/cli.mjs"), path.join(repoRoot, "scripts/tools/product-archive.mts"), ...args],
    { cwd: repoRoot, encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, PII_SALT: "test-only-research-cli-salt" } });
}
function savePrepared(file: string, prepared: PreparedMarketingFacts): void {
  const g1 = JSON.parse(prepared.g1Content);
  const { g1ContentSha256: _g1ContentSha256, ...factsForReview } = prepared.bundle;
  g1.facts = factsForReview;
  prepared.g1Content = canonicalRenderJson(g1); prepared.bundle.g1ContentSha256 = sha(prepared.g1Content);
  writeFileSync(file, JSON.stringify(prepared));
}
async function fixture(options: { specs?: Record<string, string | number | boolean>; hydration?: "nuxt" | "json" | "fake"; omitReviewedImages?: boolean;
  count?: number; service?: boolean; searchFault?: "failed" | "unrelated" | "diverse" } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "product-research-archive-"))); temporary.push(root);
  const researchRoot = path.join(root, "research"); mkdirSync(researchRoot);
  const specs = options.specs ?? { 座高: "825 毫米", 轴距: "1420 毫米", 创始人: "测试甲" };
  const imageUrls = Array.from({ length: options.count ?? 2 }, (_, i) => `https://media.example.com/rc-${i}.png`);
  const category = options.service ? "培训服务" : "摩托车";
  const subjectEvidence = `测试品牌 RC-1 是${category}`;
  const body = `${subjectEvidence}；${Object.entries(specs).map(([key, value]) => `${key} ${value}`).join("；")}；全国统一指导价 128000 CNY；赛道专用，不具备道路行驶资质。`;
  const html = `<html><body><p>${body}</p>${options.hydration === "nuxt" ? `<script>window.__NUXT__=(function(a){return {image:a}})("${imageUrls[0]!.replace(/\//g, "\\u002F")}");</script><img src="${imageUrls[1]}">`
    : options.hydration === "json" ? `<script type="application/json">${JSON.stringify({ images: imageUrls })}</script>`
      : options.hydration === "fake" ? `<script>const image="${imageUrls[0]}";</script><!-- <img src="${imageUrls[1]}"> -->`
        : [...imageUrls, neighbour].map(url => `<img src="${url}">`).join("")}</body></html>`;
  const document = sourceDocument(html, "text/html", pageUrl), textSha256 = sha(document.text);
  if (options.hydration === "nuxt" || options.hydration === "json") document.assetUrls = [...new Set([...document.assetUrls, ...imageUrls])];
  const source: SourceSnapshot = { sourceId: `SRC-${sha(`${pageUrl}\n${textSha256}`).slice(0, 24)}`, requestedUrl: pageUrl, finalUrl: pageUrl,
    redirectChain: [], fetchedAt: new Date().toISOString(), contentType: "text/html", rawSha256: sha(html), textSha256,
    bytes: Buffer.byteLength(html), ...document };
  const queries: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    id: "product-research-judge",
    model: "deepseek-flash",
    choices: [{
      finish_reason: "stop",
      message: { content: JSON.stringify({
        approved: true,
        score: 96,
        issues: [],
        suggestions: [],
        reason: "All current fixture claims match complete source.",
      }) },
    }],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 30,
      total_tokens: 130,
      completion_tokens_details: { reasoning_tokens: 10 },
    },
  }))));
  const prepared = await prepareMarketingFacts({
    scope: { tenantId: "tenant-test", workspaceId: "workspace-test", projectId: "product-test", runId: "run-test", attempt: 1 },
    root: researchRoot, intent: "测试商品研究", metadata: { dataMining: { name: "测试品牌 RC-1", brand: "测试品牌", model: "RC-1", category } },
    env: { LLM_BASE_URL: "https://api.deepseek.com", LLM_API_KEY: "test-only", LLM_MODEL: "deepseek-flash" },
    llm: { reason: async prompt => {
      const stage = /当前阶段：(A[123])/.exec(prompt)?.[1];
      if (stage !== "A1") return { success: true, data: { payload: stage === "A2" ? { reviews: [] } : { competitors: [] }, citations: [], noEvidenceReason: "本页没有评价或竞品" } };
      return { success: true, data: { payload: { identity: { name: "测试品牌 RC-1", brand: "测试品牌", model: "RC-1", category, specs,
        prices: [{ amount: 128000, currency: "CNY", note: "全国统一指导价", source_url: pageUrl }],
        official_selling_points: [{ point: "赛道专用，不具备道路行驶资质", source_url: pageUrl }],
      }, images: options.omitReviewedImages || options.hydration === "fake" ? [] : imageUrls.map(url => ({ url, page_url: pageUrl, source: "research.example.com", angle: "unknown" })) },
        citations: ["name", "brand", "model", "category", "prices/0/amount", "prices/0/currency", "prices/0/note", "official_selling_points/0/point", ...Object.keys(specs).map(key => `specs/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`)]
          .map(key => ({ pointer: `/identity/${key}`, sourceId: source.sourceId, quote: source.text })) } };
    } }, dependencies: { search: async query => {
      queries.push(query);
      if (options.searchFault === "failed" && queries.length === 2) throw new Error("fixture photo search failed");
      let urls = pages;
      if (options.searchFault === "unrelated" && queries.length <= 3) urls = pages.slice(0, 2);
      if (options.searchFault === "diverse" && queries.length <= 3) {
        urls = Array.from({ length: 5 }, (_, index) => pages[queries.length - 1]! + (index ? "?alias=" + index : ""));
      }
      return urls.map(url => ({ title: "测试品牌 RC-1", url, snippet: "Not used as facts" }));
    }, fetchSource: async url => {
      if (url === pageUrl) return { snapshot: source, rawBytes: Buffer.from(html) };
      const raw = url === pages[1] ? `<p>测试品牌 RC-2，非 RC-1</p><img src="${neighbour}">` : "<p>RC-1 只有文字说明，无产品照片</p>";
      const doc = sourceDocument(raw, "text/html", url), digest = sha(doc.text);
      return { snapshot: { ...source, ...doc, sourceId: `SRC-${sha(`${url}\n${digest}`).slice(0, 24)}`, requestedUrl: url,
        finalUrl: url, rawSha256: sha(raw), textSha256: digest, bytes: Buffer.byteLength(raw) }, rawBytes: Buffer.from(raw) };
    } },
  });
  const imageRoot = path.join(root, "images"); mkdirSync(imageRoot);
  const images = imageUrls.map((imageUrl, index) => {
    const file = path.join(imageRoot, `${index}.png`), bytes = imageFixtures[index]!;
    writeFileSync(file, bytes);
    return {
      id: `photo-${index}`, file, pageUrl, imageUrl, sha256: sha(bytes), bytes: bytes.length,
      angle: angles[index % angles.length]!, role: index ? "detail" as const : "hero" as const,
      scene: scenes[index % scenes.length]!, subjectEvidence,
    };
  });
  const selection: ProductResearchImageSelection = { schemaVersion: "workloom.product-research-image-selection/v1", allowedImageRoots: [imageRoot], images,
    ...(images.length >= 10 ? {} : { photoSearch: {
      queries: queries.slice(0, 3),
      sources: pages.slice(), rejected: [{ url: neighbour, reason: "图片注明 RC-2，与所选 RC-1 型号不同" }],
      shortfallReason: "三个来源中只有首个页面提供 RC-1 图片，另外两站只有其他型号或文字说明。",
    } }),
  };
  const metadata: Record<string, unknown> = { id: "test-rc", displayName: "测试品牌 RC-1", type: options.service ? "service" : "product",
    category: options.service ? category : "vehicle", brand: "测试品牌", model: "RC-1" };
  const files = { researchFile: path.join(researchRoot, "prepared-research.json"), selectionFile: path.join(root, "selection.json"), metadataFile: path.join(root, "metadata.json"), root: path.join(root, "library") };
  const save = () => { savePrepared(files.researchFile, prepared); writeFileSync(files.selectionFile, JSON.stringify(selection)); writeFileSync(files.metadataFile, JSON.stringify(metadata)); };
  save();
  return { files, prepared, selection, metadata, save, run: () => importProductResearchArchive(files), root };
}

describe("reviewed research to truthful product archives", () => {
  it("imports source-bound vehicle dimensions and real decoded pictures without copying source articles or modifying originals", async () => {
    const f = await fixture(), result = f.run();
    expect(result.archive.source).toMatchObject({ kind: "system-generated", priority: 1, reviewStatus: "pending-owner-review" });
    expect(result.archive.specs?.dimensions).toMatchObject({ seatHeightMm: 825, wheelbaseMm: 1420 });
    expect(result.archive.photos.map(photo => [photo.angle, photo.width, photo.height])).toEqual([["front", 640, 640], ["side", 640, 640]]);
    expect(result.archive.photoSearch).toEqual(f.selection.photoSearch);
    expect(result.summary.photoCoverage).toMatchObject({ status: "documented-shortfall", count: 2 });
    expect(result.archive.photos[0]).toMatchObject({ sourceUrl: pageUrl, imageUrl: f.selection.images[0]!.imageUrl,
      scene: scenes[0], subjectEvidence: "测试品牌 RC-1 是摩托车", visualHash: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(result.archive.photos[0]!.visualHash).not.toBe(result.archive.photos[1]!.visualHash);
    expect(result.summary.images).toEqual(expect.arrayContaining([expect.objectContaining({ visualHash: result.archive.photos[0]!.visualHash })]));
    expect(result.archive.specs?.parameters?.find(item => item.name === "创始人")?.source).toContain("#CL-");
    expect(result.archive.specs?.parameters?.find(item => item.name === "价格[1].amount")?.value).toBe("128000");
    expect(result.archive.specs?.parameters?.find(item => item.name === "价格[1].currency")?.value).toBe("CNY");
    expect(result.archive.specs?.notes).toContain("已审核来源条目：赛道专用，不具备道路行驶资质");
    expect(result.summary).toMatchObject({ sourceTextCopied: false, g1HumanApproved: false, productionAuthorityGranted: false,
      commercialLicenseVerified: false, visualIdentityVerified: false });
    expect(sha(readFileSync(f.selection.images[0]!.file))).toBe(f.selection.images[0]!.sha256);
    expect(readFileSync(path.join(result.directory, "research-import.json"), "utf8")).not.toContain('"quote":');
    expect(() => f.run()).toThrow("already exists");
  });
  it.each([false, true])("accepts ten decoded distinct A1 photos without a shortfall, service=%s", async service => {
    const f = await fixture({ count: 10, service });
    const result = f.run();
    expect(result.archive.type).toBe(service ? "service" : "product");
    expect(result.archive.photoSearch).toBeUndefined();
    expect(result.summary.photoCoverage).toMatchObject({ status: "sufficient", count: 10, angles: [...angles], scenes });
    expect(new Set(result.archive.photos.map(photo => photo.visualHash)).size).toBe(10);
  });
  it("allows the documented search exception for a service only with a real hero", async () => {
    const f = await fixture({ service: true });
    f.selection.images[0]!.role = "detail"; f.save();
    expect(() => f.run()).toThrow("hero");
    f.selection.images[0]!.role = "hero"; f.save();
    expect(f.run().summary.photoCoverage).toMatchObject({ status: "documented-shortfall", count: 2 });
  });
  it.each([false, true])("rejects a zero-photo selection even with a documented shortfall, service=%s", async service => {
    const f = await fixture({ service, count: 0 });
    expect(() => f.run()).toThrow("hero");
    expect(existsSync(f.files.root)).toBe(false);
  });
  it("uses real query-to-source associations across sites even when one engine listed five same-host pages first", async () => {
    const f = await fixture({ searchFault: "diverse" });
    const a1 = f.prepared.bundle.stages[0]!;
    const photos = a1.discovery.queries.slice(0, 3) as Array<{ resultSourceIds: string[] }>;
    expect(photos.map(query => query.resultSourceIds)).toEqual(a1.sourceIds.map(id => [id]));
    expect(f.run().archive.photoSearch?.sources).toEqual(pages);
  });
  it.each(["failed", "unrelated"] as const)("rejects %s photo-search evidence while allowing complete textual research", async searchFault => {
    const f = await fixture({ searchFault });
    expect(f.prepared.bundle.stages[0]!.facts.status).toBe("source_bound");
    expect(() => f.run()).toThrow("photoSearch");
    expect(existsSync(f.files.root)).toBe(false);
  });
  it("does not mistake a legacy A1 text contract for a completed photo search", async () => {
    const f = await fixture();
    const extraction = f.prepared.bundle.stages[0]!.extractions![0]!;
    const file = path.join(f.prepared.root, extraction.ref), artifact = JSON.parse(readFileSync(file, "utf8"));
    artifact.schemaVersion = "workloom.marketing-extraction/v4";
    artifact.prompt = artifact.prompt.split("\n").filter((line: string) =>
      !/^(A1实图候选|每张图的page_url|无法从页面判明角度)/u.test(line)).join("\n");
    const bytes = canonicalRenderJson(artifact);
    writeFileSync(file, bytes); extraction.sha256 = sha(bytes); f.save();
    expect(() => f.run()).toThrow("旧版提取");
    expect(existsSync(f.files.root)).toBe(false);
  });
  it.each([false, true])("blocks nine pictures without documented rejection evidence before creating a directory, service=%s", async service => {
    const f = await fixture({ count: 9, service });
    delete f.selection.photoSearch; f.save();
    expect(() => f.run()).toThrow("photoSearch");
    expect(existsSync(f.files.root)).toBe(false);
  });
  it.each(["scene", "subject", "wrong-product", "invented-quote", "forged-hash", "visually-identical", "duplicate-url",
    "unsearched", "invented-source", "same-host", "no-rejections", "selected-rejected", "unseen-rejection",
    "missing-reason", "missing-shortfall", "changed-extraction", "removed-extraction", "altered-query-record",
    "altered-extraction-rehashed", "omitted-eligible", "vehicle-as-service"] as const)(
    "blocks %s even when the selection declares a shortfall", async kind => {
      const f = await fixture(), first = f.selection.images[0]!, second = f.selection.images[1]!, search = f.selection.photoSearch!;
      if (kind === "scene") first.scene = "未知";
      if (kind === "subject") first.subjectEvidence = " ";
      if (kind === "wrong-product") first.subjectEvidence = "测试品牌 RC-2";
      if (kind === "invented-quote") first.subjectEvidence = "测试品牌 RC-1 的新款展示";
      if (kind === "forged-hash") Object.assign(first, { visualHash: "0000000000000000" });
      if (kind === "visually-identical") {
        const duplicate = imageFixtures[10]!;
        writeFileSync(second.file, duplicate);
        second.sha256 = sha(duplicate); second.bytes = duplicate.length;
        expect(second.sha256).not.toBe(first.sha256);
      }
      if (kind === "duplicate-url") second.imageUrl = first.imageUrl;
      if (kind === "unsearched") search.queries[0] = "RC-1 这条查询从未执行";
      if (kind === "invented-source") search.sources[0] = "https://unfetched.example.com/rc";
      if (kind === "same-host") search.sources[1] = pageUrl;
      if (kind === "no-rejections") search.rejected = [];
      if (kind === "selected-rejected") search.rejected[0]!.url = second.imageUrl;
      if (kind === "unseen-rejection") search.rejected[0]!.url = "https://media.example.com/missing.png";
      if (kind === "missing-reason") search.rejected[0]!.reason = "无";
      if (kind === "missing-shortfall") search.shortfallReason = "未找到";
      if (kind === "changed-extraction") {
        const extraction = f.prepared.bundle.stages[0]!.extractions!.at(-1)!;
        writeFileSync(path.join(f.prepared.root, extraction.ref), "changed");
      }
      if (kind === "removed-extraction") delete f.prepared.bundle.stages[0]!.extractions;
      if (kind === "altered-query-record") {
        (f.prepared.bundle.stages[0]!.discovery.queries[0] as { q: string }).q = search.queries[0] = "RC-1 伪造的新查询";
      }
      if (kind === "altered-extraction-rehashed") {
        const extraction = f.prepared.bundle.stages[0]!.extractions!.at(-1)!;
        const file = path.join(f.prepared.root, extraction.ref);
        const artifact = JSON.parse(readFileSync(file, "utf8"));
        artifact.response.data.payload.images.pop();
        const bytes = canonicalRenderJson(artifact);
        writeFileSync(file, bytes);
        extraction.sha256 = sha(bytes);
      }
      if (kind === "omitted-eligible") { f.selection.images.pop(); f.selection.images[0]!.role = "hero"; }
      if (kind === "vehicle-as-service") { f.metadata.type = "service"; delete f.metadata.category; }
      f.save();
      expect(() => f.run()).toThrow();
      expect(existsSync(f.files.root)).toBe(false);
    });
  it.each(["nuxt", "json"] as const)("maps actual %s hydration image literals without evaluating scripts", async hydration => {
    expect((await fixture({ hydration })).run().archive.photos).toHaveLength(2);
  });
  it("supports sourced company/founder parameters and relations without requiring photos", async () => {
    const f = await fixture(); Object.assign(f.metadata, { id: "test-company", type: "company", relations: { products: ["test-rc"] } });
    delete f.metadata.category; delete f.metadata.model; f.selection.images = []; delete f.selection.photoSearch; f.save();
    const result = f.run(); expect(result.archive.photos).toEqual([]); expect(result.archive.relations?.products).toEqual(["test-rc"]);
    expect(result.archive.specs?.parameters?.some(item => item.name === "创始人" && item.value === "测试甲")).toBe(true);
  });
  it.each(["raw", "text", "review", "dossier"] as const)("rejects current %s bytes changing after research", async kind => {
    const f = await fixture(), b = f.prepared.bundle;
    const ref = kind === "raw" ? b.sources[0]!.rawRef : kind === "text" ? b.sources[0]!.textRef : kind === "review" ? b.stages[0]!.review!.ref : `${f.prepared.prefix}-dossier/${b.dossier.product_id}/dossier.json`;
    writeFileSync(path.join(f.prepared.root, ref), "changed"); expect(() => f.run()).toThrow();
    expect(existsSync(f.files.root)).toBe(false);
  });
  it.each(["fallback", "no-evidence", "no-model", "scope", "missing-claim", "claim-offset", "expired", "ref-escape", "wrong-model"] as const)("rejects %s rather than accepting a passed flag", async kind => {
    const f = await fixture(), b = f.prepared.bundle, review = b.stages[0]!.review!;
    if (kind === "fallback") review.verdict.via = "fallback";
    if (kind === "no-evidence") review.verdict.evidence = [];
    if (kind === "no-model") review.verdict.model = "";
    if (kind === "scope") b.scope.workspaceId = "different";
    if (kind === "missing-claim") b.stages[0]!.facts.claims.pop();
    if (kind === "claim-offset") b.stages[0]!.facts.claims[0]!.quoteStart++;
    if (kind === "expired") b.collectedAt = new Date(Date.now() - 25 * 3600_000).toISOString();
    if (kind === "ref-escape") b.sources[0]!.rawRef = "../source.raw";
    if (kind === "wrong-model") f.metadata.model = "RC-2";
    f.save(); expect(() => f.run()).toThrow();
  });
  it("rejects a rehashed review that did not cover the complete current evidence", async () => {
    const f = await fixture(), review = f.prepared.bundle.stages[0]!.review!;
    const bytes = canonicalRenderJson({ facts: f.prepared.bundle.stages[0]!.facts, sources: [] });
    writeFileSync(path.join(f.prepared.root, review.ref), bytes); review.sha256 = sha(bytes); review.verdict.evidence![0]!.sha256 = sha(bytes);
    f.save(); expect(() => f.run()).toThrow("complete facts");
  });
  it.each(["hash", "bytes", "escape", "symlink", "page", "image-url", "illegal-angle", "same-angle", "duplicate-bytes", "corrupt-decode"] as const)("rejects selected image %s", async kind => {
    const f = await fixture(), item = f.selection.images[0]!;
    if (kind === "hash") item.sha256 = "0".repeat(64);
    if (kind === "bytes") item.bytes++;
    if (kind === "escape") item.file = path.join(f.root, "outside.png");
    if (kind === "symlink") { const target = path.join(path.dirname(item.file), "alias.png"); symlinkSync(item.file, target); item.file = target; }
    if (kind === "page") item.pageUrl = "https://other.example.com/page";
    if (kind === "image-url") item.imageUrl = "https://media.example.com/not-present.png";
    if (kind === "illegal-angle") (item as { angle: string }).angle = "unknown";
    if (kind === "same-angle") f.selection.images[1]!.angle = item.angle;
    if (kind === "duplicate-bytes") Object.assign(f.selection.images[1]!, { file: item.file, sha256: item.sha256, bytes: item.bytes });
    if (kind === "corrupt-decode") { const bytes = Buffer.alloc(60_000); writeFileSync(item.file, bytes); item.sha256 = sha(bytes); item.bytes = bytes.length; }
    f.save(); expect(() => f.run()).toThrow();
  });
  it("rejects arbitrary script/comment image text as source mapping", async () => {
    const f = await fixture({ hydration: "fake" }); expect(() => f.run()).toThrow("reviewed A1 image set");
  });
  const invalidDimensions: Array<Record<string, string>> = [{ 座高: "0 毫米", 轴距: "1420 毫米" }, { 座高: "825", 轴距: "1420 毫米" }, { 座高: "未知", 轴距: "1420 毫米" }, { 座高: "825 毫米", 轴距: "1420 毫米", wheelbase: "1.5 m" }];
  it.each(invalidDimensions)("rejects invalid or conflicting sourced dimensions %j", async specs => {
    const f = await fixture({ specs }); expect(() => f.run()).toThrow();
  });
  it("converts explicit centimetres/metres deterministically and keeps unresolved non-dimension facts as gaps", async () => {
    const f = await fixture({ specs: { 座高: "82.5 厘米", 轴距: "1.42 米", 重量: "未知" } });
    const result = f.run(); expect(result.archive.specs?.dimensions).toMatchObject({ seatHeightMm: 825, wheelbaseMm: 1420 });
    expect(result.summary.gaps).toContain("fact-unresolved:/identity/specs/重量"); expect(result.archive.specs?.parameters?.some(item => item.name === "重量")).toBe(false);
  });
  it("maps numeric dimensions only when the reviewed field itself carries a unit", async () => {
    const result = (await fixture({ specs: { seatHeightMm: 825, wheelbaseMm: 1420 } })).run();
    expect(result.archive.specs?.dimensions).toMatchObject({ seatHeightMm: 825, wheelbaseMm: 1420 });
  });
  it("does not allow a researched vehicle to bypass vehicle checks by omitting category", async () => {
    const f = await fixture(); delete f.metadata.category; f.selection.images[1]!.angle = "front"; f.save();
    expect(() => f.run()).toThrow("two legal");
  });
  it("rejects an explicit category that conflicts with the researched vehicle", async () => {
    const f = await fixture(); f.metadata.category = "book"; f.save(); expect(() => f.run()).toThrow("category conflicts");
  });
  it("rejects same-page neighbouring product pictures absent from reviewed A1", async () => {
    const f = await fixture(); f.selection.images[0]!.imageUrl = "https://media.example.com/neighbour-rc-2.png"; f.save();
    expect(() => f.run()).toThrow("reviewed A1 image set");
  });
  it("cannot turn an image-free Jenny dossier into a verified product selection", async () => {
    const f = await fixture({ omitReviewedImages: true }); expect(() => f.run()).toThrow("reviewed A1 image set");
  });
  it("runs the official CLI import and native archive verifier against the same current bytes", async () => {
    const f = await fixture();
    const imported = cli(["from-research", "--research", f.files.researchFile, "--selection", f.files.selectionFile,
      "--metadata", f.files.metadataFile, "--root", f.files.root]);
    expect(imported.error).toBeUndefined(); expect(imported.status, imported.stderr).toBe(0);
    expect(JSON.parse(imported.stdout)).toMatchObject({ sourceKind: "system-generated", photos: 2, reviewStatus: "pending-owner-review" });
    const verified = cli(["verify", "--root", f.files.root, "--id", "test-rc"]);
    expect(verified.status, verified.stderr).toBe(0); expect(verified.stdout).toContain("test-rc");
  });
  it("rejects incomplete CLI arguments before creating an archive", () => {
    const result = cli(["from-research"]); expect(result.status).not.toBe(0); expect(result.stderr).toContain("--research");
  });
});
