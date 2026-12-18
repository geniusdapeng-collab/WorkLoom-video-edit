import {expect,it} from "vitest";
import {coordinateAssets,missingWork} from "./asset-director.js";
const character={kind:"character",names:["主播"],assetId:"role",truth:"creative",fields:{lookId:"blue"},views:["three-quarter"]};
const product={kind:"product",names:["A.3+","K35"],assetId:"kettle",truth:"factual",fields:{skuId:"K35",packId:"B"},views:["front"]};
const scene={kind:"scene",names:["门店"],assetId:"shop",truth:"factual",fields:{spaceId:"room",stateId:"day"},views:["wide"]};
const brief={projectId:"P",purpose:"edit.reference",subjects:[character,product,scene],
  shots:[{shotId:"a",visual:"门店内的主播拿起Ｋ ３５，窗外城市地标清晰可见。"},
    {shotId:"b",visual:"禁止出现 K35，后方为 K350，A.3+ 入画"},{shotId:"c",visual:"禁止出现K35，Ｋ350也不出现"}]};
it("routes subjects per shot, respects boundaries and lists missing specialist evidence",()=>{
  const {request,reviews}=coordinateAssets(brief);
  expect(request.shots.map(s=>s.items.length)).toEqual([3,1,0]);
  expect(request.shots[0]?.items[0]?.views).toContain("closeup");
  expect(reviews.find(r=>r.specialist==="城市地标")?.missing).toContain("buildingPhase");
});
it("allows explicit corrections, never drops a required subject or changes a remote source",()=>{
  const input={...brief,shots:[{shotId:"a",visual:"特写",select:[{index:1,views:["back"]}]}]};
  expect(()=>coordinateAssets(input)).toThrow("UNMATCHED");
  expect(coordinateAssets({...input,subjects:[{...character,required:false},product]}).request.shots[0]?.items[0]?.views).toEqual(["back"]);
  expect(()=>coordinateAssets({...brief,subjects:[{...product,source:"assets"}]})).toThrow("EXACT_ID");
  expect(()=>coordinateAssets({...brief,subjects:[{...product,fields:{skuId:"K35"}}]})).toThrow("IDENTITY");
  expect(()=>coordinateAssets({...input,subjects:[product]})).toThrow("UNKNOWN_SUBJECT");
});
it("never directs creative generation to replace missing original evidence",()=>{
  const plan={ready:false,projectId:"P",purpose:"edit.reference",shots:[],planHash:"",gaps:[
    {code:"WORKSHOP_NO_MATCH",demand:{kind:"product" as const,truth:"factual" as const},view:"back",shotIds:["A","B"]}]};
  expect(missingWork(plan)).toMatchObject([{action:"collect-evidence",authorized:false,shotIds:["A","B"]}]);
});
