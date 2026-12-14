/**
 * A consistency note is a hypothesis, never a second source for a physical
 * fact. These are risk classes, not a dictionary of species or products.
 * The reviewer still has to judge unflagged morphology and physical motion.
 */
type Row = Record<string, unknown>;
export const visualDirection = [
  "先核对实物与拍摄尺度，再谈质感。分清主体、部位、材质、数量和可见大小，用轮廓、遮挡、反射、透光或受力变化表现质感。",
  "只有原始要求、可信参考或可核实的常识能支撑物体特征。场景假设、技能示例和前镜文字不能互相作证。",
  "没有依据不添表面附着物、器官、微观结构、磨损或机械零件。不把比喻拍成实体，不把微观组织放大到普通镜头。",
  "按真实比例和运动因果写起幅、过程、落幅。跨镜延续同一物件的数量、材质、轮廓和连接关系。环境变化须有过渡依据。",
].join("");

export const visualReview = "独立核验每个主要实体和具体部位。先按题材、拍摄距离与输出分辨率判断真实可见的轮廓、表面覆盖物、结构、数量、连接、受力和运动，再对照实际稿件。"
  + "创作稿、前镜、重复次数、导演名和一致性字段均不能证明事实。将拟态与比喻实体化、凭空增加物体特征、尺度不合理或未交代变化原因均须拒绝，指出字段、矛盾和可见的替代动作。保留客户明确指定的造型和非写实世界规则。";

const visualFields = new Set(["scene", "character", "props", "action", "timeline", "camera_movement", "baseline",
  "consistency", "lighting", "depth_of_field", "composition", "director_instruction", "color_palette",
  "bright_constraint", "character_constraint", "transition", "mood", "description", "purpose", "appearance"]);
const risks = [
  ["surface", /(?:细密|细小|密集|细|长|短|软)?(?:绒毛(?:纤维)?|茸毛|绒质|绒面|绒丝|细绒|短毛状突起|毛状附着物|毛茸茸|毛绒绒|毛绒|毛发|茸茸|毫毛|毛刺|柔毛|茸毫|毛状纤维|毛状突起|一层细毛)|\b(?:furry|hairy|fuzzy|downy|velvety|bristles)\b/giu],
  // A surface filament that is made to move or carry liquid is an
  // assertion about geometry. Carbon fibre as a material is not one.
  ["filament", /(?<=(?:边缘|外缘|叶缘|边沿|外壳|表面|尖端|顶端|表层))(?:的|上|布满|覆有|长有|长出|附着着|细小|细密|一层|裸露的)*(?:纤维|(?:一根根)?细丝|细毛|茸丝)(?!板|材料|布|毡|素|复合)/gu],
  ["scale", /(?:纳米|微米)(?:级)?(?:孔隙|结构|凸起|突起|颗粒|晶体|纤维)|细胞壁|细胞核|分子结构|原子排列|纳米纹理|单个分子|微观细胞|微观晶格|\b(?:nanostructures?|cell walls?|molecules?)\b/giu],
  ["anatomy", /(?:长出|生出|长满|密布|布满|覆盖|覆满|覆有|附着|露出|可见|带有|生有)(?:一层|细密的?|致密的?|一排)?(?:鳞片|羽毛|羽翼|触须|毛孔|汗毛|尖刺|倒刺|气孔|肉刺|尖牙|爪子)/gu],
  ["damage", /(?:凭空|莫名|无故|突然)(?:多出|出现|增添|冒出|添上|长出)(?:[一二两三四五六七八九十几数0-9]+[大片排条处层组道]|密密麻麻的?)?(?:划痕|裂纹|裂口|锈斑|污渍|磨损|凹痕|裂缝)/gu],
  ["assembly", /(?:(?:凭空|额外|突然|莫名|无故)(?:出现|多出|长出|冒出|增加)?|多出|长出|自行生出|长满|布满)(?:[一二两三四五六七八九十几数0-9]+[套个只对枚根条片层组排颗块扇])?(?:齿轮|铆钉|天线|接口|螺丝|支架|底座|轮子|指针|镜头模组|翅膀|鳍|四肢)/gu],
] as const;
const negation = /(?:没有|不带|无(?!穷|边|人|数|风|光|缝|比|限|声|尽|垠|法)|看不到|不可见|不要|绝非|禁止|不得|不应|避免|去掉|不能|不出现|并非|不长|不含|\b(?:no|not|without|avoid)\b)[^，,。；;但]{0,10}$/iu;
// A negative may govern a list, but not a later affirmative predicate.
function negated(prefix: string) {
  const predicate = prefix.split(/(?:同时|却|并且|并|而|又|但|仍然|仍|以及)(?=(?:在.{1,8})?(?:布满|覆|带有|有|长出|可见|生有|露出|出现|附着|密布|呈现|清晰|多出))|(?:而且|但是|然而|而是)|\b(?:but|yet)\b/iu).at(-1)!;
  return negation.test(predicate);
}
const negativeTail = /^(?:不可见|不能看见|并不可见|完全不可见|绝不能有|不应出现|不予表现|没有|不存在|并不存在|不能出现|不得出现|均不入镜|不入镜|为零)/u;
const string = (v: unknown) => typeof v === "string" ? v.trim() : "";
const obj = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};

export type MaterialClaim = { field: string; kind: string; evidence: string; trait: string; reason: string };
const split = (text: string) => text.split(/[。！？；;\n]|但是|而是|然而|但|\bbut\b/iu).map(x => x.trim()).filter(Boolean);

// Source facts may authorize a depiction, not a trade claim. Never inherit an
// exemption from a generated field, neighboring shot, negative list or prompt.
function authority(brief: Row): string[] {
  return [brief.description, brief.requirements].flatMap(value => split(string(value)));
}
// Bind a trait to the nearest carrier in its own assertion, not just a
// word elsewhere in a prompt. An explicit fantasy design remains possible.
function carriers(left: string, right: string): string[] {
  // Keep the whole noun and qualifiers. A red vase does not license a blue
  // vase by sharing its last two characters. Never license by an adjective.
  const before = left.split(/[，,、；;。:：]|的(?=[^的]+$)|(?:指定|设计|表现|要求|拍摄|呈现|一[件只个盏片株段座条])/u).at(-1)!
    .replace(/(?:表面|带有|长有|覆盖|带|有|为|是|呈|着|一层|细密|长出|布满|密布)+$/u, "").trim();
  const after = right.match(/^(?:的|制成的)([\p{Script=Han}]{2,10})/u)?.[1] || "";
  const english = right.match(/^\s+([a-z]+(?:\s+[a-z]+)?)/iu)?.[1]?.toLowerCase() ?? "";
  return [before, after, english].filter(x => x.length >= 2 && x.length <= 14
    && !/清晰|可见|微动|细节|密布|轻颤|随风|丰富|白色|微小|黑色|绿色/u.test(x) && !/^(?:a|the|an|its|and|with|surface)$/iu.test(x));
}
function licensed(left: string, right: string, token: string, sources: string[]): boolean {
  const targets = carriers(left.replace(/的$/u, ""), right);
  if (!targets.length) return false;
  return sources.some(s => s.split(/[，,、]/u).some(part => {
    const i = part.indexOf(token);
    if (i < 0 || negated(part.slice(0, i)) || negativeTail.test(part.slice(i + token.length))) return false;
    const authorized = carriers(part.slice(0, i).replace(/的$/u, ""), part.slice(i + token.length));
    return targets.some(c => authorized.includes(c));
  }));
}
function ordinaryCover(kind: string, left: string, right: string, trait: string) {
  // Immediate grammatical relation only. "Cat walks past a furry cup"
  // must not validate a property of the cup.
  const near = left.split(/[，,、；;。:：]/u).at(-1)!.trim();
  if (kind === "filament") {
    return /(?:织物|棉布|毛巾|毛毯|地毯|绳索|麻绳|布料|丝绸|纸张|线团|羊毛|木材|毛衣|毛线|衣袖|衣料|布匹)的?(?:边缘|外缘|边沿|表面|表层|尖端|顶端)$/u.test(near);
  }
  if (kind === "anatomy") return /(?:鸟|鹰|鹤|雀|鸡|鸭|鹅|鸽)(?:的?(?:身上|身|背上|翅膀|头顶))?$/u.test(near) && trait.endsWith("羽毛")
    || /(?:鱼|蛇|蜥蜴)(?:的?(?:身上|身|背上|尾部|尾巴))?$/u.test(near) && trait.endsWith("鳞片");
  if (kind !== "surface") return false;
  return /(?:猫|犬|狗|兔|松鼠|狐狸|熊|羊|幼崽|毛皮|皮草|羊毛|毛毯|绒布|毛衣|毛绒玩具|毛巾|丝绒|天鹅绒|地毯|衣物|衣料|织物|外套)(?:的?(?:身上|身|背上|背部|耳朵|耳尖|尾巴|表面)上?)?(?:覆盖着|覆盖|的|有|长着|一层|细密的?)*$/u.test(near)
    || /^(?:的)?(?:小猫|小狗|小兔|松鼠|毛衣|玩具|布料|毛毯|毛巾|地毯|沙发|靠垫|外套|织物)/u.test(right)
    || /\b(?:cat|dog|kitten|puppy|rabbit|wool|velvet)(?:'s)?$/iu.test(near)
    || /^\s+(?:kitten|puppy|rabbit|cat|dog|fabric)\b/iu.test(right);
}

/** For review only. Distinct excerpts preserve all implicated fields, including echoes in clocks. */
export function materialClaims(fields: Row, briefValue?: unknown): MaterialClaim[] {
  const sources = authority(obj(briefValue));
  const out: MaterialClaim[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (!visualFields.has(field)) continue;
    for (const clause of split(string(value))) {
      for (const [kind, re] of risks) for (const match of clause.matchAll(re)) {
        const trait = match[0], i = match.index!;
        if (negated(clause.slice(0, i)) || negativeTail.test(clause.slice(i + trait.length))) continue;
        const left = clause.slice(0, i), right = clause.slice(i + trait.length);
        if (ordinaryCover(kind, left, right, trait) || licensed(left, right, trait, sources)) continue;
        const evidence = clause.slice(Math.max(0, i - 22), i + trait.length + 16);
        out.push({ field, kind, trait, evidence, reason: "核对承载物、具体部位与可见尺度。无依据时用真实轮廓、受力或光照变化代替。" });
      }
    }
  }
  return out;
}

// Project only the writer's input. Do not rewrite signed drafts, contracts,
// source excerpts or negations. Retain motion and flag the uncertain property.
export function writingView(fields: Row, brief: Row): Row {
  const result: Row = { ...fields };
  const sources = authority(brief);
  for (const [field, raw] of Object.entries(fields)) {
    if (typeof raw !== "string" || !visualFields.has(field)) continue;
    // Work on individual assertions to avoid erasing a licensed or negative
    // occurrence just because a different subject has the same trait.
    result[field] = raw.replace(/[^。！？；;\n]+/gu, (line) => {
      let text = line;
      for (const [kind, re] of risks) {
        text = text.replace(re, (trait, i: number, current: string) => {
          const left = current.slice(0, i).split(/但是|而是|然而|但|\bbut\b/iu).at(-1)!;
          const right = current.slice(i + trait.length);
          if (negated(left) || negativeTail.test(right) || ordinaryCover(kind, left, right, trait)
            || licensed(left, right, trait, sources)) return trait;
          // An internal sentinel keeps the omission distinguishable from
          // real words in the brief. It is removed before the model sees it.
          return "\u0000";
        });
      }
      if (!text.includes("\u0000")) return text;
      return text.replace(/(?<=清晰|分明|平整)\u0000(?:密布|布满|细密)(?=[，、]|$)/gu, "")
        .replace(/(?<![、，])\u0000(?:细密|密布)(?=[，、]|$)/gu, "轮廓清晰")
        .replace(/\u0000(?=汇聚|凝聚|流动|滑落)/gu, "")
        .replace(/(?:、|，|^)[\u0000](?:随之)?(?:密布|布满|轻颤后静止|轻颤|晃动|抖动)(?=[，、]|$)/gu, "")
        .replace(/\u0000与/gu, "").replace(/(?:(?:并且|并|也|又|却)?(?:带有|带|覆盖|长有|长出|有|呈|布满|密布|附着|覆满|覆有))?\u0000(?=[，、]|$)/gu, "")
        .replace(/\u0000/gu, "轮廓");
    });
  }
  return result;
}

// Compare only explicit, like-for-like facts. Normalize exact counts and
// physical dimensions before comparing, never projected size in the frame.
function comparable(attribute: string, value: string) {
  if (attribute === "数量") {
    const digits: Record<string, number> = { 零:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9, 十:10 };
    const n = /^(\d+|[零一二两三四五六七八九十])(?:个|件|盏|座|块|颗|只|艘|扇|片|辆|条|根)?$/u.exec(value)?.[1];
    if (n) return String(digits[n] ?? Number(n));
  }
  if (/^(?:直径|厚度|长度|宽度|高度)$/u.test(attribute)) {
    const measure = /^(\d+(?:\.\d+)?)(厘米|毫米|米|cm|mm|m)$/iu.exec(value);
    if (!measure) return null;
    const unit = measure[2]!.toLowerCase();
    const factor = unit === "米" || unit === "m" ? 1000 : unit === "厘米" || unit === "cm" ? 10 : 1;
    return (Number(measure[1]) * factor).toFixed(6) + "mm";
  }
  return value;
}

export function inspectContinuity(shots: readonly Row[], briefValue?: unknown) {
  const brief = obj(briefValue);
  const errors: { shotId: string; field: string; code: string; detail: string }[] = [];
  // Explicit named locks work for arbitrary subjects. Never carry screen
  // coordinates or a free-standing adjective from one object to another.
  const anchors = new Map<string, { value: string; shotId: string }>();
  const pattern = /(?:^|[，、,；;。\n])\s*(?:同一[只个件艘座片辆盏]?|原来的|该)?([\p{Script=Han}A-Za-z0-9_-]{1,14}?)的?(材质|底座形状|轮廓|外形|形状|颜色|数量|连接方式|风向|光向|直径|厚度|长度|宽度|高度)(?:始终|保持|固定)?(?:为|是|[:：])([\p{Script=Han}A-Za-z0-9_.-]{1,14})(?=$|[，、,；;。\n])/gu;
  const visit = (text: string, shotId: string, field: string) => {
    for (const m of text.matchAll(pattern)) {
      const key = m[1] + "/" + m[2], value = m[3]!;
      if (/^(?:禁止|不是|不应|不可|无|没有|画面|屏幕|镜头|机位|摄影机|取景|构图)|变成|改为|切换/u.test(m[1]! + value)
          || comparable(m[2]!, value) === null) continue;
      const previous = anchors.get(key);
      if (previous && comparable(m[2]!, value) !== comparable(m[2]!, previous.value)) errors.push({ shotId, field, code: "PHYSICAL_ANCHOR_DRIFT",
        detail: key + " 与 " + previous.shotId + " 冲突，" + previous.value + " → " + value });
      else if (!previous) anchors.set(key, { value, shotId });
    }
  };
  visit([string(brief.description), string(brief.requirements)].join("\n"), "brief", "requirements");
  for (const shot of shots) {
    const f = obj(shot.fields), id = String(shot.shotId);
    for (const key of ["consistency", "character", "scene", "props", "action", "timeline"]) visit(string(f[key]), id, key);
    for (const [key, expression] of [["风向", /风(?:向)?(?:始终|持续|保持)?(?:自|从|由)(左|右)(?:向|到|往|至)(左|右)/gu],
      ["主光", /(?:主光|阳光|晨光|日光)(?:始终|保持)?(?:自|从|由)(左|右)(?:上|下|方|侧|上方|侧方)?(?:照|射|来|斜|穿)/gu]] as const) {
      const lock = [...string(brief.requirements).matchAll(expression)].filter(m => !negation.test(string(brief.requirements).slice(0, m.index)));
      if (lock.length !== 1) continue;
      for (const field of ["scene", "action", "lighting", "consistency", "timeline"]) {
        const v = string(f[field]);
        for (const m of v.matchAll(expression)) if (m[1] !== lock[0]![1] && !negation.test(v.slice(0, m.index)))
          errors.push({ shotId: id, field, code: "PHYSICAL_DIRECTION_DRIFT", detail: key + " 与原始要求相反，请核实运镜和方位" });
      }
    }
  }
  return errors;
}
