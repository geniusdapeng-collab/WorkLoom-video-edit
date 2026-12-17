/** The CLI host, private files, quotes and decoders are real. No calls leave this suite. */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sceneInventoryFixture } from "../../packages/video-studio/src/scene-archive.fixture.js";
import { sceneHash } from "../../packages/video-studio/src/scene-image.js";
import { completeImagegen, generateFor, generationLedger, recoverAliyun, type Make } from "./lib/ipe-generate.mjs";
import { listIpeDemands } from "./lib/ipe-intake.mjs";

const roots:string[]=[];
const http=vi.fn<typeof fetch>();
const expiresAt=new Date(Date.now()+3600_000).toISOString();
const expired="2020-01-01T00:00:00Z";
function fixture(real=false) {
  const request={tenantId:"t",workspaceId:"w",projectId:"p",modelId:"happywan",aspectRatio:"16:9",shotIds:["A","B"]};
  const {root,draft}=sceneInventoryFixture(tmpdir(),request,request.shotIds);
  roots.push(root);
  const path=(name:string)=>join(root,name);
  const save=(name:string,obj:unknown)=>writeFileSync(path(name),JSON.stringify(obj));
  const read=(name:string)=>JSON.parse(readFileSync(path(name),"utf8"));
  draft.views=[];
  if(real) draft.spaces[0]!.truth="verified-location";
  draft.shots[1]={need:"required",spaceId:"river",stateId:"dawn",cameraId:"reverse",shotId:"B"};
  draft.requestSha256=sceneHash(JSON.stringify(request));
  save("request.json",request);
  save("inventory.json",draft);
  const plan=listIpeDemands({root});
  const t={root,demandId:plan.demands[0]!.id};
  const ali={...t,provider:"aliyun" as const};
  const next={...ali,demandId:plan.demands[1]!.id};
  const budget={requestSha256:plan.requestSha256,maxImages:2,maxFen:20,taskTotalFen:100,otherReservedFen:80,
    expiresAt,evidenceId:"test-only"};
  save("ipe-budget.json",budget);
  const ref={requestSha256:plan.requestSha256, demandId:t.demandId, file:"source.png", permission:"derive-and-send",
    sha256:sceneHash(readFileSync(path("source.png"))), provider:"imagegen",evidenceId:"test-only",expiresAt};
  save("ipe-ref-a.json",ref);
  return {root,path,read,save,t,ali,next,budget,ref};
}
async function quote(t:Make) {
  const q=await generateFor(t);
  if(q.status!=="quote") throw Error("expected quote");
  return q;
}
function success() {
  const png=spawnSync("ffmpeg",["-v","error","-f","lavfi","-i","color=green:s=1536x864","-frames:v","1",
    "-threads","1","-f","image2pipe","-c:v","png","pipe:1"],{env:{PATH:process.env.PATH}});
  expect(png.status).toBe(0);
  return new Response(JSON.stringify({created:1700000000,data:[{b64_json:png.stdout.toString("base64")}],
    usage:{image_count:1,width:1536,height:864}}),{headers:{"content-type":"application/json","x-request-id":"synthetic-a"}});
}
beforeEach(()=>{
  http.mockReset().mockRejectedValue(new Error("private transport detail"));
  vi.stubGlobal("fetch",http);
  vi.stubEnv("IPE_ALIYUN_WORKSPACE_ID","synthetic");
  vi.stubEnv("IPE_ALIYUN_API_KEY","isolated-no-credentials");
});
afterEach(()=>{
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for(const root of roots.splice(0)) rmSync(root,{recursive:true,force:true});
});

describe("IPE generation host",()=>{
  it("issues one imagegen instruction, binds its output and serves the original on restart",async()=>{
    const f=fixture();
    const claim=await generateFor(f.t);
    if(claim.status!=="invoke-imagegen") throw Error("expected imagegen");
    expect(claim).toMatchObject({skill:"imagegen",tool:"image_gen",references:[],mode:"text-to-image"});
    expect(await generateFor(f.t)).toMatchObject({invoke:false,jobId:claim.jobId});
    expect(()=>completeImagegen(f.t,claim.jobId,"local")).toThrow(/UNAVAILABLE/);
    copyFileSync(f.path("source.png"),f.path(claim.output));
    const r=completeImagegen(f.t,claim.jobId,"test-output");
    expect(r).toMatchObject({provider:"imagegen",status:"review-required",sha256:f.ref.sha256});
    expect(await generateFor(f.t)).toEqual(r);
    expect(()=>completeImagegen({...f.t,instruction:"更换镜头"},claim.jobId,"test-output")).toThrow(/CLAIM_CHANGED/);
    expect(()=>completeImagegen(f.t,claim.jobId,"../secret")).toThrow(/RECEIPT/);
    expect(generationLedger(f.root).totalFen).toBe(0);
    expect(http).not.toHaveBeenCalled();
  });
  it("validates reference grant, bytes, uniqueness and prompt before emitting an edit",async()=>{
    const f=fixture();
    const t={...f.t,references:["ipe-ref-a.json"],instruction:"切换为黄昏"};
    const claim=await generateFor(t);
    expect(claim).toMatchObject({mode:"image-to-image",references:[{sha256:f.ref.sha256,file:f.ref.file}]});
    expect(JSON.stringify(claim)).not.toContain(f.root);
    f.save("ipe-ref-b.json",f.ref);
    await expect(generateFor({...t,references:[...t.references,"ipe-ref-b.json"]})).rejects.toThrow(/DUPLICATE/);
    await expect(generateFor({...t,references:["../private"]})).rejects.toThrow(/REFERENCE_FILE/);
    await expect(generateFor({...t,provider:"aliyun"})).rejects.toThrow(/REFERENCE_DENIED/);
    f.save("ipe-ref-a.json",{...f.ref,expiresAt:expired});
    await expect(generateFor(t)).rejects.toThrow(/REFERENCE_DENIED/);
    f.save("ipe-ref-a.json",f.ref);
    writeFileSync(f.path("source.png"),"changed");
    await expect(generateFor(t)).rejects.toThrow(/REFERENCE_CHANGED/);
    await expect(generateFor({...f.t,instruction:"https://invalid.test"})).rejects.toThrow(/PRIVATE/);
    expect(http).not.toHaveBeenCalled();
  });
  it("denies both providers for a real place and rejects a changed project",async()=>{
    const f=fixture(true);
    await expect(generateFor(f.t)).rejects.toThrow(/REAL_REQUIRES/);
    await expect(generateFor(f.ali)).rejects.toThrow(/REAL_REQUIRES/);
    f.save("request.json",{...f.read("request.json"),revision:2});
    await expect(generateFor(f.t)).rejects.toThrow(/REQUEST_CHANGED/);
    expect(http).not.toHaveBeenCalled();
  });
  it.each([{maxFen:9},{otherReservedFen:81},{expiresAt:expired},{maxImages:0},{taskTotalFen:3001},
    {requestSha256:"wrong"},{evidenceId:""}])("blocks invalid or exhausted budget %o",async patch=>{
    const f=fixture();
    f.save("ipe-budget.json",{...f.budget,...patch});
    await expect(generateFor(f.ali)).rejects.toThrow(/BUDGET_DENIED|IPE_LIMIT/);
    expect(generationLedger(f.root).totalFen).toBe(0);
    expect(http).not.toHaveBeenCalled();
  });
  it("validates a bound quote before POST, persists capture and recovers offline after interruption",async()=>{
    const f=fixture();
    f.save("ipe-ref-a.json",{...f.ref,provider:"aliyun"});
    const t={...f.ali,references:["ipe-ref-a.json"]};
    const q=await quote(t);
    expect(q.quote.referenceSha256).toEqual([f.ref.sha256]);
    expect(q.mode).toBe("image-to-image");
    const confirmed={...t,confirm:q.confirmation};
    await expect(generateFor({...confirmed,seed:1})).rejects.toThrow(/CONFIRMATION/);
    vi.stubEnv("IPE_ALIYUN_API_KEY","");
    await expect(generateFor(confirmed)).rejects.toThrow(/CREDENTIALS/);
    expect(http).not.toHaveBeenCalled();
    vi.stubEnv("IPE_ALIYUN_API_KEY","isolated-no-credentials");
    http.mockResolvedValueOnce(success());
    const saved=await generateFor(confirmed);
    expect(saved).toMatchObject({jobId:q.jobId,status:"review-required",provider:"aliyun"});
    expect(await generateFor(t)).toEqual(saved);
    expect(generationLedger(f.root)).toMatchObject({settledFen:10,reservedFen:0});
    const receipt="ipe-complete-"+q.jobId+".json";
    unlinkSync(f.path(receipt));
    expect(generationLedger(f.root).reservedFen).toBe(10);
    await expect(quote(f.next)).rejects.toThrow(/UNRESOLVED/);
    expect(()=>recoverAliyun({...t,seed:1},q.jobId)).toThrow(/RECOVERY_INVALID/);
    const wire=f.path("ipe-wire-"+q.jobId+".bin"),bytes=readFileSync(wire);
    writeFileSync(wire,"tampered");
    expect(()=>recoverAliyun(t,q.jobId)).toThrow(/CAPTURE_CHANGED/);
    writeFileSync(wire,bytes);
    expect(recoverAliyun(t,q.jobId)).toEqual(saved);
    expect(recoverAliyun(t,q.jobId)).toEqual(saved);
    expect(generationLedger(f.root).settledFen).toBe(10);
    f.save("ipe-budget.json",{...f.budget,maxImages:5});
    await expect(quote(f.next)).rejects.toThrow(/BUDGET_CHANGED/);
    expect(http).toHaveBeenCalledTimes(1);
  });
  it("retains unknown charges, rejects concurrent submissions and freezes on network failure",async()=>{
    const f=fixture();
    const q=await quote(f.ali);
    const t={...f.ali,confirm:q.confirmation};
    const both=await Promise.allSettled([generateFor(t),generateFor(t)]);
    expect(both.map(r=>r.status)).toEqual(["rejected","rejected"]);
    expect(http).toHaveBeenCalledTimes(1);
    expect(generationLedger(f.root)).toMatchObject({reservedFen:10,settledFen:0});
    await expect(generateFor(f.next)).rejects.toThrow(/UNRESOLVED/);
    expect(existsSync(f.path("ipe-complete-"+q.jobId+".json"))).toBe(false);
    expect(JSON.stringify(f.read("ipe-failure-"+q.jobId+".json"))).not.toContain("private transport detail");
  });
  it("keeps refused funds and blocks repeat or budget overflow on another demand",async()=>{
    const f=fixture();
    const q=await quote(f.ali);
    http.mockResolvedValueOnce(new Response('{"code":"AccessDenied"}',{status:403}));
    await expect(generateFor({...f.ali,confirm:q.confirmation})).rejects.toThrow(/HTTP_403_ACCESS_DENIED/);
    await expect(generateFor({...f.ali,instruction:"变体"})).rejects.toThrow(/UNRESOLVED/);
    await expect(generateFor({...f.next,model:"qwen-image-2.1-pro"})).rejects.toThrow(/IPE_LIMIT/);
    expect(await quote(f.next)).toMatchObject({remainingFen:10,reservedFen:10});
    expect(http).toHaveBeenCalledTimes(1);
  });
});
