import {describe,expect,it} from "vitest";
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

describe("逐次识别画面中的商品名称",()=>{
  const full="千问AI眼镜N1 Pro";
  const goods={...product,fields:{skuId:"N1PRO",model:"N1 Pro",packId:"B"},
    names:["N1PRO","N1 Pro","AI眼镜N1 Pro",full,"Qwen N1 Pro","A.3+"],required:false};
  function selected(visual:string,names=goods.names) {
    return coordinateAssets({...brief,subjects:[{...goods,names}],shots:[{shotId:"a",visual}]}).request.shots[0]!.items.length;
  }
  it.each([
    "不出现"+full, "禁止出现"+full, "没有出现"+full, "镜头里不出现N1 Pro", "画面中没有“千问ＡＩ 眼镜 Ｎ１ ＰＲＯ”",
    "千问AI眼镜N1 Pro 不得出镜", "“N1 Pro”不在画面中", "不展示 N1 Pro，随后也不出现 N1 Pro",
    "No Qwen N1 Pro", "Show the phone, not N1 Pro", "WITHOUT the Qwen N1 Pro", "Do not show Qwen N1 Pro", "N1 Pro is not visible",
    "Qwen N1 Pro must not appear", "N1 Pro does not appear", "Qwen N1 Pro is absent",
    "XN1 Pro", "N1 Pro2", "qwen N1 ProMax", "A03+", "不展示 A.3+", "只有普通桌面",
  ])("排除 %s",visual=>{
    expect(selected(visual)).toBe(0);
    expect(selected(visual,[...goods.names].reverse())).toBe(0);
  });
  it.each([
    full, "抬手戴上Ｎ１ Ｐｒｏ", "桌上的 A.3+ 入画", "不出现N1 Pro，之后转向桌上的 N1 Pro",
    "先展示N1 Pro，后段不展示N1 Pro", "禁止出现"+full+"，但随后举起"+full,
    "N1 Pro 不出镜，随后出现 N1 Pro", "不仅展示N1 Pro，还展示镜腿", "N1 Pro不仅入画，还缓慢旋转",
    "Not only Qwen N1 Pro but also the case", "Without Qwen N1 Pro at first, then show the Qwen N1 Pro",
    "N1 Pro is not only visible but in focus", "a piano N1 Pro", "N1 Pro，禁止出现其他产品",
  ])("保留 %s",visual=>expect(selected(visual)).toBe(1));
  it("支持最长画面文本、多轮匹配和空文本",()=>{
    const negative="无N1Pro。".repeat(1100);
    expect(selected("")).toBe(0);
    expect(selected(negative.padEnd(8000))).toBe(0);
    expect(selected(negative.padEnd(7995)+"N1Pro")).toBe(1);
  });
  it("同起点优先长名称，保留人工分镜选择",()=>{
    expect(selected(full+"不出现",["千问",full,"N1 Pro"])).toBe(0);
    const result=coordinateAssets({...brief,subjects:[goods],shots:[
      {shotId:"a",visual:"不出现"+full,select:[{index:0}]},{shotId:"b",visual:full,select:[]}]});
    expect(result.request.shots.map(s=>s.items.length)).toEqual([1,0]);
  });
});
