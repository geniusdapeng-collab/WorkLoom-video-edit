import { visualDirection } from "./visual-grounding.js";

/** A negative declaration is not a malformed image path. Keep the native
 *  asset check for every actual reference and for ambiguous field aliases. */
type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => Boolean(v && typeof v === "object" && !Array.isArray(v));

export function noCastNarrative(metadata: unknown): boolean {
  if (!object(metadata) || !object(metadata.pipelineRoute) || metadata.pipelineRoute.kind !== "narrative"
    || !object(metadata.builtinCharacterSelection) || metadata.builtinCharacterSelection.mode !== "none"
    || !Array.isArray(metadata.characters) || metadata.characters.length !== 0) return false;
  const brief = metadata.brief;
  return object(brief) && brief.videoModelId === "happywan" && typeof brief.character === "string"
    && /^(?:none|无|无人|无人物|无角色)$/iu.test(brief.character.trim())
    && (brief.characters === undefined || Array.isArray(brief.characters) && !brief.characters.length);
}

export const negativePortrait = (v: unknown): boolean => typeof v === "string"
  && /^(?:无(?:人物|角色)(?:出场|出镜)[，,](?:(?:本字段)?不适用(?:[，,]无定妆照路径)?|无定妆照)|无定妆照|不适用|无角色|全片无人|NONE|N\/A)[。.]?$/iu.test(v.trim());

export function noCastFormatView(shot: unknown): unknown {
  if (!object(shot) || !negativePortrait(shot.portraits) || !object(shot.fields)
    || !negativePortrait(shot.fields.portraits)) return shot;
  for (const source of [shot, shot.fields]) {
    if (typeof source.character !== "string"
      || !/^(?:本镜|画面|全片)?无(?:任何|人类)?(?:人物|角色)(?:出场|出镜|[，,。；;]|$)/u.test(source.character.trim())) return shot;
    // The native shot normalizer uses the exact string NONE for an empty cast.
    if (source.characterRef && source.characterRef !== "NONE" && !(typeof source.characterRef === "string"
      && /^[^:/\\\n]+:\s*PENDING_GENERATION$/u.test(source.characterRef))) return shot;
    if (source.portraitBindings || source.referenceImageUrls || source.portraitPath) return shot;
  }
  // Only the path-format validator receives this view. The real fields stay
  // present for completeness, semantic review, contract binding and G8.
  return { ...shot, portraits: undefined };
}

const noActor = /^(?:本镜|画面|全片)?无(?:任何|人类)?(?:人物|角色)(?:出场|出镜)(?:[，,。；;]|$)/u;
const noClothes = /^(?:无角色|无人物)(?:出场|出镜)[，,](?:本字段)?不适用[。.]?$/u;
const denial = /无(?:任何|人类)?(?:人物|角色)(?:出场|出镜|入镜)/gu;
const castConflict = /演员|真人|男子|女子|男人|女人|人脸|身穿|身着|人物(?:入镜|出镜|出场)|\b(?:actor|actress|person)\b/iu;
const pending = /^([^:/\\\n;]+):\s*PENDING_GENERATION$/u;

function objectLightingContext(metadata: unknown): boolean {
  if (!noCastNarrative(metadata) || !object(metadata) || !object(metadata.builtinCharacterSelection)
    || metadata.hasPerson === true || metadata.noCharacters === false) return false;
  const selected = metadata.builtinCharacterSelection.characters;
  return selected === undefined || Array.isArray(selected) && selected.length === 0;
}

// _buildMinimalAnchor defaults the species of any prop to "human". Accept
// that generated label only alongside its matching unresolved reference and
// one ID. A person or an actual asset takes precedence over the placeholder.
function pendingAnchor(shot: Row, name: string): boolean {
  const unbound = (value: unknown) => value == null || (Array.isArray(value) ? value.length === 0
    : object(value) && Object.keys(value).length === 0);
  if (!Array.isArray(shot.characters) || shot.characters.length !== 1
    || typeof shot.characters[0] !== "string" || !shot.characters[0].trim()) return false;
  if (object(shot._blueprint) && Array.isArray(shot._blueprint.characters)) {
    const id = shot.characters[0];
    const matches = shot._blueprint.characters.filter(c => object(c) && c.character_id === id);
    const c = matches[0];
    if (matches.length !== 1 || !c || c.name !== name || c.gender || c.species || c.race
      || !unbound(c.portraits) || !unbound(c.portraitPaths) || !unbound(c.visual_anchor?.reference_images)) return false;
  }
  const anchor = shot.characterDescs ?? shot.character;
  return typeof anchor === "string" && anchor.startsWith(name + ": human, ") && !castConflict.test(anchor);
}

function objectShot(fields: Row, shot: Row): boolean {
  if (typeof fields.character !== "string" || !noActor.test(fields.character.trim())
    || typeof fields.costume !== "string" || !noClothes.test(fields.costume.trim())
    || !negativePortrait(fields.portraits)) return false;
  const brightness = fields.bright_constraint ?? fields.brightConstraint;
  const name = typeof shot.characterRef === "string" && pending.exec(shot.characterRef)?.[1];
  const placeholder = !!name && pendingAnchor(shot, name);
  for (const source of [fields, shot, shot.fields]) {
    if (source === undefined) continue;
    if (!object(source)) return false;
    const role = source.character;
    if (role && role !== "NONE" && !(source === shot && placeholder && role === (shot.characterDescs ?? role))
      && (typeof role !== "string" || !noActor.test(role.trim()) || castConflict.test(role.replace(denial, "")))) return false;
    if (source.portraits && !negativePortrait(source.portraits)) return false;
    for (const value of [source.costume, source.makeup]) {
      if (value && (typeof value !== "string" || !noClothes.test(value.trim()))) return false;
    }
    for (const ref of [source.characterRef, source.character_ref]) {
      if (ref && ref !== "NONE" && !(typeof ref === "string" && pending.test(ref))) return false;
    }
    if (source.portraitBindings || source.referenceImageUrls || source.portraitPath
      || source.portrait_bindings || source.reference_image_urls || source.portrait_path
      || source.portraitPaths || source.referenceImages || source._workloomBoundCharacters
      || (source.characters && !(Array.isArray(source.characters) && !source.characters.length)
        && !(source === shot && placeholder))) return false;
    for (const value of [source.bright_constraint, source.brightConstraint]) {
      if (value !== undefined && (typeof value !== "string" || value !== brightness)) return false;
    }
  }
  return true;
}

/** Phase 3 assembles temporary fields before shot.fields necessarily exists.
 * The native refiner receives only the brightness body. Scope the exception
 * to this assembly, keeping native deduplication, closure and length checks. */
function bindObjectLighting(scoped: Row): void {
  const refiner = scoped._contentRefiner, assemble = scoped._assembleStandardPrompt;
  if (!object(refiner) || typeof refiner._normalizeBrightConstraint !== "function" || typeof assemble !== "function") {
    throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 明亮约束精炼器不可用");
  }
  scoped._assembleStandardPrompt = function(this: Row, shot: unknown, fields: unknown, ...rest: unknown[]) {
    const args = [shot, fields, ...rest];
    if (!object(shot) || !object(fields) || !objectShot(fields, shot)) return Reflect.apply(assemble, this, args);
    const receiver = Object.create(this) as Row;
    const local = Object.create(refiner) as Row;
    local._normalizeBrightConstraint = (body: string) => body;
    receiver._contentRefiner = local;
    return Reflect.apply(assemble, receiver, args);
  };
}

/** Phase 3.5. Keep the native check on the actual text. The only
 * inapplicable requirement is a lit face. Unknown diagnostics stay intact. */
export function objectLightingIssues(metadata: unknown, shot: unknown, issues: unknown): unknown {
  if (!objectLightingContext(metadata)) return issues;
  if (!object(shot) || !object(shot.fields) || !objectShot(shot.fields, shot) || !Array.isArray(issues)) return issues;
  return issues.flatMap(issue => {
    // Only waive the shape/length rules for an explicit N/A in a verified
    // empty-cast shot. Missing data and real garments remain reviewable.
    if ((issue?.fieldEn === "costume" || issue?.fieldEn === "makeup" || issue?.fieldEn === "portraits")
      && ["over_length", "under_length", "incomplete"].includes(issue.issueType)
      && /(?:字段不足|字段超长|字数|长度|要素|层次|服装.*覆盖)/u.test(String(issue.description))) return [];
    if (issue?.fieldEn !== "bright_constraint" || issue.fieldCn !== "明亮约束" || issue.issueType !== "incomplete" || issue.severity !== "major"
      || typeof issue.description !== "string") return [issue];
    const missing = /^明亮约束缺少要素：((?:亮度要求、)?(?:可见性、)?)面部明亮$/u.exec(issue.description);
    if (!missing) return [issue];
    if (!missing[1]) return [];
    return [Object.assign(Object.create(Object.getPrototypeOf(issue)), issue, {
      description: "明亮约束缺少要素：" + missing[1].slice(0, -1),
      suggestion: "明亮约束须注明物件或环境的亮度和可见性，保持本镜的光源与明暗关系。",
    })];
  });
}

export function missingObjectBrightness(metadata: unknown, shot: unknown): string | undefined {
  if (!objectLightingContext(metadata) || !object(shot) || !object(shot.fields) || !objectShot(shot.fields, shot)) return;
  const value = shot.fields.bright_constraint ?? shot.fields.brightConstraint;
  if (value === undefined || typeof value === "string" && !value.trim()) return "主体轮廓明亮清晰，阴影保留可见层次。";
}

/** Keep cast-dependent decoration local to the verified production instance.
 * Neither system contributes physical motion or continuity for objects. */
export function castEnhancementOptions(metadata: unknown) {
  return noCastNarrative(metadata) ? { behaviorAnchor: { enabled: false }, microMotion: { enabled: false } } : {};
}

const noPortrait = '固定为"无角色出场，不适用"';
const objectAction = "只写物件或环境的可见变化、受力、轨迹和停顿";
const objectRole = '以"无人物出场，"开头，用50至120字写画面主体的材质、位置及前后状态，不写人名、衣着或人的姿态';

function replaceOnce(text: string, from: string, to: string): string {
  const parts = text.split(from);
  if (parts.length !== 2) throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 原生无人镜头字段模板已变化");
  return parts.join(to);
}

/** Bind the native *input* templates on an isolated fusion receiver. Never
 * rewrite a model reply, a supplied asset, a checkpoint, or gate evidence. */
export function bindNoCastFusion(scoped: Row, metadata: unknown): void {
  if (!noCastNarrative(metadata)) return;
  const brief = (metadata as Row).brief as Row;
  const specs = brief.productionRequirements;
  const ratio = brief.aspectRatio;
  const fixed = object(specs) && specs.resolution === "480p" && specs.frameRate === 24
    && (ratio === "16:9" || ratio === "9:16");
  if (fixed) {
    // The native formatter owns a second, independent default. Bind the
    // private formatter as well so the review text matches the actual fields.
    if (!object(scoped._contentRefiner) || scoped._contentRefiner.constraintTemplate !== "16:9画幅，8K分辨率，24fps，MP4格式") {
      throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 规格模板不可用");
    }
    const refiner = Object.create(scoped._contentRefiner) as Row;
    refiner.constraintTemplate = ratio + "画幅，480p分辨率，24fps，MP4格式";
    scoped._contentRefiner = refiner;
  }
  if (objectLightingContext(metadata)) bindObjectLighting(scoped);
  if (!object(scoped.consistencyChecker) || typeof scoped.consistencyChecker._checkCharacterCostume !== "function") {
    throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 服装校验器不可用");
  }
  const compare = scoped.consistencyChecker._checkCharacterCostume;
  const checker = Object.create(scoped.consistencyChecker) as Row;
  checker._checkCharacterCostume = (fields: unknown, ...args: unknown[]) => {
    // With two explicit negatives there is no garment to repeat inside the
    // object description. The unmodified fields still go to every other check.
    const absent = object(fields) && fields.costume === "无角色出场，不适用"
      && fields.portraits === fields.costume && typeof fields.character === "string"
      && fields.character.startsWith("无人物出场，");
    return Reflect.apply(compare, checker, [absent ? { ...fields, costume: "" } : fields, ...args]);
  };
  scoped.consistencyChecker = checker;
  const bind = (key: string, boundary: string, adapt: (value: string, args: unknown[]) => string) => {
    const native = scoped[key];
    if (typeof native !== "function") throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 缺少原生融合方法 " + key);
    scoped[key] = (...args: unknown[]) => {
      const value = Reflect.apply(native, scoped, args);
      const i = typeof value === "string" ? value.lastIndexOf(boundary) : -1;
      if (i < 0) throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 无法定位原生融合模板 " + key);
      return value.slice(0, i) + adapt(value.slice(i), args);
    };
  };
  bind("_getSystemPrompt", "【25个字段】", text => {
    let out = replaceOnce(text, "9. character: 角色身份/姿态/表情", "9. character: " + objectRole);
    if (fixed) out = replaceOnce(out, "2. baseline: 画质基础(8K/cinematic/photorealistic)",
      "2. baseline: 写实电影摄影质感、纹理和细节。不要复述或另设分辨率");
    out = replaceOnce(out, "10. costume: 服装(颜色/款式/质地/配饰)", "10. costume: " + noPortrait);
    out = replaceOnce(out, "11. makeup: 妆容发型", "11. makeup: " + noPortrait);
    out = replaceOnce(out, "12. action: 具体动作(手势/步伐/视线)", "12. action: " + objectAction);
    out = replaceOnce(out, "14. portraits: 定妆照路径(image://characters/...)", "14. portraits: " + noPortrait);
    return replaceOnce(out, "24. character_constraint: 角色约束(只出现指定角色,禁止分身)",
      "24. character_constraint: 仅出现原场景中的物件，禁止分身、克隆、人物或肢体入画，保持外观与位置一致");
  });
  bind("_buildBatchPrompt", "\n【字段最低字符数 - 硬性要求", text => {
    const start = text.indexOf("【角色服装锁定 - 强制不可修改】");
    const end = text.indexOf("【动作写实锁定 - 强制不可修改】");
    if (start < 0 || end <= start) throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 原生服装模板边界已变化");
    let out = text.slice(0, start) + "【本次无人物】character " + objectRole
      + "。服装、化妆和定妆照不计字数。portraits、costume、makeup 均" + noPortrait
      + "，禁止虚构任何图片路径。\n\n" + text.slice(end);
    out = replaceOnce(out, "示例角色站立讲台前,转身提起道具并示意", "镜内物体受力转动后缓慢停下");
    out = replaceOnce(out, "咬绳→穿引→回绕→收紧→手腕一翻", "松弛→绷直→带动负载→回落");
    out = replaceOnce(out, "手背老年斑与旧茧", "物件独特的磨损和材质");
    out = replaceOnce(out, "主体面部明亮,阴影不死黑", "主体轮廓明亮，阴影细节清晰可见");
    if (fixed) out = replaceOnce(out, "技术参数如8K/MP4/24fps/5600K等除外", "技术参数如480p/MP4/24fps/5600K等除外");
    if (fixed) out = replaceOnce(out, 'constraint 固定为"16:9画幅，4K分辨率，24fps，MP4格式"(竖屏项目为9:16)',
      'constraint 固定为"' + ratio + '画幅，480p分辨率，24fps，MP4格式"');
    return out + "\n" + visualDirection + "\n仅依据原分镜描写动作。用光线、速度与空间变化表现情绪。不得增加人物、姿势或参考图。";
  });
  bind("_buildFillPrompt", "\n## 本次只补齐以下字段", (text, args) => {
    const missing = args[1];
    if (!Array.isArray(missing)) throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 缺失字段清单不合法");
    for (const [field, before, after] of [
      ["portraits", "定妆照引用 image://...", noPortrait], ["character", "角色外貌与姿态", objectRole],
      ["costume", "服装材质款式", noPortrait], ["makeup", "妆造", noPortrait],
      ["action", "≥120字符,肢体动作与走位", "≥120字符," + objectAction],
    ] as const) {
      const prefix = "- " + field + ":string,";
      if (missing.includes(field)) text = replaceOnce(text, prefix + before, prefix + after);
    }
    return text + "\n" + visualDirection;
  });
  // The optional actor rewrite requires visible human micro-expressions
  // and spoken timecodes. It cannot serve an explicitly silent object film.
  // Keep the complete first-pass model work, native checks and all real gates.
  if (!object(scoped._semanticPass)) throw new Error("NARRATIVE_NO_CAST_TEMPLATE_CHANGED: 精炼器不可用");
  const actorPass = Object.create(scoped._semanticPass) as Row;
  actorPass.enabled = false;
  scoped._semanticPass = actorPass;
}
