/** 首轮 G1 通过后、创意生成前检查能从已锁定输入确定的冲突。逐镜验收仍由 scene-policy 执行。 */
import { splitShotAssertions, type PrdMarketingAuthority, type ScenePolicy } from "@hyperreality/video-studio";
import type { BuiltinCharacterResolution } from "./builtin-character-selection.js";
import type { ClaimEvidence } from "./marketing-facts.js";

type Row = Record<string, unknown>;
const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string => typeof value === "string" ? value.trim().normalize("NFKC") : "";
type Instruction = { field: string; clause: string };
type Fact = Pick<ClaimEvidence, "pointer" | "claimId" | "quoteStart" | "quoteEnd"> & { field: string; value: string };

export class MarketingScenePolicyError extends Error {
  readonly code = "MARKETING_SCENE_POLICY_REJECTED";
  readonly retryable = false;

  constructor(readonly issues: string[]) {
    super("MARKETING_SCENE_POLICY_REJECTED: " + issues.join(" / "));
    this.name = "MarketingScenePolicyError";
  }
}

// Only the host's forPrd() snapshot is admitted. Never scan the entire G1 text:
// raw evidence, A2 reviews, A3 competitors and the desired script can describe
// other products or actions which have not been accepted for this one.
function productFacts(facts: Row): Fact[] {
  const result: Fact[] = [];
  for (const [i, item] of list(facts.stages).entries()) {
    const stage = row(item), verified = row(stage.facts);
    if (stage.stage !== "A1" || verified.stage !== "A1" || verified.status !== "source_bound") continue;
    for (const [j, entry] of list(verified.claims).entries()) {
      const claim = row(entry);
      const { claimId, pointer, quote, quoteStart, quoteEnd, sourceId } = claim;
      if (claim.stage !== "A1" || claim.status !== "source-bound" || typeof claimId !== "string" || !/^CL-[a-f0-9]{24}$/u.test(claimId)
        || typeof pointer !== "string" || !/^\/identity\/(?:category|name|specs\/[^/]+|official_selling_points\/\d+\/point)$/u.test(pointer)
        || !text(sourceId) || typeof quote !== "string" || !quote.trim() || typeof quoteStart !== "number"
        || !Number.isSafeInteger(quoteStart) || quoteStart < 0 || quoteEnd !== quoteStart + quote.length || !text(claim.value)) continue;
      result.push({ field: "facts.stages[" + i + "].facts.claims[" + j + "]", pointer, claimId, quoteStart,
        quoteEnd: quoteStart + quote.length, value: text(claim.value) });
    }
  }
  return result;
}

function instructions(g1: Row): Instruction[] {
  const result: Instruction[] = [];
  const add = (field: string, value: unknown) => {
    for (const part of Array.isArray(value) ? value : [value]) {
      for (const clause of text(part).split(/[。；;！!\n,]/u)) {
        if (clause.trim()) result.push({ field, clause: clause.replace(/^客户原文限制[:：]/u, "").trim() });
      }
    }
  };
  list(row(g1.facts).restrictions).forEach((item, i) => add("facts.restrictions[" + i + "]", item));
  add("requestedIntent", g1.requestedIntent);
  const brief = row(g1.requestedMetadata).brief;
  if (typeof brief === "string") add("requestedMetadata.brief", brief);
  for (const key of ["requirements", "specialRequirements", "description", "scene", "location", "visualStyle", "voice", "dialogue"]) {
    add("requestedMetadata.brief." + key, row(brief)[key]);
  }
  return result;
}

const foodCategory = /(?:食品|食材|食用农产品|肉制品|生鲜肉|禽畜肉|畜禽肉|[牛羊猪鸡鸭鹅鱼兔]肉|水产品|海鲜|乳制品|奶制品|零食|糕点|水果|蔬菜|茶叶|饮料|饮品|粮油|调味品|酒类|牛奶|果汁|咖啡|面包|饼干|food|beverages?|meat|dairy|seafood|snacks?)(?:类|制品)?$/iu;
const livestock = /畜禽|禽畜|畜牧|家禽|家畜|活禽|牛|羊|猪|鸡|鸭|鹅|兔/u;
const meatTrait = /肉用|肉质|产肉|出肉率|屠宰率|肉品|瘦肉率/u;
const nonFood = /非食|不可食用|宠物|饲料|设备|用具|工具|机械|包装|器具|机器|电器|软件|玩具|模型|用品|器械|化妆品|护肤|种子|幼苗|食品级|pet food|non[- ]food/iu;

function foodBasis(facts: Fact[]): Fact | undefined {
  const category = facts.find(fact => fact.pointer === "/identity/category");
  if (category && nonFood.test(category.value)) return;
  if (category && foodCategory.test(category.value)) return category;
  // A live animal alone does not establish an edible product. Require a
  // source-bound trait of meat production in addition to livestock identity.
  const identity = facts.filter(fact => ["/identity/category", "/identity/name"].includes(fact.pointer));
  if (identity.some(fact => livestock.test(fact.value) && !nonFood.test(fact.value))) {
    return facts.find(fact => meatTrait.test(fact.value) && !/非肉用|不作肉用|不适合肉用/u.test(fact.value)
      || /^\/identity\/specs\/(?:肉质|肉用性能|产肉性能|肉品特征|出肉率|瘦肉率)/u.test(fact.pointer));
  }
}

// A category, a taste adjective or an unclaimed sentence in the source is
// insufficient. Keep serving and preparation distinct when a ban covers only one.
const methods = [
  { action: /清蒸|蒸熟|蒸煮|炖煮|炖汤|煲汤|红烧|烧烤|烤制|煮熟|煎制|煸炒|爆炒|清炒|涮煮|烹调后|烹饪后|熟制后|加热后|\b(?:grill|steam|boil|roast|simmer|bake)(?:ed|ing)?\b/iu,
    ban: /烹饪|烹调|烹制|熟制|做菜|加工过程/u },
  { action: /即食|生食|试吃|品尝|咬开|咬一口|第一口|直接食用|直接饮用|开瓶即饮|开盖即饮|(?:可|宜|后|供|供人|建议|适合)食用|\b(?:ready to eat|serve chilled|eat directly)\b/iu,
    ban: /食用|饮用|进食|品尝|试吃|入口/u },
  { action: /切开|切片|切块|拉丝|冒热气|倒出|倒入杯|冲泡|冲调|泡饮|\b(?:slice|pour|brew)\b/iu,
    ban: /制备|备餐/u },
];
const disallow = /^(?:请|全片|全程|本片|一律|均|都)*(?:禁止|严禁|不得|不许|不准|不能|不要|不展示|不拍摄|不拍|不使用|不采用|不出现)(?!不)(?:展示|拍摄|拍|出现|有|任何|一切|使用(?!场景|演示|镜头)|安排|设计|加入|增加|呈现)*/u;
const uncertain = /禁止|严禁|不得|不能|不要|不可|不宜|不适|不建议|不支持|避免|未(?:知|经|核实|确认|提供|验证)|无(?:法|依据|证据)|没有(?:证据|依据)|待核|不详|仅供参考|\b(?:not|never|avoid|no)\b/iu;

function checkFood(g1: Row, policy: ScenePolicy, request: Instruction[]): string[] {
  const min = policy.ratios.usage?.min;
  if (!min || !/食品类必须有食欲瞬间/u.test(policy.prompt.visualReview)) return [];
  const claims = productFacts(row(g1.facts));
  const basis = foodBasis(claims);
  if (!basis) return claims.some(fact => fact.pointer === "/identity/category") ? []
    : ["T5_FOOD_CATEGORY 未从 G1 A1 确认食品品类。若涉及食品，须逐镜核对使用动作及食欲瞬间的来源。"];

  const bans = request.filter(item => disallow.test(item.clause) && !/若|如果|除非|仅限|片头|开场|片尾|本镜|第.{1,5}镜|虚构|编造|无依据|未核实/u.test(item.clause));
  const blanket = bans.find(item => /^(?:使用场景|使用演示|任何使用|食欲瞬间|食欲镜头|使用镜头)/u.test(item.clause.replace(disallow, "")));
  const usable = claims.filter(fact => /^\/identity\/(?:specs|official_selling_points)\//u.test(fact.pointer));
  let restricted = blanket;
  if (!blanket) {
    for (const fact of usable) {
      for (const part of fact.value.split(/[。；;,\n]/u)) {
        if (uncertain.test(part)) continue;
        for (const method of methods) {
          const action = method.action.exec(part)?.[0];
          if (!action) continue;
          const ban = bans.find(item => method.ban.test(item.clause) || item.clause.includes(action));
          if (!ban) return [];
          restricted = ban;
        }
      }
    }
  }
  // Only bounded evidence coordinates leave the accepted G1. Do not expose
  // actor names, URLs, untrusted spec keys, quotes, raw requests or archive paths.
  const location = basis.field + " " + basis.claimId + " 引文[" + basis.quoteStart + "," + basis.quoteEnd + ")";
  const conflict = restricted ? restricted.field + " 限制了所需动作" : "未找到可用的食用、制备或上桌动作事实";
  throw new MarketingScenePolicyError([
    "T5_FOOD_USAGE G1 A1 " + location + "。T5 要求 usage≥" + Number((min * 100).toFixed(3)) + "% 和食品食欲瞬间。" + conflict
      + "。请补充有来源的具体动作并重审 G1，或由客户明确选择其他适用片型。改用 T1 前须核对正式空间及口播服装。",
  ]);
}

// T1 uses the visual part of the accepted brief. A spoken line, an actor's
// wardrobe or an arbitrary key in a legacy style object cannot supply a set.
type Visual = Instruction & { limited: boolean; denied: string; positive: string };
const visualBan = /^(?:禁止|禁用|严禁|不得|不许|不准|不能|不要|不允许|不使用|不采用|不出现|不展示|不拍摄?|不用|拒绝|排除)(?!不)(?:出现|使用|采用|展示|拍摄?|呈现|营造|有|任何|一切|:)*/u;
const visualSuffix = /的?(?:镜头|场景|效果|画面|风格|布光|光线|灯光|影调|色调)$/u;
function commercialVisuals(g1: Row, policy: ScenePolicy): Visual[] {
  const result: Visual[] = [];
  const cues = new Set([...Object.values(policy.requiredShotCues ?? {}).flat(),
    ...Object.keys(policy.requiredShotCues ?? {}), ...policy.qualityFloorTerms]);
  const add = (field: string, value: unknown) => {
    const parts = Array.isArray(value) ? value : [value];
    parts.forEach((part, index) => {
      const description = text(part).replace(/(?:旁白|台词|对白|画外音|配音|字幕)\s*:?\s*(?:“[^”]*”|「[^」]*」|"[^"]*")/gu, "");
      for (const sentence of description.split(/[。;!\n]/u)) {
        // Preserve the scope across commas, including "如果…，禁止…".
        const limited = /如果|若|除非|如需|片头|片尾|开场|开头|结尾|局部|本镜|第.{1,6}[镜场秒]|可选|备选|待定|不一定|[?]/u.test(sentence);
        let listing = false;
        for (const clause of sentence.split(/,|(?=但是|而是|但)/u).map(s => s.trim()).filter(Boolean)) {
          if (/^(?:旁白|台词|对白|画外音|服装|服饰|穿着|配音|文案|字幕)/u.test(clause)) {
            listing = false;
            continue;
          }
          const subject = clause.replace(/\s+/gu, "").replace(/^(?:但是|而是|但|请|务必|要求|全片|全程|本片|所有镜头|全部镜头|画面|场景|风格|光线|布光|灯光|都|均|一律|:)+/u, "");
          // Keep a comma-separated list under a ban only for bare policy
          // terms. A fresh verb or a new direction ends the list.
          const denied: string = visualBan.test(subject) ? subject.replace(visualBan, "")
            : listing && cues.has(clause.replace(visualSuffix, "")) ? clause : "";
          listing = !!denied;
          const positive = limited || denied || /不要求|不需要|不建议|不确定|未确认|可不|无需|避免/u.test(clause)
            ? "" : splitShotAssertions(clause.replace(/不得不|不能不/u, "必须")).positive;
          result.push({ field: Array.isArray(value) ? field + "[" + index + "]" : field, clause, limited, denied, positive });
        }
      }
    });
  };
  const raw = row(g1.requestedMetadata).brief, brief = row(raw);
  const path = "requestedMetadata.brief";
  if (typeof raw === "string") add(path, raw);
  const style = text(brief.visualStyle) ? "visualStyle" : text(brief.style) ? "style" : "style.primary";
  add(path + "." + style, style === "style.primary" ? text(row(brief.style).primary) : brief[style]);
  for (const key of ["scene", "location", "requirements", "specialRequirements", "description"]) add(path + "." + key, brief[key]);
  add("requestedIntent", g1.requestedIntent);
  const intent = text(g1.requestedIntent);
  list(row(g1.facts).restrictions).forEach((item, i) => {
    const restriction = text(item).replace(/^客户原文限制:/u, "").trim();
    // customerRestrictionLines extracts the prohibition alone. Never let that
    // fragment turn a conditional or local note in the original into a ban.
    if (restriction && !intent.includes(restriction)) add("facts.restrictions[" + i + "]", restriction);
  });
  return result;
}

/** A group is required, but any one of the policy's alternatives can prove it. */
function excludedCue(visuals: Visual[], group: string, terms: string[]): string | undefined {
  const denied = new Map<string, string>();
  for (const item of visuals) {
    if (item.limited || !item.denied) continue;
    for (const target of item.denied.split(/、|和|与|及|或|[/]/u)) {
      const value = target.replace(visualBan, "").replace(visualSuffix, "");
      if (value === group || group === "正式高级空间" && value === "正式空间") return item.field;
      if (terms.includes(value)) denied.set(value, item.field);
    }
  }
  if (terms.every(term => denied.has(term))) return [...new Set(denied.values())].join("、");
}

function checkCommercial(g1: Row, request: Instruction[], policy: ScenePolicy, cast: BuiltinCharacterResolution): string[] {
  const warnings: string[] = [], errors: string[] = [];
  const spaces = policy.requiredShotCues?.["正式高级空间"];
  const visuals = commercialVisuals(g1, policy);
  if (spaces?.length) {
    const forbidden = excludedCue(visuals, "正式高级空间", spaces);
    const outdoorOnly = visuals.find(item => !item.limited &&
      /^(?:全片|全程|所有镜头|全部镜头)(?:都|均)?(?:只|仅|只能|仅限)(?:拍摄|拍|使用|采用|在)?(?:自然|山野|田野|山地|野外|户外|山林|草原|田间|乡村)(?:外景|自然风光|景色|实景|拍摄)?$/u.test(item.clause));
    const formal = visuals.some(item => spaces.some(term => item.positive.includes(term)));
    const detail = "T1_FORMAL_SPACE 每镜须有正式高级空间依据，例如" + spaces.slice(0, 2).join("、") + "。";
    const conflictField = forbidden ?? (!formal ? outdoorOnly?.field : undefined);
    if (conflictField) {
      errors.push(detail + conflictField + " 限定与此冲突。请明确可用空间或另选片型。");
    } else if (!formal) {
      warnings.push(detail + "请在分镜中核对可用地点，逐镜地点例外不能替代必备空间证据。");
    }
  }

  const light = policy.requiredShotCues?.["明亮通透"];
  if (light?.length) {
    const detail = "T1_BRIGHTNESS 每镜须有明亮通透的用光依据，例如" + light.slice(0, 2).join("、") + "。";
    const forbidden = excludedCue(visuals, "明亮通透", light);
    const conflict = visuals.find(item => {
      const tone = /^(?:全片|全程|本片|画面|灯光|布光|场景|光线|必须|要求|采用|保持|所有镜头|均|都|:)*(昏暗|死黑|过曝|低饱和)(?:度|风格|效果|光线|画面|影调|灯光|色调)*$/u.exec(item.positive);
      return tone && policy.qualityFloorTerms.includes(tone[1]!);
    });
    const conflictField = forbidden ?? conflict?.field;
    if (conflictField) {
      errors.push(detail + conflictField + " 与当前片型的光线要求冲突。请核对用光限制或另选片型。");
    } else if (!visuals.some(item => light.some(term => item.positive.includes(term)))) {
      const concern = visuals.find(item => light.some(term => item.clause.includes(term)) || /低照度|暗调|暗光/u.test(item.clause));
      if (concern) warnings.push(detail + concern.field + " 的范围或可用光线尚不明确，请逐镜核对。");
    }
  }

  const actor = cast.characters[0], speech = cast.speechDirection;
  if (cast.mode === "builtin" && cast.characters.length === 1 && actor?.kind === "authorized-real"
    && typeof actor.activeWardrobeId === "string" && speech.dialogue && policy.formalCostumeEvidence.length) {
    const active = list(actor.wardrobe).map(row).find(item => item.id === actor.activeWardrobeId);
    const clothing = splitShotAssertions([text(active?.name), text(active?.detail)].join("；")).positive;
    if (!policy.formalCostumeEvidence.some(term => clothing.includes(term))) {
      const explicit = request.some(item => /^(?:全片|全程|本片|人物|主角|真人|必须|务必|只用|采用|要求|安排|需要)*(?:出镜口播|对镜口播|面对镜头口播)$/u.test(splitShotAssertions(item.clause).positive));
      const issue = "T1_FORMAL_COSTUME 唯一授权角色的 activeWardrobeId 缺少正式服饰依据。出镜口播须核实相符的授权服装，不得改写造型或用风格词补证。";
      if (active && clothing && (explicit || speech.mode === "required" && !speech.narration)) errors.push(issue);
      else warnings.push(issue + "未指定口播时可按原需求保留非口播方案。");
    }
  }
  if (errors.length) throw new MarketingScenePolicyError(errors);
  return warnings;
}

/** Caller logs non-blocking observations. A hard conflict ends this attempt before G2. */
export function checkMarketingSceneCompatibility(
  accepted: PrdMarketingAuthority, policy: ScenePolicy, cast: BuiltinCharacterResolution,
): string[] {
  if (policy.id !== "commerce-seeding" && policy.id !== "commercial-person") return [];
  const g1 = row(JSON.parse(accepted.g1Artifact.content));
  const request = instructions(g1);
  return policy.id === "commerce-seeding" ? checkFood(g1, policy, request) : checkCommercial(g1, request, policy, cast);
}
