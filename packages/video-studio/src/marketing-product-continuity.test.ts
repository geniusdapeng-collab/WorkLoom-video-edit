import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { digest, prdFixture } from "./prd-authority.test-support.js";
import { preparePrdAuthority, prdAuthorityPrompt } from "./prd-authority.js";
import { captureRequirementTheme, requirementAuthorityPrompt, scopedRequirementEngine } from "./requirement-authority.js";
import { requirementHash, type RequirementRecord } from "./requirement-contract.js";

const clean: Array<() => void> = [];
afterEach(() => { for (const cleanup of clean.splice(0)) cleanup(); });

function sample(cast = 1) {
  const fixture = prdFixture("G1-TEST", [8, 14, 8], cast);
  clean.push(fixture.cleanup);
  const { file, marketing, metadata, workDir, contract } = fixture;
  const raw = JSON.parse(fixture.content);
  // As in studio-worker, the pin belongs to the verified G1 request.
  // The fresh Studio input has no pin. A caller-supplied digest is untrusted.
  raw.requestedMetadata = { _requiredProductSelection: "b".repeat(64) };
  const name = "初夏手表 S3 Max";
  const specs = { "表带/装配~1": "表带可拆卸", "使用限制": "仅限室内操作", "电量": "20 mAh" };
  const quote = name + " " + Object.values(specs).join(" ");
  const finalUrl = "https://example.invalid/device", textSha256 = digest(quote);
  const sourceId = "SRC-" + digest(finalUrl + "\n" + textSha256).slice(0, 24);
  const fields = { name, specs, prices: [], official_selling_points: [] };
  function bound(pointer: string, value: string) {
    const data = { stage: "A1", pointer, value, sourceId, quote };
    return { ...data, claimId: "CL-" + requirementHash(data).slice(0, 24), textSha256, quoteStart: 0, quoteEnd: quote.length, status: "source-bound" };
  }
  const claims = [bound("/identity/name", name), ...Object.entries(specs).map(([label, value]) =>
    bound("/identity/specs/" + label.replaceAll("~", "~0").replaceAll("/", "~1"), value))];
  const a1 = { stage: "A1", status: "source_bound", payload: { identity: fields }, claims };
  raw.facts.stages = [{ stage: "A1", sourceIds: [sourceId], facts: a1, taskFocusSha256: "c".repeat(64) }];
  raw.facts.sources = [{ finalUrl, sourceId, textSha256 }];
  (metadata.brief as RequirementRecord).product = name;
  if (cast) (metadata.characters as RequirementRecord[])[0]!.appearance = "日常戴深紫色复古手表";
  const load = () => {
    const content = JSON.stringify(raw), sha256 = digest(content);
    writeFileSync(file, content);
    marketing.g1Artifact = { path: file, content, sha256 };
    marketing.g1Proof.evidence = [{ path: file, sha256, scope: "complete-text" }];
    return preparePrdAuthority({ marketing, metadata, workDir, projectId: fixture.scope.projectId });
  };
  return { raw, a1, metadata, name, contract, load };
}

const heading = "## 本次商品入镜与事实核对";
describe("pinned marketing product across creative, discovery and production", () => {
  const view = { selectionSha256: "b".repeat(64), revisionId: "4".repeat(64), sha256: "1".repeat(64),
    origin: "catalog", bytes: 2000, purpose: "edit.reference", view: "PRIVATE_VIEW_NAME" };
  it.each(["catalog", "photo"])("uses only a minimal description of a reviewed %s in author prompts", origin => {
    const f = sample(), authority = f.load();
    authority.marketing.productReview = { ...view, origin };
    const approved = captureRequirementTheme(authority, "桌上摆放同款手表。", { approved: true })!;
    const guidance = "情报图禁用写进商品场 purpose";
    expect(requirementAuthorityPrompt(authority, approved)).toContain(guidance);
    expect(requirementAuthorityPrompt(authority)).not.toContain(guidance);
    expect(requirementAuthorityPrompt(f.load(), approved)).not.toContain(guidance);
    for (const prompt of [requirementAuthorityPrompt(authority), requirementAuthorityPrompt(authority, approved),
      prdAuthorityPrompt(authority, f.contract)]) {
      expect(prompt).toContain(origin === "catalog" ? "选用目录图作本片内部外观参考" : "选用工坊标为 photo 的照片作本片内部外观参考");
      expect(prompt).toContain("明确不使用研究图片");
      expect(prompt).not.toContain("仅预留位置");
      expect(prompt).not.toContain(view.view);
      expect(prompt).not.toContain(view.revisionId);
    }
  });

  it.each([{ selectionSha256: "2".repeat(64) }, { bytes: 0 }, { purpose: "public" }, { revisionId: "bad" },
    { sha256: "" }, { origin: "generated" }])("rejects invalid view proof %j", change => {
    const f = sample(), authority = f.load();
    authority.marketing.productReview = { ...view, ...change };
    expect(() => requirementAuthorityPrompt(authority)).toThrow("REQUIREMENT_PRODUCT_UNVERIFIED");
    expect(() => prdAuthorityPrompt(authority, f.contract)).toThrow("REQUIREMENT_PRODUCT_UNVERIFIED");
  });

  it("rejects an orphan reference and ignores forged Studio metadata", () => {
    const f = sample();
    delete f.raw.requestedMetadata._requiredProductSelection;
    f.metadata.productReview = view;
    const authority = f.load();
    expect(requirementAuthorityPrompt(authority)).not.toContain("本片内部外观参考");
    authority.marketing.productReview = view;
    expect(() => requirementAuthorityPrompt(authority)).toThrow("REQUIREMENT_PRODUCT_UNVERIFIED");
  });

  it("carries only bound names and neutral specs into generation, from initial theme through revision and G4", () => {
    const f = sample(), authority = f.load();
    const approved = captureRequirementTheme(authority, "首场沿用本次表带原动作", { approved: true })!;
    const saved = structuredClone({ authority, approved, contract: f.contract });
    const repair = { ...authority, reviseMarketingTheme: true as const,
      marketingReviewSupplement: "上次退回的提案含未证实译文和未经核实的配色" };
    const prompts = [requirementAuthorityPrompt(authority), requirementAuthorityPrompt(repair),
      requirementAuthorityPrompt(authority, approved), prdAuthorityPrompt(authority, f.contract)];
    for (const prompt of prompts) {
      expect(prompt.split(authority.marketing.g1Artifact.content)).toHaveLength(2);
      expect(prompt.split(heading)).toHaveLength(2);
      const projection = prompt.split(heading)[1]!;
      expect(projection).toContain(f.name);
      expect(projection).toContain("表带/装配~1");
      expect(projection).toContain("表带可拆卸");
      expect(projection).toContain("仅限室内操作");
      expect(projection).toContain("20 mAh");
      expect(projection).toContain(f.a1.claims[1]!.claimId);
      expect(projection).toContain("人物原有的同类物件");
      expect(projection).toContain("把人物原有物件留在画外");
      expect(projection).not.toContain("深紫色");
      expect(projection).toContain("外文");
      expect(projection).toContain("商品参考图");
    }
    expect(prompts[0]).toContain("description");
    expect(prompts[1]).toContain(repair.marketingReviewSupplement);
    expect(prompts[2]).toContain("productionContract.props");
    expect(prompts[3]).toContain("keyProps");
    expect({ authority, approved, contract: f.contract }).toEqual(saved);
  });

  it.each([0, 1])("keeps claim subjects, image provenance and speakers separate for cast size %i", count => {
    const f = sample(count);
    f.raw.facts.dossier = { visual_assets: { images: [{ id: "risk-image", license_risk: "high" }] } };
    const authority = f.load();
    const previous = structuredClone(authority);
    const approved = captureRequirementTheme(authority, "出门看表，表带近景。", { approved: true })!;
    const stages = [requirementAuthorityPrompt(authority),
      requirementAuthorityPrompt({ ...authority, reviseMarketingTheme: true, marketingReviewSupplement: "原提案误把电量分配给表带" }),
      requirementAuthorityPrompt(authority, approved), prdAuthorityPrompt(authority, f.contract)];
    for (const stage of stages) {
      expect(stage.split(authority.marketing.g1Artifact.content)).toHaveLength(2);
      const rules = stage.split(heading)[1]!;
      expect(rules).toContain("规格的适用对象");
      expect(rules).toContain("不能把整机数值移给部件");
      expect(rules).toContain("独立核验的商品档案");
      expect(rules).toContain("不使用研究图片");
      expect(rules).not.toContain("risk-image");
      expect(rules.includes("同期声只安排在说话人出镜的场次")).toBe(Boolean(count));
      expect(rules).not.toContain("表带电量");
    }
    expect(stages[0]!.split(heading)[1]).toContain("未要求的参数不主动补写");
    for (const prompt of stages.slice(0, 2)) {
      expect(prompt.split(heading)[1]).toContain("情报主图、候选图禁止入镜");
      expect(prompt.split(heading)[1]).toContain("除非明确要求屏显");
    }
    expect(authority).toEqual(previous);
  });

  it("does not invent a demonstrator or add dialogue for a silent no-cast brief", () => {
    const authority = sample(0).load();
    authority.profile.speechPolicy = "none";
    const prompt = requirementAuthorityPrompt(authority);
    expect(prompt).toContain(heading);
    expect(prompt.split(heading)[1]).not.toContain("人物原有的同类物件");
    expect(prompt).toContain("当前全片无人");
  });

  it("keeps unpinned prompts unchanged even if Studio metadata claims there was a selection", () => {
    const f = sample();
    delete f.raw.requestedMetadata._requiredProductSelection;
    f.metadata._requiredProductSelection = "b".repeat(64);
    const authority = f.load();
    expect(requirementAuthorityPrompt(authority)).not.toContain(heading);
    expect(prdAuthorityPrompt(authority, f.contract)).not.toContain(heading);
  });

  it.each(["pin", "source", "claim", "payload", "stage", "citation", "duplicate", "pointer"])(
    "rejects a malformed %s before a provider can consume a partial list", mode => {
      const f = sample(), claim = f.a1.claims[1]!;
      if (mode === "pin") f.raw.requestedMetadata._requiredProductSelection = "not-a-digest";
      if (mode === "source") f.raw.facts.sources[0].textSha256 = "c".repeat(64);
      if (mode === "claim") claim.claimId = "CL-" + "3".repeat(24);
      if (mode === "payload") f.a1.payload.identity.specs["表带/装配~1"] = "擅自添加的功能";
      if (mode === "stage") f.a1.status = "no_evidence";
      if (mode === "citation") claim.quote = "另一段来源";
      if (mode === "duplicate") f.a1.claims.push({ ...claim });
      if (mode === "pointer") claim.pointer = "/identity/specs/表带/装配~1";
      const authority = f.load();
      expect(() => requirementAuthorityPrompt(authority)).toThrow(
        mode === "source" || mode === "stage" ? "REQUIREMENT_THEME_USAGE_UNVERIFIED" : "REQUIREMENT_PRODUCT_UNVERIFIED");
      expect(() => prdAuthorityPrompt(authority, f.contract)).toThrow("REQUIREMENT_PRODUCT_UNVERIFIED");
    });

  it("keeps private guidance last and exactly once on a native retry while retaining the complete original story", async () => {
    const authority = sample().load(), calls: string[] = [];
    const context = () => requirementAuthorityPrompt(authority);
    const engine = scopedRequirementEngine({ generate(prompt: string) { calls.push(prompt); return prompt; } },
      op => op(), context);
    const generate = engine.generate as (prompt: string) => Promise<string>;
    const original = "原叙事和外观冲突须交独立裁决，原文保留。";
    await generate.call(engine, await generate.call(engine, original));
    expect(calls).toEqual([original + context(), original + context()]);
    expect(calls[1]!.split(heading)).toHaveLength(2);
  });
});
