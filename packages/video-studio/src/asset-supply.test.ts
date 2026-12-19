import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditAssetSupply } from "./asset-supply.js";

const {privateKey,publicKey} = generateKeyPairSync("ed25519");
const fingerprint = publicKey.export({format:"der",type:"spki"}).subarray(-32).toString("hex");
const sha = (b:string|Buffer) => createHash("sha256").update(b).digest("hex");
const options = {tenantId:"tenant",workspaceId:"space",endpoint:"http://127.0.0.1:8751",
  consumer:"edit",actor:"actor",publicKey:fingerprint,token:"fixture-only"};
const request = {tenantId:"tenant",workspaceId:"space",kind:"product" as const,truth:"factual" as const,
  fields:{skuId:"K35",packId:"B"},assetId:"asset",revisionId:"rev",projectId:"P",purpose:"edit.reference",view:"front"};
function serve(fault="") {
  const bytes = Buffer.from("fixture");
  const media = {sha256:sha(bytes),role:"front",ordinal:0,renditionId:"media",
    origin:fault==="missing-origin" ? undefined : fault==="illustration" ? "illustration" : "photo",
    bytes:bytes.length,mime:"image/jpeg"};
  const row = {assetId:"asset",revisionId:"rev",kind:"product",
    truth:fault==="missing-truth" ? undefined : fault==="fiction" ? "fiction" : "verified",
    name:"壶",gaps:[],candidates:fault==="multiple" ? [media,media] : [media],grantIds:["grant"]};
  const context = {contextRef:"P",purpose:"edit.reference",consumer:"edit",actor:"actor",provider:"internal",region:"internal",
    channel:"local-layered",packageId:"pkg"};
  const manifest = {...context,schema:"asset.package/v1",items:[row]};
  const raw = Buffer.from(JSON.stringify(manifest));
  const bundle = {manifest,packageId:"pkg",manifestHash:sha(raw),canonical:raw.toString("base64"),
    keyId:sha(JSON.stringify(fingerprint)),signature:sign(null,raw,privateKey).toString("hex")};
  const endpoint = vi.fn(async (url:string, init:RequestInit)=>{
    expect(init.redirect).toBe("error");
    const body = JSON.parse(String(init.body || "{}"));
    const path = new URL(url).pathname.slice(4);
    switch (path) {
      case "me": return Response.json({tenant:"tenant",workspace:"space",consumer:"edit",actor:"actor",
        role:fault==="admin"?"admin":"consumer",publicKey:fingerprint});
      case "search": return Response.json({eligible:[{...row,...media,renditionId:fault==="another"?"another":media.renditionId,
        truth:fault==="reported-fiction"?"fiction":row.truth,origin:fault==="reported-illustration"?"illustration":media.origin}],bounded:true});
      case "resolve": {
        if (fault==="restricted" && body.items[0].fields) return new Response("",{status:403});
        const ok = body.items[0].packId==="B";
        return Response.json({resolveId:"res",status:ok?"ready":"blocked",items:[row]});
      }
      case "packages": return Response.json({...bundle,signature:fault==="signature"?"0".repeat(128):bundle.signature});
      case "packages/pkg/authorize":
        if (fault==="withdrawn") return new Response("",{status:403});
        return Response.json({...context,...body,contextRef:fault==="scope"?"elsewhere":"P",decisionId:"d",
          expiresAt:new Date(Date.now()+(fault==="expired"?-120000:120000)).toISOString(),
          files:[{renditionId:"media",path:fault==="redirect"?"https://invalid.example":"/v1/decisions/d/files/media"}]});
      case "decisions/d/files/media": return new Response(fault==="changed"?"changed":bytes);
      case "usages": case "supplements": return Response.json(body);
      default: throw new Error("unexpected request "+path);
    }
  });
  vi.stubGlobal("fetch",endpoint);
  return endpoint;
}
afterEach(()=>vi.unstubAllGlobals());
describe("optional Assets application",()=>{
  it.each([
    ["unavailable", "ASSET_SUPPLY_UNAVAILABLE"],
    ["timeout", "ASSET_SUPPLY_TIMEOUT"],
    ["interrupted", "ASSET_SUPPLY_UNAVAILABLE"],
    ["forbidden", "ASSET_SUPPLY_HTTP_403"],
    ["oversize", "ASSET_SUPPLY_SIZE"],
  ])("reports %s without exposing transport details or retrying an operation", async (fault, code) => {
    const endpoint = vi.fn(async () => {
      if (fault === "forbidden") return new Response("private diagnostic", { status: 403 });
      if (fault === "oversize") return new Response("large", { headers: { "content-length": "9999999" } });
      const error = new TypeError("private endpoint and credentials");
      if (fault === "interrupted") return new Response(new ReadableStream({ start(controller) {
        controller.error(error);
      } }));
      if (fault === "timeout") error.name = "TimeoutError";
      throw error;
    });
    vi.stubGlobal("fetch", endpoint);
    const app = new EditAssetSupply(options);
    await expect(app.fetch(request, "read")).rejects.toMatchObject({ message: code });
    await expect(app.usage("decision", "adopted", sha("result"))).rejects.toMatchObject({ message: code });
    expect(endpoint).toHaveBeenCalledTimes(2);
  });
  it("leaves an interrupted receipt pending after the identity check", async () => {
    const endpoint = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...options, tenant: "tenant", workspace: "space", role: "consumer" }))
      .mockRejectedValueOnce(new TypeError("socket closed"));
    vi.stubGlobal("fetch", endpoint);
    await expect(new EditAssetSupply(options).usage("decision", "adopted", sha("result")))
      .rejects.toThrow("ASSET_SUPPLY_UNAVAILABLE");
    expect(endpoint).toHaveBeenCalledTimes(2);
    expect(endpoint.mock.calls[1]?.[0]).toMatch(/\/usages$/);
  });
  it("filters visible candidates by the exact SKU and pack, retaining boundedness", async()=>{
    serve();
    const app = new EditAssetSupply(options);
    expect(await app.search(request)).toMatchObject({bounded:true,eligible:[{revisionId:"rev"}]});
    expect((await app.search({...request, fields:{...request.fields,packId:"A"}})).eligible).toEqual([]);
  });
  it.each(["fiction","illustration","missing-truth","missing-origin","multiple"])(
    "excludes %s from factual search just as preview and verified acquisition do", async fault=>{
      const calls=serve(fault);
      const app=new EditAssetSupply(options);
      expect(await app.search(request)).toEqual({eligible:[],bounded:true});
      expect(calls.mock.calls.every(([url])=>/me$|search$|resolve$/.test(url))).toBe(true);
      await expect(app.preview(request)).rejects.toThrow("ASSET_SUPPLY_UNRESOLVED");
      await expect(app.fetch(request,"read")).rejects.toThrow("ASSET_SUPPLY_");
      expect(calls.mock.calls.some(([url])=>url.includes("/authorize") || url.includes("/files/"))).toBe(false);
    });
  it.each(["reported-fiction","reported-illustration"])("omits a search row contradicting the resolution: %s", async fault=>{
    serve(fault);
    const app=new EditAssetSupply(options);
    expect((await app.search(request)).eligible).toEqual([]);
    expect(await app.preview(request)).toEqual({sha256:sha("fixture")});
  });
  it("requires a creative match when requested without confusing source and truth", async()=>{
    serve();
    const app=new EditAssetSupply(options);
    const creative={...request,truth:"creative" as const};
    expect((await app.search(creative)).eligible).toEqual([]);
    serve("fiction");
    expect((await app.search(creative)).eligible).toHaveLength(1);
    expect((await app.search({...request,truth:undefined})).eligible).toHaveLength(1);
  });
  it("verifies each use, refreshes the decision and only reports requested fields",async()=>{
    const requests = serve();
    const app = new EditAssetSupply(options);
    const result = await app.fetch(request,"plan");
    expect(result.sha256).toBe(sha("fixture"));
    await app.fetch(request,"plan");
    const calls = requests.mock.calls.filter(([url])=>url.endsWith("/authorize"));
    expect(calls).toHaveLength(2);
    expect(calls[0]![1].body).toBe(calls[1]![1].body);
    expect(calls[0]![1].headers).not.toEqual(calls[1]![1].headers);
    expect(await app.usage("d","adopted",result.sha256)).toEqual({decisionId:"d",stage:"edit.adopted",resultHash:result.sha256});
    expect(await app.supplement({...request,role:"back",note:"补背面"})).toMatchObject({assetId:"asset",contextRef:"P"});
  });
  it.each(["signature","scope","expired","changed","redirect","withdrawn","admin"])("blocks %s",async fault=>{
    serve(fault);
    await expect(new EditAssetSupply(options).fetch(request,"bind")).rejects.toThrow("ASSET_SUPPLY_");
  });
  it("never downloads for a proposal and refuses unapproved fields, other purposes and mismatched photos",async()=>{
    const endpoint=serve();
    const app=new EditAssetSupply(options);
    expect(await app.preview(request)).toEqual({sha256:sha("fixture")});
    expect(endpoint.mock.calls.every(([url])=>/me$|resolve$/.test(url))).toBe(true);
    await expect(app.preview({...request,purpose:"internal-preview"})).rejects.toThrow("PURPOSE");
    await expect(app.usage("d","submitted","e".repeat(64))).rejects.toThrow("RESULT");
    serve("restricted");
    expect((await app.search(request)).eligible).toEqual([]);
    await expect(app.fetch(request,"read")).rejects.toThrow("403");
    serve("another");
    expect((await app.search(request)).eligible).toEqual([]);
  });
  it("rejects a non-loopback cleartext host and unrecognized constraints",async()=>{
    expect(()=>new EditAssetSupply({...options,endpoint:"http://example.com"})).toThrow("ENDPOINT");
    serve();
    await expect(new EditAssetSupply(options).fetch({...request,fields:{extra:"field"}},"bind")).rejects.toThrow("CONSTRAINT");
  });
});
