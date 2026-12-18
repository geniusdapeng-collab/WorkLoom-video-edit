/** Offline proposal for the operator. A content match is never a model order, a grant, or a verified fact. */
import { z } from "zod";
import { WorkshopError, type WorkshopPlanInput, type WorkshopPlan } from "./asset-workshop.js";
import { REQUIRED_PORTRAIT_ANGLES } from "./character-archive.js";

const label = z.string().trim().min(1).max(256);
const spec = z.strictObject({
  kind:z.enum(["character","product","scene"]), assetId:label, revisionId:label.optional(),
  fields:z.record(label,label), truth:z.enum(["factual","creative"]), source:z.enum(["assets","local"]).default("local"),
  names:z.array(label).min(1).max(12), views:z.array(label).min(1).max(24), required:z.boolean().default(true),
});
const schema = z.strictObject({
  projectId:label, purpose:label, subjects:z.array(spec).min(1).max(24),
  shots:z.array(z.strictObject({shotId:label,visual:z.string().max(8000),
    select:z.array(z.strictObject({index:z.number().int().min(0),views:z.array(label).min(1).max(24).optional()})).max(24).optional(),
  })).min(1).max(1000),
});

const identity = {character:["lookId"],product:["skuId","packId"],scene:["spaceId","stateId"]};
const specialty = {character:"人物造型",product:"商品实物",scene:"场景空间"};
// Anchor lists and checks track Assets specialists.py and agents.py at the version pinned in upstream.json.
const themes = [
  [/科幻|星舰|飞船|火星/u,"科幻","energy materials supports clearance","检查通道净宽、悬挂支点与机位间的结构"],
  [/乡村|田园|农作物|采收/u,"乡村田园","region month crop farmStage","核对当地月份、作物及物候"],
  [/风景|景区|地貌|峡谷/u,"风景名胜","location lookout direction waterLevel","核对观景台、地形和水位，检查镜像"],
  [/城市|地标|天际线|建筑/u,"城市地标","location direction capturedAt buildingPhase","区分原址和仿建，核对拍摄年月"],
  [/民俗|庆典|仪式|风土人情/u,"地域风土人情","community period occasion tool action","区分节庆与日常，核对服饰与器具"],
] as const;
const compact = (s:string) => s.normalize("NFKC").toLowerCase();

function literalName(needle: string) {
  const literal = Array.from(needle).map(c => c.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("\\s*");
  return (/^[a-z0-9]/u.test(needle) ? "(?<![a-z0-9])" : "") + literal
    + (/[a-z0-9]$/u.test(needle) ? "(?![a-z0-9])" : "");
}

// A negative applies to the adjacent name, never to all later occurrences.
// Match concrete absence/exclusion phrases. Bare 不 and "not only" can introduce a positive action.
const negativeBefore = /(?:无|没有|未见|看不到|看不见|不含有?|不包括|排除|去掉|移除|(?:没有|禁止|不得|不能|不许|避免|不要|不准|不允许|不|未)(?:出现|入镜|出镜|入画|露出|展示|显示|呈现|拍摄|拍到|包含|放置|使用|佩戴|拍|带入))(?:任何|这款|该款|这副|该)?$/u;
const negativeAfter = /^(?:禁止|不得|不能|不许|避免|不要|不准|不允许|没有|不|未)(?:出现|入镜|出镜|入画|露出|展示|显示|呈现|在画面|在镜头|可见)/u;
const englishBefore = /\b(?:without|no|not|exclude|excluding|omit|avoid|(?:not|never|[a-z]+n['’]t)\s+(?:show|display|include|feature|wear|use|film|showing|displaying|including))(?:\s+(?:the|an?|any))?$/u;
const englishAfter = /^(?:(?:(?:is|are|was|were)\s+)?(?:absent|excluded|off[- ]screen)|(?:(?:is|are|was|were|does|do|should|must|will|can)\s+not|(?:is|are|was|were|does|do|should|must|wo|ca)n['’]t|cannot|not|never)\s+(?:be\s+)?(?:shown|displayed|visible|included|featured|appear|in\s+(?:the\s+)?(?:frame|shot)))\b/u;

/** Compile once per product. The regex chooses the earliest start, then the longest
 * literal at that start. Consuming a whole name also consumes any nested SKU or alias,
 * even when the whole occurrence is excluded. No mutable lastIndex survives a read. */
export function productMentionMatcher(names: readonly (string | undefined)[]) {
  const unique = new Set(names.flatMap(name => {
    const needle = name && compact(name).replace(/\s+/gu, "");
    return needle ? [needle] : [];
  }));
  if (!unique.size) return () => false;
  const alternatives = [...unique].sort((a, b) => b.length - a.length).map(literalName);
  const pattern = new RegExp(alternatives.join("|"), "gu");
  return (visual: string) => {
    const text = compact(visual);
    for (const hit of text.matchAll(pattern)) {
      // Limit the lookaround work per occurrence to the adjacent phrase, even in long lists.
      const before = text.slice(0, hit.index).trimEnd().slice(-128).replace(/["'“‘「『(]$/u, "").trimEnd();
      const after = text.slice(hit.index + hit[0].length).trimStart().slice(0, 128).replace(/^["'”’」』)]/u, "").trimStart();
      if (!negativeBefore.test(before) && !negativeAfter.test(after)
        && !englishBefore.test(before) && !englishAfter.test(after)) return true;
    }
    return false;
  };
}

// Preserve the existing character and scene rules.
function mentions(visual:string,name:string) {
  const needle=compact(name).replace(/\s+/gu,"");
  const text=compact(visual);
  if (!needle || !text.includes(needle[0]!)) return false;
  const regex=new RegExp(literalName(needle),"gu");
  return Array.from(text.matchAll(regex)).some(m=>!/(?:禁止出现|不得出现|不展示|没有|无|不含|without|\bno)\s*$/u.test(text.slice(0,m.index)));
}

export function coordinateAssets(raw:unknown) {
  const parsed=schema.safeParse(raw);
  if (!parsed.success) throw new WorkshopError("WORKSHOP_BRIEF_INVALID");
  const {subjects,shots,projectId,purpose}=parsed.data;
  const matched=new Set<number>();
  const reviews:Array<{shotId:string;index:number;specialist:string;check:string;missing:string[]}>=[];
  for (const {kind,fields,source,revisionId} of subjects) {
    if (!identity[kind].every(key=>Object.hasOwn(fields,key))) throw new WorkshopError("WORKSHOP_IDENTITY_INCOMPLETE");
    if (source==="assets" && !revisionId) throw new WorkshopError("WORKSHOP_REMOTE_NEEDS_EXACT_ID");
  }
  const matches=subjects.map(({kind,names})=>kind==="product" ? productMentionMatcher(names)
    : (visual:string)=>names.some(name=>mentions(visual,name)));
  const request:WorkshopPlanInput={projectId,purpose,shots:shots.map(({shotId,visual,select})=>{
    const chosen=select ?? matches.flatMap((match,index)=>match(visual)?[{index,views:undefined}]:[]);
    if (new Set(chosen.map(item=>item.index)).size!==chosen.length) throw new WorkshopError("WORKSHOP_DUPLICATE_INPUT");
    return {shotId,items:chosen.map(({index,views})=>{
      const subject=subjects[index];
      if (!subject) throw new WorkshopError("WORKSHOP_UNKNOWN_SUBJECT");
      matched.add(index);
      const {kind,assetId,revisionId,fields,source,truth}=subject;
      const required=views ?? subject.views;
      reviews.push({shotId,index,specialist:specialty[kind],missing:[],check:kind==="character"?
        "核对身份、造型、表情、出镜及本人授权":kind==="product"?"核对包装、型号、标签保护区及每条主张的出处":"检查空间、机位、时段、光向及地标"});
      if (kind==="scene") for(const [test,specialist,anchors,check] of themes) {
        if (test.test(visual)) reviews.push({shotId,index,specialist,check,
          missing:anchors.split(" ").filter(k=>!Object.hasOwn(fields,k))});
      }
      return {kind,assetId,revisionId,fields,source,truth,views:kind==="character"?
        [...new Set([...REQUIRED_PORTRAIT_ANGLES,...required.map(v=>v==="three-quarter"?"threeQuarter":v)])]:required};
    })};
  })};
  const missing=subjects.flatMap((subject,index)=>subject.required && !matched.has(index)?[index]:[]);
  if (missing.length) throw new WorkshopError("WORKSHOP_UNMATCHED_SUBJECT_"+missing.join("_"));
  return {request,reviews,requiresShotReview:true};
}

export function missingWork(plan:WorkshopPlan) {
  return plan.gaps.map(({code,demand,view,shotIds})=>({
    specialist:specialty[demand.kind], code, demand, view, shotIds,
    action:code==="WORKSHOP_AMBIGUOUS"?"select-version":demand.source==="assets"?"verify-or-request":
      demand.truth!=="creative"?"collect-evidence":demand.kind==="character"?"portrait":
        demand.kind==="scene"?"scene-ipe":"product-studio",
    authorized:false,
  }));
}
