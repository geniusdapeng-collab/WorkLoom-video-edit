import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runWorkshop } from "./asset-workshop.mts";

let temp:string;
const scope = {projectId:"A",purpose:"edit.reference"};
const query = {kind:"scene",assetId:"park",fields:{spaceId:"park",stateId:"day"}};
const review = {reviewer:"test",note:"核对测试图"};
beforeEach(()=>{
  temp=mkdtempSync(join(realpathSync(tmpdir()),"edit-workshop-"));
  vi.stubEnv("EDIT_ASSET_TENANT_ID","test").stubEnv("EDIT_ASSET_WORKSPACE_ID","work")
    .stubEnv("EDIT_ASSET_INBOX",temp).stubEnv("EDIT_ASSET_WORKSHOP_ROOT",join(temp,"workshop"));
  execFileSync(process.env.WL_FFMPEG ?? "ffmpeg",["-v","error","-f","lavfi","-i","testsrc=size=360x320",
    "-threads","1","-frames:v","1",join(temp,"sample.png")]);
});
afterEach(()=>{ vi.unstubAllEnvs(); vi.unstubAllGlobals(); rmSync(temp,{recursive:true,force:true}); });
it("limits impact reports to the host project and never queries Assets or input files", async () => {
  const network=vi.fn();
  vi.stubGlobal("fetch",network);
  vi.stubEnv("EDIT_ASSET_PROJECT_ID",undefined);
  const draft=await runWorkshop("draft",{...query,name:"fixture",purpose:scope.purpose,requiredViews:["wide"],
    views:[{view:"wide",origin:"generated",file:"sample.png",evidence:"fixture"}]}) as {draftId:string};
  const {revisionId}=await runWorkshop("publish",{draftId:draft.draftId,...review}) as {revisionId:string};
  for (const projectId of ["A","B"]) {
    const request={...scope,projectId,shots:[{shotId:"s",items:[{...query,views:["wide"]}]}]};
    const {planHash}=await runWorkshop("plan",request) as {planHash:string};
    await runWorkshop("bind",{...request,planHash,round:1});
  }
  vi.stubEnv("EDIT_ASSET_INBOX",undefined).stubEnv("ASSETS_URL",undefined);
  const targets=[{source:"local",revisionId},{source:"assets",revisionId}];
  expect(await runWorkshop("impact-report",{targets})).toMatchObject({projectId:null,totals:{referenced:2},
    items:[{counts:{referenced:2}},{counts:{referenced:0},shots:[]}]});
  vi.stubEnv("EDIT_ASSET_PROJECT_ID","A");
  expect(await runWorkshop("impact-report",{targets})).toMatchObject({projectId:"A",totals:{referenced:1},
    items:[{shots:[{projectId:"A",shotId:"s"}]},{shots:[]}]});
  await expect(runWorkshop("impact-report",{targets,projectId:"B"})).rejects.toThrow("WORKSHOP_PROJECT_MISMATCH");
  await expect(runWorkshop("impact-report",{targets,root:"/other"})).rejects.toThrow("WORKSHOP_INVALID");
  vi.stubEnv("EDIT_ASSET_PROJECT_ID"," ");
  await expect(runWorkshop("impact-report",{targets})).rejects.toThrow("MISSING_EDIT_ASSET_PROJECT_ID");
  expect(network).not.toHaveBeenCalled();
});
it("works with no Assets configuration from import through reuse, review and feedback",async()=>{
  vi.stubEnv("ASSETS_URL",undefined);
  const views=[{view:"wide",origin:"generated",file:"sample.png",evidence:"local fixture"}];
  const draft=await runWorkshop("draft",{...query,name:"虚构公园",purpose:scope.purpose,requiredViews:["wide"],views}) as {draftId:string};
  const result=await runWorkshop("publish",{draftId:draft.draftId,...review}) as {revisionId:string};
  expect(await runWorkshop("search",{...scope,...query})).toMatchObject([{revisionId:result.revisionId}]);
  const plan={...scope,shots:[{shotId:"s1",items:[{...query,views:["wide"]}]}]};
  const ready=await runWorkshop("plan",plan) as {planHash:string};
  const {bindingId}=await runWorkshop("bind",{...plan,round:1,planHash:ready.planHash}) as {bindingId:string};
  const ref={bindingId,projectId:"A",shotId:"s1",ordinal:0};
  const out=join(temp,"selected.png");
  const selected=await runWorkshop("read",ref,out) as {sha256:string};
  expect(readFileSync(out)).toEqual(readFileSync(join(temp,"sample.png")));
  await expect(runWorkshop("read",ref,out)).rejects.toThrow("EEXIST");
  await runWorkshop("usage",{...ref,stage:"composited",sha256:selected.sha256,evidence:"test layer"});
  expect(await runWorkshop("feedback",{...ref,text:"剪错了",sourceCorrect:true,finalCorrect:false})).toMatchObject({cause:"edit"});
  expect(await runWorkshop("plan",{...plan,projectId:"B"})).toMatchObject({ready:true});
  expect(await runWorkshop("impacts",{revisionId:result.revisionId})).toMatchObject([{projectId:"A",shotId:"s1"}]);
});
it("restricts inputs and keeps original bytes when deriving a new file",async()=>{
  symlinkSync(join(temp,"sample.png"),join(temp,"link.png"));
  for(const file of ["link.png","../other.png","/etc/hosts"]) await expect(runWorkshop("inspect",{file})).rejects.toThrow("INVALID_INPUT_PATH");
  expect(await runWorkshop("derive",{files:["sample.png"],recipe:{op:"crop",box:[10,10,240,240]}},join(temp,"crop.png")))
    .toMatchObject({receipt:{width:240,height:240}});
  expect(await runWorkshop("inspect",{file:"sample.png"})).toMatchObject({width:360,height:320});
  await expect(runWorkshop("run",{})).rejects.toThrow("INVALID_COMMAND");
});

it("imports only verified products from a complete, ordered service batch and keeps visual review separate",async()=>{
  const {generateKeyPairSync,sign} = await import("node:crypto");
  const {sha256Json} = await import("../../packages/video-studio/src/prompt-contract.js");
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  vi.stubEnv("WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY",publicKey.export({format:"der",type:"spki"}).toString("base64"));
  const item = {assetId:"glasses",kind:"product",fields:{skuId:"model",packId:"B"}};
  const draft=await runWorkshop("draft",{...item,name:"眼镜",purpose:scope.purpose,requiredViews:["front"],
    views:[{view:"front",file:"sample.png",origin:"photo",evidence:"fixture"}]}) as {draftId:string};
  const approved=await runWorkshop("publish",{draftId:draft.draftId,...review}) as {revisionId:string;views:{sha256:string}[]};
  const plan={...scope,shots:[{shotId:"s1",items:[{...item,views:["front"]}]},{shotId:"s2",items:[]}]};
  const ready=await runWorkshop("plan",plan) as {planHash:string};
  const {bindingId}=await runWorkshop("bind",{...plan,round:1,planHash:ready.planHash}) as {bindingId:string};
  const ref={bindingId,projectId:"A",shotId:"s1",ordinal:0};
  const reference={bindingId,shotId:"s1",assetId:item.assetId,name:"眼镜",revisionId:approved.revisionId,view:"front",
    ...item.fields,origin:"photo",sha256:approved.views[0]!.sha256,bytes:readFileSync(join(temp,"sample.png")).length};
  const shot={shotId:"s1",taskId:"task:1",provider:"happywan",payloadHash:"1".repeat(64),sha256:"2".repeat(64),
    requestHash:"3".repeat(64),productReference:{...reference,bindingSha256:sha256Json(reference),ordinal:5,visualReview:"unverified"}};
  const other={shotId:"s2"};
  const file="service.json";
  const run=(shots:unknown[],workspaceId="work",fake=false)=>{
    const payload={schemaVersion:"workloom.service-film-sources/v1",projectId:"A",tenantId:"test",workspaceId,shots};
    const signature=sign(null,Buffer.from(JSON.stringify(payload)),privateKey).toString("base64url");
    writeFileSync(join(temp,file),JSON.stringify({payload,signature:fake?"x".repeat(86):signature})+"\n");
    return runWorkshop("receive-film",{file,projectId:"A"});
  };
  await expect(run([shot,other],"work",true)).rejects.toThrow("SIGNATURE_INVALID");
  await expect(run([shot,other],"other")).rejects.toThrow("RECEIPT_INVALID");
  for (const shots of [[other,shot],[shot],[shot,shot],[{...shot,productReference:{...shot.productReference,packId:"A"}},other]])
    await expect(run(shots)).rejects.toThrow("RECEIPT_INVALID");
  expect(await runWorkshop("history",ref)).toEqual([]);
  const received=await run([shot,other]);
  expect(received).toMatchObject([{visualReview:"unverified",ordinal:0}]);
  expect(await run([shot,other])).toEqual(received);
  expect(await runWorkshop("history",ref)).toMatchObject([{stage:"submitted",sha256:reference.sha256},{stage:"received",sha256:shot.sha256}]);
});
