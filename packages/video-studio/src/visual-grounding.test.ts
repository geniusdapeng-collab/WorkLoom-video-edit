import { normalizeCreativeThemeContract } from "./creative-theme-contract.js";
import { normalizeNarrativePrdContract } from "./narrative-prd-contract.js";
import { dialogueLines } from "./dialogue-contract.js";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { materialClaims, writingView, inspectContinuity } from "./visual-grounding.js";
import { requirementScenes, structuredSceneFeedback, type RequirementCast } from "./requirement-contract.js";
import { installVendorFieldQualityBridge } from "./vendor-compat.js";
import { routeVideoPipeline } from "./pipeline-router.js";

const native = createRequire(import.meta.url);
const { RuleChecker, flattenShot } = native("../../../vendor/supermickey/hyperreality-system/engines/field-quality/field-check-agent.js");
const { HealthMonitor } = native("../../../vendor/supermickey/hyperreality-system/shields/health-monitor/health-monitor.js");

describe("observable subjects, authority and physical continuity", () => {
  it.each(["青绿叶缘覆盖细绒毛", "陶杯表面附着尖刺", "玻璃长出一排齿轮", "灯罩布满鳞片", "肉眼看见细胞壁",
    "无穷碧色中水面绒质密布", "无人物出场，石板带长绒毛", "A hairy glass vase", "小猫蹭过的瓷壶上覆盖绒毛"])("requires support for %s", text => {
    expect(materialClaims({ props: text })).toHaveLength(1);
    expect(materialClaims(writingView({ props: text }, {}))).toHaveLength(0);
  });
  it.each(["猫的细绒毛", "毛巾表面有绒毛", "毛绒玩具", "水鸟身上覆盖羽毛", "金鱼身上覆盖鳞片", "无绒毛",
    "禁止增加绒毛", "没有绒毛", "绒毛不可见", "no furry texture", "a furry kitten", "绒面外套"])("retains valid depiction or exclusion %s", text => {
    expect(materialClaims({ scene: text })).toEqual([]);
    expect(writingView({ scene: text }, {})).toEqual({ scene: text });
  });
  it("binds trusted fantasy only to the named carrier and leaves the signed draft alone", () => {
    const raw = { scene: "青铜杯带有绒毛，陶壶带有绒毛。猫的绒毛。", negative: "不要绒毛" };
    const brief = { description: "幻想世界的青铜杯带有绒毛。", requirements: "陶壶不得有绒毛" };
    const before = structuredClone(raw);
    expect(materialClaims(raw, brief)).toHaveLength(1);
    expect(writingView(raw, brief)).toEqual({ scene: "青铜杯带有绒毛，陶壶。猫的绒毛。", negative: raw.negative });
    expect(raw).toEqual(before);
  });
  it("does not license a different colour of the same object by a shared suffix", () => {
    expect(materialClaims({ action: "蓝花瓶带有绒毛" }, {description:"红花瓶带有绒毛"})).toHaveLength(1);
    expect(materialClaims({ props: "a hairy glass vase" }, {description:"a hairy steel cup"})).toHaveLength(1);
    expect(materialClaims({ props: "a hairy glass vase" }, {description:"a hairy glass vase"})).toHaveLength(0);
  });
  it("keeps the supported shape, motion and timing while isolating the unproven part", () => {
    const raw = {character:"主体向右，花纹清晰、绒毛密布，轮廓稳定。",action:"水滴落下，绒毛随之轻颤后静止，水面复平。"};
    expect(writingView(raw, {})).toEqual({character:"主体向右，花纹清晰，轮廓稳定。",action:"水滴落下，水面复平。"});
    expect(materialClaims({props:"车门无故冒出一排凹痕"})).toHaveLength(1);
  });
  it("checks hidden repetition across writer, chronology and locks even when no reviewer objects", () => {
    const text = "导轨长出鳞片";
    expect(materialClaims({action:text,timeline:text,consistency:text,props:text,dialogue:text}).map(x=>x.field))
      .toEqual(["action","timeline","consistency","props"]);
    expect(materialClaims({ scene:"没有绒毛，但是镜片覆有绒毛" })).toHaveLength(1);
  });
  it("rejects scene speculation before G3 and sends no previous private draft to a correction", () => {
    const cast: RequirementCast = { selection:{}, characters:[], mode:"none",hash:"fixture" };
    const scene = {duration:3, purpose:"水面涟漪",keyElements:["水滴"],productionContract:{
      props:[{name:"物体",description:"私密文稿标签，表面绒毛密布"}],
      actions:[{actorId:"$scene",description:"水滴轻轻落到石板"}]}};
    const get = () => requirementScenes({opening:scene,ending:scene,scenes:[],totalDuration:6,sceneCount:2},cast,6,{});
    expect(get).toThrow("REQUIREMENT_VISUAL_FACT_UNVERIFIED");
    try { get(); } catch(error) {
      const reason=structuredSceneFeedback(error);
      expect(reason).toContain("/sceneStructure/opening/productionContract/props/0");
      expect(reason).toContain("/sceneStructure/ending/productionContract/props/0");
      expect(reason).toContain('"affectedCount":2');
      expect(reason).not.toMatch(/私密文稿|绒毛/u);
    }
    scene.productionContract.props[0]!.description="反光边缘清晰";
    expect(get()).toHaveLength(2);
  });
  it("tracks a named object across cuts without pinning an unrelated object or inferred directions", () => {
    const shot = (shotId:string, consistency:string, lighting="")=>({shotId,fields:{consistency,lighting}});
    const sequence=[shot("a","同一盏灯罩的材质为黄铜，灯罩数量为二"),shot("b","灯座材质为钢"),
      shot("c","灯罩材质为玻璃，灯罩数量为一","晨光从左方照来，风从右向左")];
    expect(inspectContinuity(sequence)).toHaveLength(2);
    expect(inspectContinuity(sequence,{requirements:"晨光从右方照来，风从左向右"}).map(x=>x.code))
      .toEqual(["PHYSICAL_ANCHOR_DRIFT","PHYSICAL_ANCHOR_DRIFT","PHYSICAL_DIRECTION_DRIFT","PHYSICAL_DIRECTION_DRIFT"]);
  });
  it("routes a named poem with a test wrapper and no product", async()=>{
    const result=await routeVideoPipeline({text:"用最新代码跑一个实测任务，主题是《春晓》，也就是那首古诗，30 秒，480P"});
    expect(result.route).toBe("narrative");
  });
});

describe("native field checker and instance lifetime", () => {
  it("reports under/over separately, bypasses empty wardrobe only for a verified empty cast", () => {
    const marker = "无角色出场，不适用";
    const base={ character:"无人物出场，主体是黄铜表盘",costume:marker,makeup:marker,portraits:marker,
      camera_movement:"T00:00-00:03 固定机位",constraint:"16:9画幅，480p分辨率，24fps，MP4格式",scene:"短",props:"真".repeat(101) };
    const metadata = { builtinCharacterSelection:{mode:"none"},characters:[],pipelineRoute:{kind:"narrative"},
      brief:{videoModelId:"happywan",character:"none"} };
    const dispose=installVendorFieldQualityBridge({currentMetadata:()=>metadata});
    const check=(costume:string)=>new RuleChecker().check(flattenShot({fields:{...base,costume},characterRef:"NONE",prompt:"长".repeat(4000)}));
    try {
      const result=check(marker);
      expect(result).toContainEqual(expect.objectContaining({fieldEn:"scene",issueType:"under_length"}));
      expect(result).toContainEqual(expect.objectContaining({fieldEn:"props",issueType:"over_length"}));
      type Issue={fieldEn:string,issueType:string};
      expect(result.some((x:Issue)=>["costume","makeup","_total","portraits"].includes(x.fieldEn))).toBe(false);
      expect(check("旧外衣").some((x:Issue)=>x.fieldEn==="costume")).toBe(true);
      metadata.builtinCharacterSelection.mode="custom";
      expect(check(marker).some((x:Issue)=>x.fieldEn==="costume")).toBe(true);
    } finally { dispose(); }
  });
  it("stops both timers without announcing an unsupported restart", async()=>{
    const m=new HealthMonitor(), alerts:unknown[]=[], recovered:unknown[]=[];
    m.on("alert",(e:unknown)=>alerts.push(e));m.on("recovered",(e:unknown)=>recovered.push(e));
    try {
      m.registerAgent("fixture",{});m.setLongTaskMode("fixture",true);
      m._handleDeadAgent("fixture","timeout");m._handleDeadAgent("fixture","timeout");
      expect(alerts).toHaveLength(1);expect(recovered).toEqual([]);
      expect(m.getHealthStatus("fixture")).toMatchObject({status:"dead",restartCount:0});
    } finally { m.stop(); }
    expect(m._monitorInterval).toBeNull();expect(m.agents.get("fixture")._keepAliveTimer).toBeNull();
  });
  it("cannot report a late restart or duplicate a parallel restart",async()=>{
    let count=0,finished=0,done!:(success:boolean)=>void;
    const m=new HealthMonitor();
    m.registerAgent("a",{restart:()=>{count++;return new Promise<boolean>(resolve=>{done=resolve;});}});
    m.on("recovered",()=>finished++);
    const call=m._restartAgent("a");
    await m._restartAgent("a");m.stop();done(true);await call;
    expect(count).toBe(1);expect(finished).toBe(0);
  });
});

describe("silence is not a subtitle", () => {
  it("preserves a named speaker, literal answers and partial negative claims", () => {
    expect(dialogueLines({dialogue:["无台词。", "无对白，仅保留水声。", {text:"无口播。"}]})).toEqual([]);
    expect(dialogueLines({dialogue:["无", {speaker:"老师",text:"无台词。"}, "无旁白，朗读诗句。"]}))
      .toEqual(["无","无台词。","无旁白，朗读诗句。"]);
  });
});

describe("实物可见度、客户原意与制作说明", () => {
  it("rejects an invented attachment in a different noun form, preserving ordinary textiles, carbon fibre and motion", () => {
    const raw = { action:"水滴沿外壳边缘纤维汇聚。", scene:"镜面布满柔毛。", props:"棉布边缘纤维，碳纤维板。" };
    expect(materialClaims(raw).map(x=>x.kind)).toEqual(["filament","surface"]);
    expect(writingView(raw,{}).action).toBe("水滴沿外壳边缘汇聚。");
    expect(writingView({character:"结构清晰绒毛密布，水珠滚动。"},{}).character).toBe("结构清晰，水珠滚动。");
    expect(materialClaims({scene:"尖端没有纤维，纸张表面纤维清晰，货架表面纤维板"})).toEqual([]);
  });
  it("only compares the same named property in compatible units and keeps camera height free", () => {
    const brief={description:"钢管直径为5厘米，卡扣数量为两只。"};
    const shot=(props:string)=>({shotId:"s",fields:{props}});
    expect(inspectContinuity([shot("钢管直径为50mm，卡扣数量为2。机位高度为1米。"),
      shot("机位高度为2米，螺丝数量为5。")],brief)).toEqual([]);
    expect(inspectContinuity([shot("钢管直径为5毫米，卡扣数量为3。")],brief)).toHaveLength(2);
  });
  it("keeps work notes and inferred audiences out of the story and separates location sound from the final mix", () => {
    const meta={pipelineRoute:{kind:"narrative"},customerOriginalIntent:"试跑一首古诗《春晓》，检查新问题。",
      builtinCharacterSelection:{mode:"none"},characters:[],brief:{title:"春晓",videoModelId:"happywan",platform:"通用",
        duration:30,aspectRatio:"16:9",character:"none",audience:"诗歌爱好者",description:"雨落枝头。测试备注：排查新问题。",
        requirements:"原片无配乐。后期加入钢琴与烧录诗句。",productionRequirements:{resolution:"480p",frameRate:24,subtitleMode:"burned",
          nativeAudio:true,speechPolicy:"none",openWithCover:true,coverIntroSeconds:2.5,titleCard:false,durationToleranceFrames:1}}};
    const story={tasks:[{theme:"春晓",description:"用户在屏幕前测试。",dialogue_requirement:"讨论故障"}]};
    const result=normalizeCreativeThemeContract(story,meta);
    expect(result.result.tasks).toMatchObject([{description:"雨落枝头。", target_audience:expect.stringContaining("客户未明确指定"),
      dialogue_requirement:expect.stringContaining("无旁白")}]);
    expect(JSON.stringify(result.result.tasks)).not.toMatch(/抽象界面|排查新问题|讨论故障|检查新问题/u);
    expect(story.tasks[0]!.description).toContain("测试");
    const plan=normalizeNarrativePrdContract({deliveryStandard:{deliverables:[{item:"video_master",spec:"MP4/H.264, 1080p"}]}},meta);
    expect(plan.prd).toMatchObject({deliveryStandard:{postProduction:["后期加入钢琴与烧录诗句"],
      deliverables:[{item:"video_master",spec:"MP4/H.264, 480p, 24fps"},{item:"subtitle_policy",spec:expect.stringContaining("burned")},
        {item:"brief_post_production",priority:"required",spec:JSON.stringify(["后期加入钢琴与烧录诗句"])},
        {item:"environment_keyframes",spec:expect.stringContaining("不生成人物定妆照")}]},
      audioSpecification:{musicStyle:expect.stringContaining("成片见后期"),voicePolicy:expect.stringContaining("无旁白")}});
  });
});

describe("attribution within compound descriptions", () => {
  it.each(["白猫的尾巴上有绒毛", "水鸟的身上覆盖羽毛", "鲤鱼的尾部覆盖鳞片", "带绒毛的毛巾",
    "衣物表面覆盖绒毛", "不得有鳞片、绒毛和毛刺", "无绒毛也无毛刺"])("keeps %s intact", props => {
    expect(materialClaims({ props })).toEqual([]);
    expect(writingView({ props }, {})).toEqual({ props });
  });
  it.each(["水壶表面无明显瑕疵并布满绒毛", "猫的尾巴上有绒毛，钢杯表面也有绒毛", "两只挂钟的表盘上突然多出三根指针",
    "金属板的外壳边缘长出的细丝在晃动", "镜面无故多出两道裂纹", "玻璃瓶凭空出现两排螺丝"])("flags only the unsupported claim in %s", character_constraint => {
    expect(materialClaims({ character_constraint })).toHaveLength(1);
    expect(materialClaims(writingView({ character_constraint }, {}))).toEqual([]);
  });
  it("does not leave an incomplete predicate after projection", () => {
    expect(writingView({scene:"不锈钢杯长出绒毛。水壶表面无明显瑕疵并布满绒毛。"},{}).scene)
      .toBe("不锈钢杯。水壶表面无明显瑕疵。");
  });
});
