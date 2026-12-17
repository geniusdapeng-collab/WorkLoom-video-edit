/** Operator CLI. Never use client-provided paths or inherit credentials into network search. */
import { parseArgs } from "node:util";
import { ingestIpeCandidate, listIpeDemands, type IpeReview, type SceneRights } from "./lib/ipe-intake.mjs";
import { completeImagegen, generateFor, generationLedger, recoverAliyun } from "./lib/ipe-generate.mjs";
import { errorCode, openCandidate, putJson, readJson, type Target } from "./lib/ipe-store.mjs";
import { sceneCheck } from "../../packages/video-studio/src/scene-image.js";

const usage = `scene-ipe <command> --root <G6 专用私有目录> [--inventory inventory-xxx.json]
 batch            处理 ipe-batch.json 中已授权的批量补图，禁止付费发单
 status           校验并返回 ipe-batch-result.json，按 file 查看逐项请求或候选
 needs            列出尚缺的场景组及正式镜号
 run              --demand <id> --query <公开检索词> [--source commons|openverse|nasa] [--limit 3]
                  [--proxy http://127.0.0.1:7890] [--search-only] [生成选项]
 generate         --demand <虚构组id> [--instruction <要求>] [--ref ipe-ref-xxx.json ...]
                  [--provider imagegen|aliyun] [--model <千问模型>] [--seed <整数>] [--confirm <报价摘要>]
 complete         --demand <id> --job <id> --tool-ref <工具回执编号> [同一 --instruction 与 --ref]
 review           --demand <id> --candidate <id>   生成待核草稿，无授权效力
 admit            --demand <id> --candidate <id> --review ipe-review-xxx.json
 recover          --provider aliyun --job <id> [原生成参数] 仅离线重读完整响应
 ledger           读取阿里云任务账本，金额单位分
默认由 Codex 执行 imagegen。实景只能搜图。详见 docs/scene-ipe.md。`;
const str = {type:"string"} as const;
async function main() {
  const {values:v,positionals} = parseArgs({allowPositionals:true,strict:true,options:{
    root:str,inventory:str,demand:str,query:str,limit:str,source:{...str,multiple:true},proxy:str,
    "search-only":{type:"boolean"},service:{type:"boolean"},provider:str,instruction:str,ref:{...str,multiple:true},seed:str,
    model:str,confirm:str,job:str,"tool-ref":str,candidate:str,review:str,help:{type:"boolean"},
  }});
  if(v.help) return usage;
  const [cmd]=positionals;
  const fields:Record<string,string[]> = {
    needs:["inventory"], batch:["service"], status:[], ledger:[],review:["inventory","demand","candidate"],
    admit:["inventory","demand","candidate","review"],
    complete:["inventory","demand","job","tool-ref","instruction","ref"],
    generate:["inventory","demand","provider","model","seed","confirm","instruction","ref"],
  };
  const noPayment=fields.generate!.filter(field=>field!=="confirm");
  fields.recover=[...noPayment,"job"];
  fields.run=[...noPayment,"query","source","proxy","limit","search-only"];
  sceneCheck(cmd && Object.hasOwn(fields,cmd) && positionals.length===1 && v.root &&
    Object.keys(v).every(k=>k==="root" || fields[cmd]!.includes(k)),"IPE_ARGUMENT_INVALID");
  const inbox={root:v.root,inventory:v.inventory};
  if(cmd==="batch" || cmd==="status") {
    const {runBatch,batchStatus}=await import("./lib/ipe-batch.mjs");
    const result=cmd==="status"?batchStatus(v.root):await runBatch(v.root,v.service);
    return v.service ? {processed:result.results.length} : result;
  }
  if(cmd==="needs") return listIpeDemands(inbox);
  if(cmd==="ledger") return generationLedger(v.root);
  sceneCheck(v.demand,"IPE_DEMAND_REQUIRED");
  const target:Target={...inbox,demandId:v.demand};
  if(cmd==="review" || cmd==="admit") {
    sceneCheck(v.candidate,"IPE_CANDIDATE_REQUIRED");
    const {c,source,plan}=openCandidate(target,v.candidate);
    const generated=c.provider!=="search";
    if(cmd==="review") {
      const name="ipe-review-"+v.candidate+".json";
      putJson(v.root,name,{candidateId:v.candidate,evidenceId:"",origin:generated?"generated":"unknown",
        review:{demandId:c.demandId,sourceSha256:c.sha256,description:"",people:"unknown",watermark:"unknown",locationVerified:false},
        rights:{schemaVersion:"workloom.scene-rights/v1",scope:plan.scope,sourceSha256:c.sha256,evidenceId:"",
          status:"pending",validFrom:"",expiresAt:"",permissions:[]}});
      return {status:"pending",form:name,file:c.file,evidence:c.evidence};
    }
    sceneCheck(v.review && /^ipe-review-[a-zA-Z0-9_-]{1,100}\.json$/.test(v.review),"IPE_REVIEW_FILE");
    const form=readJson<{candidateId:string;evidenceId:string;origin:"generated"|"photo"|"illustration";
      review:IpeReview;rights:SceneRights;shotIds?:string[]}>(v.root,v.review);
    sceneCheck(form && form.candidateId===v.candidate && (!generated || form.origin==="generated"),"IPE_ORIGIN_MISMATCH");
    return ingestIpeCandidate({...target,source,origin:form.origin,evidenceId:form.evidenceId,
      evidence:{...c.evidence,candidateId:v.candidate,provider:c.provider},review:form.review,rights:form.rights,shotIds:form.shotIds});
  }
  sceneCheck(!v.provider || ["imagegen","aliyun"].includes(v.provider),"IPE_PROVIDER_INVALID");
  sceneCheck(v.seed===undefined || /^\d{1,10}$/.test(v.seed),"IPE_SEED_INVALID");
  const input={...target,provider:v.provider as "imagegen"|"aliyun"|undefined,instruction:v.instruction,
    references:v.ref,model:v.model as import("./lib/ipe-aliyun.mjs").AliyunModel|undefined,
    seed:v.seed===undefined?undefined:Number(v.seed),confirm:v.confirm};
  if(cmd==="recover") {
    sceneCheck(v.job,"IPE_RECOVERY_INVALID");
    return recoverAliyun(input,v.job);
  }
  if(cmd==="generate") return generateFor(input);
  if(cmd==="complete") {
    sceneCheck(v.job && v["tool-ref"],"IPE_IMAGEGEN_RECEIPT");
    return completeImagegen(input,v.job,v["tool-ref"]);
  }
  const { acquire }=await import("./lib/ipe-acquire.mjs");
  return acquire(input,{query:v.query,sources:v.source,limit:v.limit===undefined?3:Number(v.limit),
    proxy:v.proxy,searchOnly:v["search-only"]});
}
try {
  const result=await main();
  console.log(typeof result==="string" ? result : JSON.stringify(result,null,2));
} catch(error) {
  console.error(errorCode(error));
  process.exitCode=1;
}
