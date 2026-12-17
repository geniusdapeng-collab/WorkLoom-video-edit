/** G6 batch actions are local reuse, public lookup or a request for the active Codex host.
 * No model keys or paid submission path are accepted here. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sceneCheck, privateFile, sceneHash } from "../../../packages/video-studio/src/scene-image.js";
import { acquire } from "./ipe-acquire.mjs";
import { generateFor } from "./ipe-generate.mjs";
import { listIpeDemands } from "./ipe-intake.mjs";
import { errorCode, hashId, publicText, putJson, readJson, sha, validRoot } from "./ipe-store.mjs";

interface BatchItem {
  demandId:string;
  query?:string;
  limit?:number;
  mode?:"auto"|"search-only"|"generate";
  sources?:string[];
  references?:string[];
  instruction?:string;
}
interface Batch {
  schemaVersion:"workloom.scene-ipe-batch/v1";
  requestSha256:string;
  inventorySha256:string;
  inventory?:string;
  proxy?:string;
  items:BatchItem[];
}
const only=(o:unknown,keys:string[])=>o && typeof o==="object" && !Array.isArray(o) &&
  Object.keys(o).every(k=>keys.includes(k));
const requestName="ipe-batch.json";
const batchHash=(root:string)=>sceneHash(privateFile(root,requestName,262144));
const resultName="ipe-batch-result.json";
const keyFor=(id:string)=>"ipe-item-"+id+".json";
type Row={demandId:string;file:string;status:string;sha256:string};
type Receipt={batchSha256:string;requestSha256:string;inventory:string;inventorySha256:string;results:Row[]};

export function batchStatus(root:string) {
  validRoot(root);
  const batch=readJson<Batch>(root,requestName);
  sceneCheck(!existsSync(join(root,"ipe-service-failed.json")),"IPE_SERVICE_CHANGED");
  const summary=readJson<Receipt>(root,resultName);
  sceneCheck(summary.batchSha256===batchHash(root) && summary.requestSha256===batch.requestSha256 &&
    Array.isArray(summary.results) && summary.results.length===batch.items.length, "IPE_BATCH_CHANGED");
  const start=listIpeDemands({root,inventory:batch.inventory});
  sceneCheck(start.inventorySha256===batch.inventorySha256,"IPE_BATCH_CHANGED");
  let inventory=batch.inventory ?? "inventory.json";
  let digest=batch.inventorySha256;
  for (const [index,row] of summary.results.entries()) {
    sceneCheck(hashId(row.demandId) && row.demandId===batch.items[index]?.demandId && row.file===keyFor(row.demandId),"IPE_BATCH_CHANGED");
    const item=readJson<{status:string; inventory:string; inventorySha256:string}>(root,row.file);
    sceneCheck(item && sha(item)===row.sha256 && item.status===row.status,"IPE_BATCH_CHANGED");
    if (item.status==="reused") { inventory=item.inventory; digest=item.inventorySha256; }
  }
  const end=inventory===(batch.inventory??"inventory.json") ? start : listIpeDemands({root,inventory});
  sceneCheck(end.requestSha256===summary.requestSha256 && inventory===summary.inventory &&
    digest===summary.inventorySha256 && end.inventorySha256===digest, "IPE_BATCH_CHANGED");
  return summary;
}

export async function runBatch(root:string, service=false) {
  validRoot(root);
  if (existsSync(join(root,resultName))) return batchStatus(root);
  const parent=process.ppid;
  const batchSha256=batchHash(root);
  const batch=readJson<Batch>(root,requestName);
  const checkService=()=>{
    sceneCheck(batchHash(root)===batchSha256,"IPE_BATCH_CHANGED");
    if (!service) return;
    const start=readJson<{requestSha256:string;batchSha256:string}>(root,"ipe-service-start.json",4096);
    sceneCheck(start && start.batchSha256===batchSha256 && start.requestSha256===batch.requestSha256
      && parent>1 && parent===process.ppid && !existsSync(join(root,"ipe-service-failed.json")), "IPE_SERVICE_CHANGED");
  };
  sceneCheck(only(batch,["schemaVersion","requestSha256","inventorySha256","inventory","proxy","items"])
    && batch.schemaVersion==="workloom.scene-ipe-batch/v1" && Array.isArray(batch.items)
    && batch.items.length>0 && batch.items.length<=20 && (batch.inventory===undefined || typeof batch.inventory==="string")
    && (batch.proxy===undefined || typeof batch.proxy==="string" && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(batch.proxy)
      && Number(batch.proxy.split(":")[2])<=65535),"IPE_BATCH_INVALID");
  let inventory=batch.inventory ?? "inventory.json";
  checkService();
  const plan=listIpeDemands({root,inventory});
  sceneCheck(plan.requestSha256===batch.requestSha256 && plan.inventorySha256===batch.inventorySha256
    && !existsSync(join(root,"approved.json")),"IPE_BATCH_CHANGED");
  const ids=new Set<string>();
  for (const item of batch.items) {
    sceneCheck(only(item,["demandId","query","limit","sources","mode","instruction","references"])
      && hashId(item.demandId) && !ids.has(item.demandId)
      && ["auto","search-only","generate"].includes(item.mode ?? "auto")
      && (item.limit===undefined || Number.isInteger(item.limit) && item.limit>=1 && item.limit<=10)
      && (item.sources===undefined || Array.isArray(item.sources) && item.sources.length>0 && item.sources.length<=3
        && item.sources.every(s=>["commons","openverse","nasa"].includes(s)))
      && (item.references===undefined || Array.isArray(item.references) && item.references.length<=10 &&
        item.references.every(name=>typeof name==="string" && /^ipe-ref-[a-z0-9-]{1,64}\.json$/.test(name))),
    "IPE_BATCH_ITEM_INVALID");
    ids.add(item.demandId);
    const need=plan.demands.find(row=>row.id===item.demandId);
    sceneCheck(need && need.truth!=="unknown","IPE_DEMAND_CHANGED");
    if(item.mode==="generate" || item.instruction!==undefined || item.references!==undefined)
      sceneCheck(need.truth==="fictional" && item.mode!=="search-only","IPE_REAL_REQUIRES_PHOTO");
    if(item.mode!=="generate" && !need.reusableViewIds.length) sceneCheck(item.query,"IPE_PUBLIC_QUERY_REQUIRED");
    if(item.query!==undefined) publicText(item.query,200);
    if(item.instruction!==undefined) publicText(item.instruction,1200);
  }
  putJson(root,"ipe-batch-claim.json",{batchSha256},true);
  const results:Row[]=[];
  let inventorySha256=batch.inventorySha256;
  for (const item of batch.items) {
    checkService();
    sceneCheck(!existsSync(join(root,"approved.json"))
      && listIpeDemands({root,inventory}).inventorySha256===inventorySha256,"IPE_BATCH_CHANGED");
    const {demandId,instruction,references,query,sources,mode}=item;
    const t={root,inventory,demandId,instruction,references};
    const action=mode==="generate" ? generateFor(t) :
      acquire(t,{query,sources,proxy:batch.proxy,limit:item.limit??3,searchOnly:mode==="search-only"});
    const response=await action.catch((e:unknown)=>({status:"failed" as const,code:errorCode(e)}));
    if (response.status==="reused" && "inventory" in response) {
      inventory=response.inventory;
      inventorySha256=response.inventorySha256;
    }
    const file=keyFor(demandId);
    putJson(root,file,response,true);
    results.push({demandId,file,status:response.status,sha256:sha(response)});
  }
  checkService();
  sceneCheck(!existsSync(join(root,"approved.json"))
    && listIpeDemands({root,inventory}).inventorySha256===inventorySha256,"IPE_BATCH_CHANGED");
  const receipt:Receipt={batchSha256,requestSha256:batch.requestSha256,inventory,inventorySha256,results};
  putJson(root,resultName,receipt,true);
  return receipt;
}
