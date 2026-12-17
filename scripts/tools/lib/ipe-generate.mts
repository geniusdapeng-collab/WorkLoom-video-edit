/** Standalone IPE operator process. Only explicitly approved Beijing requests use the paid adapter. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { privateFile, sceneCheck, sceneHash, sceneDimensions, prepareSceneImage,
  SCENE_IMAGE_MAX_BYTES } from "../../../packages/video-studio/src/scene-image.js";
import { aliyunCredentialsReady, aliyunQuote, aliyunSize, generateAliyun, replayAliyunResponse, type AliyunResponseCapture, type AliyunModel } from "./ipe-aliyun.mjs";
import { checkStill } from "./ipe-intake.mjs";
import { errorCode, hashId, keepCandidate, openCandidate, publicText, put, putJson, readJson, sha, targetFor, validRoot, type Target } from "./ipe-store.mjs";

type Engine = "imagegen" | "aliyun";
type Ref = { requestSha256:string; demandId:string; provider:Engine; file:string; sha256:string;
  permission:"derive-and-send"; evidenceId:string; expiresAt:string };
export type Make = Target & { provider?:Engine; instruction?:string; references?:string[];
  model?:AliyunModel; seed?:number; confirm?:string };
type Budget = { requestSha256:string; taskTotalFen:number; otherReservedFen:number; maxFen:number;
  maxImages:number; expiresAt:string; evidenceId:string };
type Entry = { index:number; jobId:string; priceFen:number; budgetSha256:string; wireSha256:string; at:string };
type Result = { jobId:string; candidateId:string; at:string };
const receipt = (id:string) => "ipe-complete-"+id+".json";
const stamp = () => new Date().toISOString();
const validProof = (v:unknown) => typeof v === "string" && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,127}$/u.test(v);
const hasTime = (v:string) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(v) && Date.parse(v)>Date.now();

function build(t:Make) {
  const { plan, demand } = targetFor(t);
  sceneCheck(demand.truth === "fictional" && demand.prompt, "IPE_REAL_REQUIRES_PHOTO");
  const provider = t.provider ?? "imagegen";
  sceneCheck(provider === "imagegen" || provider === "aliyun","IPE_PROVIDER_INVALID");
  sceneCheck(provider === "aliyun" || (!t.model && t.seed === undefined && !t.confirm), "IPE_IMAGEGEN_OPTIONS");
  const names = t.references ?? [];
  sceneCheck(names.length<=10 && new Set(names).size===names.length,"IPE_REFERENCE_COUNT");
  const refs = names.map(name => {
    sceneCheck(/^ipe-ref-[a-z0-9-]{1,64}\.json$/.test(name),"IPE_REFERENCE_FILE");
    const r=readJson<Ref>(t.root,name,8192);
    sceneCheck(r && r.requestSha256===plan.requestSha256 && r.demandId===demand.id && r.provider===provider
      && r.permission==="derive-and-send" && validProof(r.evidenceId) && hasTime(r.expiresAt)
      && hashId(r.sha256) && typeof r.file==="string" && /\.(?:png|jpe?g)$/i.test(r.file), "IPE_REFERENCE_DENIED");
    const bytes=privateFile(t.root,r.file,10_000_000);
    sceneCheck(sceneHash(bytes)===r.sha256,"IPE_REFERENCE_CHANGED");
    const {codec,width,height}=sceneDimensions(bytes);
    checkStill(bytes,codec);
    prepareSceneImage(bytes,{codec,crop:[0,0,width,height]});
    return { name, file:r.file, bytes, grantSha256:sha(r), sha256:r.sha256 };
  });
  sceneCheck(new Set(refs.map(r=>r.sha256)).size===refs.length,"IPE_DUPLICATE_REFERENCE");
  const prompt=publicText([demand.prompt,
    refs.length ? "图一是编辑底图。其余图只作风格和材质参考。保留原空间的相对位置和镜头方位。" : "",
    t.instruction ? publicText(t.instruction,1200) : ""].filter(Boolean).join(" "),4000);
  const mode=refs.length ? "image-to-image" : "text-to-image";
  const spec={provider,mode,prompt,aspectRatio:demand.aspectRatio,requestSha256:plan.requestSha256,demandId:demand.id,
    references:refs.map(({sha256,grantSha256})=>({sha256,grantSha256}))};
  return {refs,spec,safeRects:demand.requirements.flatMap(r=>r.safeRect?[r.safeRect]:[])};
}

export function generationLedger(root:string) {
  validRoot(root);
  const entries:Entry[]=[];
  const outstanding:string[]=[];
  const names = readdirSync(root).filter(n=>n.startsWith("ipe-hold-")).sort();
  let reservedFen=0, settledFen=0;
  for (const name of names) {
    const row=readJson<Entry>(root,name);
    sceneCheck(row && row.index===entries.length+1 && name===holdName(row.index) && hashId(row.jobId)
      && hashId(row.budgetSha256) && hashId(row.wireSha256) && [10,25].includes(row.priceFen)
      && !entries.some(e=>e.jobId===row.jobId || e.wireSha256===row.wireSha256), "IPE_LEDGER_INVALID");
    entries.push(row);
    if(existsSync(join(root,receipt(row.jobId)))) {
      const r=readJson<Result>(root,receipt(row.jobId));
      sceneCheck(r.jobId===row.jobId && hashId(r.candidateId),"IPE_LEDGER_INVALID");
      const c=readJson<{evidence:{jobId:string;vendor:{costFen:number;requestSha256:string}}}>(root,"ipe-result-"+r.candidateId+".json");
      sceneCheck(sha(c)===r.candidateId && c.evidence.jobId===row.jobId && c.evidence.vendor?.costFen===row.priceFen
        && c.evidence.vendor.requestSha256===row.wireSha256,"IPE_LEDGER_INVALID");
      settledFen+=row.priceFen;
    } else {
      reservedFen+=row.priceFen;
      outstanding.push(row.jobId);
    }
  }
  return {entries,outstanding,settledFen,reservedFen,totalFen:reservedFen+settledFen};
}
const holdName=(n:number)=>"ipe-hold-"+String(n).padStart(4,"0")+".json";
function budgetFor(root:string, requestSha256:string) {
  const p=readJson<Budget>(root,"ipe-budget.json",8192);
  sceneCheck(p && p.requestSha256===requestSha256 && validProof(p.evidenceId)
    && [p.taskTotalFen,p.otherReservedFen,p.maxFen,p.maxImages].every(n=>Number.isSafeInteger(n) && n>=0)
    && p.taskTotalFen<=3000 && p.maxFen>0 && p.maxFen+p.otherReservedFen<=p.taskTotalFen
    && p.maxImages>0 && p.maxImages<=100 && hasTime(p.expiresAt),"IPE_BUDGET_DENIED");
  return p;
}

function done(t:Target,jobId:string) {
  const result=readJson<Result>(t.root,receipt(jobId));
  sceneCheck(result.jobId===jobId,"IPE_RECEIPT_INVALID");
  const { c }=openCandidate(t,result.candidateId);
  sceneCheck(c.evidence.jobId===jobId,"IPE_RECEIPT_INVALID");
  return {status:"review-required" as const,jobId,id:result.candidateId,...c};
}

/** Codex runs the built-in skill in the active turn. The first claim alone instructs a tool call. */
export async function generateFor(t:Make) {
  const {refs,spec,safeRects}=build(t);
  if(spec.provider==="imagegen") {
    const jobId=sha(spec);
    const name="ipe-imagegen-"+jobId+".json";
    if(existsSync(join(t.root,receipt(jobId)))) return done(t,jobId);
    if(existsSync(join(t.root,name))) {
      sceneCheck(sha(readJson(t.root,name))===jobId,"IPE_CLAIM_CHANGED");
      return {status:"awaiting-original-output" as const,jobId,invoke:false};
    }
    putJson(t.root,name,spec,true);
    return {status:"invoke-imagegen" as const,jobId,invoke:true,skill:"imagegen",tool:"image_gen",
      mode:spec.mode,prompt:spec.prompt,references:refs.map(({file,sha256})=>({file,sha256})),
      output:"ipe-return-"+jobId+".png"};
  }
  const workspaceId=process.env.IPE_ALIYUN_WORKSPACE_ID ?? process.env.DASHSCOPE_WORKSPACE_ID;
  sceneCheck(workspaceId,"IPE_ALIYUN_WORKSPACE");
  const input={workspaceId,prompt:spec.prompt,model:t.model,seed:t.seed,...aliyunSize(spec.aspectRatio,safeRects),
    references:refs.map(r=>r.bytes)};
  const quote=aliyunQuote(input);
  const jobId=sha({spec,quote});
  if(existsSync(join(t.root,receipt(jobId)))) return done(t,jobId);
  const ledger=generationLedger(t.root);
  // Never release a failed request's budget. Only an independently authorized, distinct
  // demand may proceed after an HTTP refusal. A timeout or missing response freezes dispatch.
  for (const id of ledger.outstanding) {
    const failure = "ipe-failure-"+id+".json";
    sceneCheck(existsSync(join(t.root,failure)), "IPE_UNRESOLVED_CHARGE");
    const past=readJson<{spec:typeof spec;quote:typeof quote;code:string}>(t.root,failure);
    sceneCheck(past && sha({spec:past.spec,quote:past.quote})===id
      && past.spec.requestSha256===spec.requestSha256 && past.spec.demandId!==spec.demandId
      && past.quote.workspaceSha256===quote.workspaceSha256
      && /^IPE_ALIYUN_HTTP(?:_[45]\d\d_[A-Z_]+)?$/.test(past.code), "IPE_UNRESOLVED_CHARGE");
  }
  sceneCheck(!ledger.entries.some(row=>row.wireSha256===quote.requestSha256),"IPE_DUPLICATE_REQUEST");
  const budget=budgetFor(t.root,spec.requestSha256);
  const budgetSha256=sha(budget);
  sceneCheck(ledger.entries.every(e=>e.budgetSha256===budgetSha256),"IPE_BUDGET_CHANGED");
  sceneCheck(ledger.totalFen+quote.costFen<=budget.maxFen && ledger.entries.length<budget.maxImages,"IPE_LIMIT");
  const index=ledger.entries.length+1;
  const confirmation=sha({jobId,budgetSha256,index});
  if(!t.confirm) return { status:"quote" as const,jobId,confirmation,quote,mode:spec.mode,
    remainingFen:budget.maxFen-ledger.totalFen,priorImages:index-1,reservedFen:ledger.reservedFen };
  sceneCheck(t.confirm===confirmation,"IPE_CONFIRMATION_INVALID");
  const apiKey=process.env.IPE_ALIYUN_API_KEY ?? process.env.DASHSCOPE_API_KEY;
  sceneCheck(apiKey && aliyunCredentialsReady(apiKey),"IPE_ALIYUN_CREDENTIALS");
  sceneCheck(sha(build(t).spec)===sha(spec) && sha(budgetFor(t.root,spec.requestSha256))===budgetSha256,"IPE_INPUT_CHANGED");
  // Sequential create-if-absent is the cross-process gate. A crash always leaves the funds reserved.
  const entry:Entry={index,jobId,priceFen:quote.costFen,budgetSha256,wireSha256:quote.requestSha256,at:stamp()};
  putJson(t.root,holdName(index),entry,true);
  const response=await generateAliyun(input,{apiKey,reservedFen:quote.costFen,requestSha256:quote.requestSha256,
    onResponse: capture => {
      const {body,...metadata}=capture;
      put(t.root,"ipe-wire-"+jobId+".bin",body,true);
      putJson(t.root,"ipe-wire-"+jobId+".json",{...metadata,sha256:sceneHash(body)},true);
    }}).catch((err:unknown)=>{
      putJson(t.root,"ipe-failure-"+jobId+".json",{spec,quote,code:errorCode(err)},true);
      throw err;
    });
  return saveAliyun(t,jobId,spec.mode,response);
}

function saveAliyun(t:Make, jobId:string, mode:string, response:Awaited<ReturnType<typeof generateAliyun>>) {
  const result=keepCandidate(t,"aliyun",response.bytes,{jobId,origin:"generated",mode,vendor:response.receipt});
  putJson(t.root,receipt(jobId),{jobId,candidateId:result.id,at:stamp()},true);
  return {jobId,...result};
}

/** The private file and operator reference provide traceability, not a cryptographic vendor signature. */
export function completeImagegen(t: Make, jobId:string, toolRef:string) {
  sceneCheck(hashId(jobId) && validProof(toolRef),"IPE_IMAGEGEN_RECEIPT");
  const {spec}=build(t);
  sceneCheck(spec.provider==="imagegen" && jobId===sha(spec)
    && sha(readJson(t.root,"ipe-imagegen-"+jobId+".json"))===jobId,"IPE_CLAIM_CHANGED");
  if(existsSync(join(t.root,receipt(jobId)))) return done(t,jobId);
  const bytes=privateFile(t.root,"ipe-return-"+jobId+".png",SCENE_IMAGE_MAX_BYTES);
  sceneCheck(sceneDimensions(bytes).codec==="png","IPE_IMAGEGEN_PNG");
  const result=keepCandidate(t,"imagegen",bytes,{jobId,origin:"generated",mode:spec.mode,toolRef,
    attestation:"local-operator",promptSha256:sceneHash(spec.prompt),references:spec.references});
  putJson(t.root,receipt(jobId),{jobId,candidateId:result.id,at:stamp()},true);
  return {jobId,...result};
}

/** Recover a complete capture offline after interruption. No API key, fetch or new hold. */
export function recoverAliyun(t:Make, jobId:string) {
  sceneCheck(hashId(jobId) && t.provider==="aliyun" && !t.confirm,"IPE_RECOVERY_INVALID");
  const {refs,spec,safeRects}=build(t);
  const workspaceId=process.env.IPE_ALIYUN_WORKSPACE_ID ?? process.env.DASHSCOPE_WORKSPACE_ID;
  sceneCheck(workspaceId,"IPE_ALIYUN_WORKSPACE");
  const input={workspaceId,prompt:spec.prompt,model:t.model,seed:t.seed,...aliyunSize(spec.aspectRatio,safeRects),
    references:refs.map(r=>r.bytes)};
  const quote=aliyunQuote(input);
  const row=generationLedger(t.root).entries.find(entry=>entry.jobId===jobId);
  sceneCheck(row && sha({spec,quote})===jobId && row.wireSha256===quote.requestSha256 &&
    row.priceFen===quote.costFen,"IPE_RECOVERY_INVALID");
  if(existsSync(join(t.root,receipt(jobId)))) return done(t,jobId);
  const name="ipe-wire-"+jobId;
  const capture=readJson<Omit<AliyunResponseCapture,"body"> & {sha256:string}>(t.root,name+".json");
  const body=privateFile(t.root,name+".bin",Math.ceil(SCENE_IMAGE_MAX_BYTES/3)*4+65536);
  sceneCheck(capture && capture.sha256===sceneHash(body),"IPE_CAPTURE_CHANGED");
  return saveAliyun(t,jobId,spec.mode,replayAliyunResponse(input,{...capture,body}));
}
