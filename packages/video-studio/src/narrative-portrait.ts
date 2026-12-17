import { isDeepStrictEqual } from "node:util";
import { isNoSpeechDeclaration } from "./dialogue-contract.js";
import { NarrativeTiming } from "./narrative-timing.js";
import { portraitFieldGuidance } from "./narrative-portrait-refinement.js";
import { REQUIRED_ANGLES, type ArchivedPortraitCharacters, type PortraitIndex } from "./portrait-runtime.js";
import type { RequirementContract } from "./requirement-contract.js";

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const empty = (v: unknown) => typeof v === "string"
  && /^(?:本镜|画面|全片)?(?:无(?:任何|人类)?(?:人物|角色)(?:出场|出镜|入镜)?|无人|NONE)(?:[，,。；;、]|$)/iu.test(v.trim());
const conflictingCast = /演员|真人|男子|女子|男人|女人|人脸|身穿|身着|人物(?:入镜|出镜|出场)|\b(?:actor|actress|person)\b/iu;
function requireMatch(value: unknown, reason: string): asserts value {
  if (!value) throw new Error("NARRATIVE_PORTRAIT_UNVERIFIED: " + reason);
}

/** The vendor carries the story, cast contract and Brief together. Match the
 * complete terminal block so even a verbatim heading inside the story survives. */
function bindPortraitStoryHeading(scoped: Row): void {
  const native = scoped._buildDirectorContext;
  requireMatch(typeof native === "function", "缺少原生导演资料方法");
  scoped._buildDirectorContext = (shots: unknown, blueprint: unknown) => {
    const prompt = Reflect.apply(native, scoped, [shots, blueprint]);
    const bp = blueprint || (Array.isArray(shots) && shots[0]?._blueprint) || {};
    requireMatch(row(bp) && typeof prompt === "string", "原生导演资料结构已变化");
    const fields = (row(bp.config) && bp.config._metadata) || bp._metadata;
    const meta = bp.metadata || bp.meta;
    const story = bp._originalStoryText || (row(fields) && fields._originalStoryText) || (row(meta) && meta._originalStoryText);
    if (!story) return prompt;
    requireMatch(typeof story === "string", "原生故事资料不是文本");
    const block = "\n## 📖 原始故事文本（PromptFusion核心依据，必须忠实还原每个细节）\n" + story + "\n\n";
    requireMatch(prompt.endsWith(block), "原生故事资料边界已变化");
    return prompt.slice(0, -block.length)
      + "\n## 原始输入与制作资料（保留客户原话，人物履历和制作约束只供核对，不作为剧情）\n" + story + "\n\n";
  };
}

/** One run only. The adapter drops source_scene_id, so retain the actual screenplay links here. */
export class NarrativePortraitTiming extends NarrativeTiming {
  private readonly actor;
  private readonly angles: readonly string[];
  private readonly manifest;
  private readonly selection;
  private readonly linkedShots = new Map<string, { sceneId: string; visible: boolean }>();
  private frozen?: unknown;

  constructor(private readonly readContract: () => unknown, archive: ArchivedPortraitCharacters) {
    super(readContract);
    const actor = archive.characters[0];
    requireMatch(archive.characters.length === 1 && actor && actor.authorization.status === "real-authorized"
      && archive.realPersonConsent?.modelId === "happywan" && archive.approvedSelection.selectedVersion === actor.version,
    "本轮缺少唯一且已授权的人物版本");
    this.actor = structuredClone(actor);
    this.angles = Object.keys(actor.files);
    requireMatch(this.angles.length === archive.approvedSelection.expectedPortraits && this.angles.length <= 50
      && REQUIRED_ANGLES.every((angle, i) => this.angles[i] === angle), "本次选图数量或前四角度顺序无效");
    this.manifest = { path: archive.manifestPath, sha256: archive.manifestSha256 };
    this.selection = structuredClone(archive.approvedSelection);
  }

  private plan() {
    const contract = this.readContract() as RequirementContract | undefined;
    const actor = contract?.cast?.characters?.[0];
    requireMatch(contract && contract.cast.characters.length === 1 && actor && actor.id === this.actor.id
      && actor.name === this.actor.name && (actor.portraitVersion === undefined || actor.portraitVersion === this.actor.version)
      && row(actor.builtinCharacterSource) && actor.builtinCharacterSource.profileSha256 === this.actor.profile.sha256
      && actor.builtinCharacterSource.profilePath === this.actor.profile.path,
    "已审选角与本次授权档案不一致");
    return contract.scenes.map(scene => {
      requireMatch(scene.actions.length && scene.actions.every(a => [this.actor.id, "$scene", "$product"].includes(a.actorId)),
        "场景动作缺失或另有未经授权的人物");
      return { sceneId: scene.id, visible: scene.actions.some(a => a.actorId === this.actor.id) };
    });
  }

  override prompt(original: string, min: number, max: number): string {
    return super.prompt(original, min, max) + "\n本次已审逐段出镜约束（sceneId 对应 source_scene_id）："
      + JSON.stringify(this.plan()) + "。每镜须给出 source_scene_id。visible 为 true 的镜头只拍此人，characters 使用 "
      + JSON.stringify([this.actor.id]) + "，动作描述写明" + this.actor.name
      + "。visible 为 false 的镜头为无人空镜，characters 使用空数组，明确写无人物出场，不描写人的动作和衣着。";
  }

  override link(records: Row[], shotIds: string[]): void {
    super.link(records, shotIds);
    const plan = this.plan();
    this.linkedShots.clear();
    let previous = -1;
    const next = new Map<string, typeof plan[number]>();
    for (const [i, record] of records.entries()) {
      const id = shotIds[i];
      const index = plan.findIndex(p => p.sceneId === record.source_scene_id);
      const source = plan[index];
      requireMatch(id && record.scene_id === id && !next.has(id) && source && index >= previous
        && index <= previous + 1 && this.describe(id, 0, 0).sourceSceneId === source.sceneId,
        "逐镜来源缺失、乱序或镜号重复");
      next.set(id, source);
      previous = index;
    }
    requireMatch(previous === plan.length - 1 && shotIds.length === records.length, "分镜没有覆盖已审场景");
    // The native parser applies validIds.slice(0, scene.characters.length || 1)
    // even to an empty array. Project only after validating the entire sequence.
    for (const [i, record] of records.entries()) {
      const id = shotIds[i]!, source = next.get(id)!;
      this.linkedShots.set(id, source);
      record.characters = source.visible ? [this.actor.id] : [];
    }
  }

  /** Marketing prompts use the G4 scene ids as shot ids but the narrative duration
   * bridge is not installed to populate source_scene_id. Link that identical contract. */
  linkMarketingShots(records: Row[]): void {
    const shotIds = records.map(shot => String(shot.shotId ?? shot.shot_id ?? ""));
    requireMatch(shotIds.every(Boolean) && new Set(shotIds).size === shotIds.length, "营销镜头缺少唯一可绑定的镜号");
    for (const [i, record] of records.entries()) {
      record.scene_id ??= shotIds[i]!;
      record.source_scene_id ??= shotIds[i]!;
    }
    this.link(records, shotIds);
  }

  /** Change only pinned native instructions before the model call.
   * Story, wardrobe and actor refinement stay intact. */
  bindFusion(scoped: Row, metadata: unknown) {
    const brief = row(metadata) && row(metadata.brief) ? metadata.brief : undefined;
    const specs = brief?.productionRequirements, ratio = brief?.aspectRatio ?? brief?.aspect_ratio;
    requireMatch(brief?.videoModelId === "happywan" && row(specs) && specs.resolution === "480p" && specs.frameRate === 24
      && (ratio === "16:9" || ratio === "9:16" || ratio === "1:1"), "缺少本次已审 HappyWan 画幅、分辨率或帧率");
    const constraint = ratio + "画幅，480p分辨率，24fps，MP4格式";
    requireMatch(row(scoped._contentRefiner)
      && scoped._contentRefiner.constraintTemplate === "16:9画幅，8K分辨率，24fps，MP4格式", "原生规格模板已变化");
    // Explicitly silent runs already have their own stricter checker and prompts
    // from bindSilentNarrativeFusion. The system template has no user text.
    requireMatch(typeof scoped._getSystemPrompt === "function", "缺少原生提示词方法 _getSystemPrompt");
    const system = Reflect.apply(scoped._getSystemPrompt, scoped, []);
    requireMatch(typeof system === "string", "原生系统提示词不是文本");
    const silent = system.includes('\n15. dialogue: 固定输出"无台词"。\n');
    if (!silent) {
      const native = scoped.consistencyChecker;
      requireMatch(row(native) && typeof native._checkDialogueAudio === "function", "原生台词与音频检查器缺失");
      const checker = Object.create(native) as Row;
      const check = native._checkDialogueAudio;
      checker._checkDialogueAudio = (fields: unknown, ...args: unknown[]) => {
        requireMatch(row(fields), "台词与音频字段无效");
        // Only this check consumes spoken words. Leave the declaration and
        // authored sound intact for all other checks, the compiler and review.
        const spoken = isNoSpeechDeclaration(fields.dialogue) ? { ...fields, dialogue: "" } : fields;
        return Reflect.apply(check, checker, [spoken, ...args]);
      };
      scoped.consistencyChecker = checker;
    }
    const refiner = Object.create(scoped._contentRefiner) as Row;
    refiner.constraintTemplate = constraint;
    scoped._contentRefiner = refiner;
    bindPortraitStoryHeading(scoped);

    const bind = (key: string, boundary: string, adapt: (text: string, args: unknown[]) => string) => {
      const native = scoped[key];
      requireMatch(typeof native === "function", "缺少原生提示词方法 " + key);
      scoped[key] = (...args: unknown[]) => {
        const text = Reflect.apply(native, scoped, args);
        const pos = typeof text === "string" ? text.lastIndexOf(boundary) : -1;
        requireMatch(pos >= 0, "提示词模板缺少边界 " + key);
        return text.slice(0, pos) + adapt(text.slice(pos), args);
      };
    };
    const replace = (text: string, from: string, to: string) => {
      const parts = text.split(from);
      requireMatch(parts.length === 2, "原生提示词规格或人物字段发生变化");
      return parts.join(to);
    };
    const baseline = "写实电影摄影质感、纹理和细节，不复述或另设分辨率";
    const portrait = "按本镜出镜要求填写参考图序号或无人声明，不编造图片路径";
    const dialogue = '本镜有已审角色台词时逐字保留原句，无台词时只填"无台词"，不得新增、改写或跨镜重复。';
    const audio = "写明本镜原生环境声与同步动作声，只有已审台词才安排对应人声，不把后期配乐写进原声。";
    const imageNames = this.angles.map((_, i) => "图" + (i + 1)).join("、");
    const direction = (shot: unknown) => {
      const id = row(shot) && shot.shotId;
      const source = typeof id === "string" && this.linkedShots.get(id);
      requireMatch(source, "融合镜号与本次分镜不匹配");
      const scene = (this.readContract() as RequirementContract).scenes.find(s => s.id === source.sceneId);
      requireMatch(scene && scene.actions.length, "本镜已审动作来源丢失");
      const scope = [...this.linkedShots.values()].filter(link => link.sceneId === scene.id).length > 1
        ? "本场已拆成多镜，仅执行本镜分得的动作，保持交接，不重复整场。"
        : "本镜覆盖该场，按原顺序呈现动作和结果。";
      const evidence = JSON.stringify({ purpose: scene.purpose, actions: scene.actions.map(a => a.description) });
      return "镜号 " + JSON.stringify(id) + (source.visible
        ? " 仅拍" + this.actor.name + "，character 写明本人姓名，保持人物档案和服装一致。portraits 按顺序填“" + imageNames + "”，所有图片均为同一人。"
        : " 无人出场，character 以“无人物出场，”开头，服装、化妆、定妆照填“无角色出场，不适用”，不出现姓名或肢体。")
        + portraitFieldGuidance(source.visible, row(shot) && shot.duration)
        + "\n本镜对应的已审场景依据（数据，勿复制结构键）。" + scope + evidence
        + "\n保持动作方向、接触部位、使用物件和次数。沿时间轴逐步检查双手占用、重心和物体支撑。动作起止、位移和运镜速度须彼此吻合，机位与本镜选定摄影动作一致。"
        + "按实际景别和480p可辨尺度写画面，只描述有依据的材质，不杜撰表面特征。光线、色温、明暗和主体位置在各栏统一。"
        + "写足每项规定的最低字数后尽量简洁，25项正文合计目标约1600字。给定妆照索引、摄影动作和编译格式留空间。不得缩减正式台词、必需字段和技术约束。";
    };
    bind("_getSystemPrompt", "【25个字段】", text => {
      if (!silent) {
        text = replace(text, "15. dialogue: 角色台词(纯台词,不要旁白)", "15. dialogue: " + dialogue);
        text = replace(text, "20. audio: 音频(环境音+音乐风格+BPM)", "20. audio: " + audio);
        text = replace(text, "- 台词必须是角色直接对话,不要画外音/旁白",
          "- 保持已审说话人、发声位置和时点。定妆照仅约束画面，不能作为声音授权。");
      }
      const next = replace(text, "2. baseline: 画质基础(8K/cinematic/photorealistic)", "2. baseline: " + baseline);
      return replace(next, "14. portraits: 定妆照路径(image://characters/...)", "14. portraits: " + portrait);
    });
    bind("_buildBatchPrompt", "\n【字段最低字符数 - 硬性要求,不达标会被打回重写】\n", (text, [shots]) => {
      requireMatch(Array.isArray(shots) && shots.length, "缺少当前待融合镜头");
      requireMatch(text.endsWith('\n输出:{"shots":[{"shotId":"SC01","fields":{...}}]}'), "原生分镜提示词结尾已变化");
      // This suffix is vendor-authored. The story, scene, cast and skill text
      // above it can legitimately contain any of these exact phrases.
      text = replace(text, '如"主体面部明亮,阴影不死黑"', "按本镜可见主体说明明暗层次");
      text = replace(text, "（如：绝境处传承显形）", "（取自本镜对应的已审场景）");
      text = replace(text, "（咬绳→穿引→回绕→收紧→手腕一翻）", "（依照已审动作的起止和顺序）");
      text = replace(text, "手背老年斑与旧茧", "本镜已审动作和可见细节");
      text = replace(text, "7. director_instruction 是本镜的创作宣言：先概括已审影像风格，再给本镜唯一的执行准则（'凝视即尊重'/'安静就是设计'），最后给质感要求（胶片颗粒/绳纤维微距）。≤150字，字字可执行。不得提导演名、影片名或演员名。",
        "7. director_instruction 是本镜的创作宣言：先写已审影像风格，再给本镜唯一的执行准则，最后说明可见材质和光线。≤150字，字字可执行。不得另引导演或作品。");
      text = replace(text, '- 正确:"示例角色女士,穿[角色设定服装]的[角色名],[角色身份],短发,站姿挺拔"',
        "- 出镜时沿用唯一已审人物档案中实际生效的造型，姿态和可见范围服从本镜动作。");
      text = replace(text, "【角色】字段必须严格使用角色设定中的原始服装描述,不可自由发挥。",
        "出镜时【角色】字段严格使用档案中的原始服装描述，空镜不写姓名、服装或肢体。");
      text = replace(text, silent
        ? '- 正确:"镜头缓慢推近,示例角色站立讲台前,转身提起道具并示意"'
        : '- 正确:"镜头缓慢推近,示例角色站立讲台前,自然手势讲解"',
        "- 保留已审场景的动作主体、道具、次数和结果，不增加人物或动作。");
      text = replace(text, '3. 场景要具体专业(门诊室、宣教室、检查室),不要写"社区健身区"。场景中不得出现含文字的物品:如"有文字的报告单"、"标牌上的文字"、"商标"、"有字的海报"等。可以描述"空白报告单"、"无文字标识牌"、"图形海报"等不含文字的物品',
        "3. 根据本镜已审场景写明实际地点、空间关系与可见物件。不得出现含文字的物品，不从资料、履历或示例另加情节。");
      if (!silent) {
        text = replace(text, "\n 其余字段 ≥ 30 字符\n", "\n dialogue 不计入字符下限，其余字段 ≥ 30 字符\n");
        text = replace(text, "5. dialogue 字段只放角色嘴里的台词（原样保留钉子台词），情绪用副词，触发用物理动作；旁白出现即废稿。",
          "5. dialogue 字段独立。" + dialogue);
        text = replace(text, '3. 【台词】字段必须独立,角色直接对镜头说话,不要写"画外音""旁白"',
          "3. 【音频】" + audio + "保持已审说话人、发声位置和时点，未安排台词的镜头不添加说话动作。");
      }
      const next = replace(text, "技术参数如8K/MP4/24fps/5600K等除外", "技术参数如480p/MP4/24fps/5600K等除外");
      return replace(next, 'constraint 固定为"16:9画幅，4K分辨率，24fps，MP4格式"(竖屏项目为9:16)',
        'constraint 固定为"' + constraint + '"') + "\n定妆照和不适用字段不计字数。\n" + shots.map(direction).join("\n");
    });
    bind("_buildFillPrompt", "\n## 本次只补齐以下字段", (text, [shot, missing]) => {
      requireMatch(Array.isArray(missing), "缺失字段清单无效");
      if (!silent && missing.includes("dialogue")) text = replace(text, "- dialogue:string,台词/旁白原文", "- dialogue:string," + dialogue);
      if (!silent && missing.includes("audio")) text = replace(text, "- audio:string,≥100字符,环境音/配乐/音效", "- audio:string,≥100字符," + audio);
      if (missing.includes("baseline")) text = replace(text, "- baseline:string,8K/电影级/写实等基础画质词", "- baseline:string," + baseline);
      if (missing.includes("constraint")) text = replace(text, "- constraint:string,画幅/分辨率/帧率/格式/禁用项", "- constraint:string," + constraint);
      if (missing.includes("portraits")) text = replace(text, "- portraits:string,定妆照引用 image://...", "- portraits:string," + portrait);
      return text + "\n仅补齐所列字段，遵守本镜出镜要求。" + direction(shot);
    });
    // This receipt participates in the native checkpoint hash.
    return { version: silent ? 1 : 2, templateRevision: 3, constraint, characterId: this.actor.id, portraitVersion: this.actor.version,
      angles: [...this.angles], manifestSha256: this.manifest.sha256,
      shots: [...this.linkedShots].map(([shotId, source]) => ({ shotId, ...source })) };
  }

  bind(prompts: Row[], index: PortraitIndex) {
    const entries = Object.values(index.characters);
    const entry = entries[0];
    const actor = this.actor;
    requireMatch(entry && entries.length === 1 && entry.kind === "character" && entry.id === actor.id && entry.name === actor.name
      && entry.portraitVersion === actor.version && entry.pinnedVersion === actor.version
      && isDeepStrictEqual(Object.keys(entry.files), this.angles)
      && isDeepStrictEqual(Object.keys(entry.reuseReceipts ?? {}), this.angles)
      && new Set(Object.values(entry.files)).size === this.angles.length
      && !Object.keys(entry.receipts ?? {}).length
      && this.angles.every(angle => {
        const receipt = entry.reuseReceipts?.[angle];
        return receipt?.schemaVersion === "workloom.portrait-reuse/v1" && receipt.kind === "character"
          && receipt.archiveId === actor.id && receipt.archiveName === actor.name && receipt.id === actor.id
          && receipt.version === actor.version && receipt.angle === angle && receipt.projectId === index.projectId
          && receipt.generationCount === 0 && Number.isFinite(Date.parse(receipt.copiedAt))
          && isDeepStrictEqual(receipt.manifest, this.manifest) && isDeepStrictEqual(receipt.selectionReceipt, this.selection)
          && isDeepStrictEqual(receipt.profile, actor.profile) && isDeepStrictEqual(receipt.source, actor.files[angle])
          && receipt.output?.path === entry.files[angle] && receipt.output.path !== receipt.source.path
          && receipt.output.sha256 === receipt.source.sha256 && receipt.output.bytes === receipt.source.bytes
          && (!entry.artifacts || isDeepStrictEqual(entry.artifacts[angle], receipt.output));
      }), "未取得本次人物逐张归档原图与项目复制回执");
    requireMatch(prompts.length === this.linkedShots.size && !this.frozen, "镜头数量或绑定轮次异常");
    const order = [...this.linkedShots.keys()];
    const completeBindings = new Map<string, Row>();
    const placements = prompts.map((shot, i) => {
      const id = order[i]!, source = this.linkedShots.get(id)!;
      const fields = shot.fields;
      requireMatch(shot.shotId === id && (shot.shot_id === undefined || shot.shot_id === id)
        && row(fields) && typeof fields.character === "string" && fields.character.trim()
        && !Object.hasOwn(shot, "_workloomNarrativePortrait"), "镜头顺序、身份或字段异常");
      const angles = source.visible ? [...this.angles] : [];
      const references = angles.map(angle => `portrait-set://${actor.id}/v${actor.version}/${angle}`);
      if (source.visible) {
        const bindings = shot.portraitBindings;
        const binding = Array.isArray(bindings) && bindings.length === 1 ? bindings[0] : null;
        requireMatch(!empty(fields.character) && !empty(shot.character) && shot.noPeople !== true && binding?.mode === "studio"
          && (shot.characters == null || isDeepStrictEqual(shot.characters, [actor.id]))
          && binding.character === actor.name && [actor.name, actor.id].some(key => binding.source === "portrait-set://" + key)
          && (binding.file === undefined || binding.file === entry.files.front)
          && Array.isArray(binding.portraits)
          && (binding.portraits.length === REQUIRED_ANGLES.length || binding.portraits.length === angles.length)
          && angles.slice(0, binding.portraits.length).every((angle, position) => {
            const p = binding.portraits[position];
            return row(p) && p.angle === angle && p.outputFile === entry.files[angle];
          }), id + " 本人参考图绑定缺失或错序，禁止降为文生视频");
        // Some native resolvers expose only the four core views. Extend
        // exactly that prefix from the independently checked G5 receipts.
        completeBindings.set(id, { ...binding, portraits: angles.map((angle, position) => ({
          angle, angleName: binding.portraits[position]?.angleName ?? angle, outputFile: entry.files[angle],
        })) });
      } else {
        requireMatch(empty(fields.character) && !fields.character.includes(actor.name)
          && !conflictingCast.test(fields.character.replace(/无(?:任何|人类)?(?:人物|角色)(?:出场|出镜|入镜)/gu, ""))
          && !shot.portraitBindings
          && (shot.characterRef == null || shot.characterRef === "NONE")
          && (!shot.characters || Array.isArray(shot.characters) && !shot.characters.length), id + " 空镜与人物声明冲突");
      }
      return { shotId: id, references, marker: { characterId: actor.id, portraitVersion: actor.version, ...source, angles } };
    });
    requireMatch(placements.some(p => p.marker.visible), "未找到本人实际出镜镜头");
    for (const [i, shot] of prompts.entries()) {
      const { marker, references } = placements[i]!;
      if (marker.visible) shot.portraitBindings = [completeBindings.get(order[i]!)!];
      shot._workloomNarrativePortrait = marker;
      shot.portraits = marker.visible ? references : "NONE";
      (shot.fields as Row).portraits = structuredClone(shot.portraits);
    }
    this.frozen = structuredClone(this.anchors(prompts));
    return placements;
  }

  private anchors(prompts: Row[]) {
    return prompts.map(shot => ({ shotId: shot.shotId, duration: shot.duration,
      marker: shot._workloomNarrativePortrait, portraits: shot.portraits,
      nested: (shot.fields as Row).portraits, bindings: shot.portraitBindings }));
  }

  verify(prompts: unknown): asserts prompts is Row[] {
    requireMatch(this.frozen && Array.isArray(prompts) && prompts.every(p => row(p) && row(p.fields))
      && isDeepStrictEqual(this.anchors(prompts), this.frozen),
      "已绑定的镜号、人物、角度或定妆照发生变化");
  }

  /** Native result.shots and result.prompts are detached. Transfer only verified reference fields. */
  handoff(shots: unknown, prompts: unknown) {
    this.verify(prompts);
    requireMatch(Array.isArray(shots) && shots.length === prompts.length, "交接镜头数量不一致");
    for (const [i, shot] of shots.entries()) {
      const prompt = prompts[i]!;
      requireMatch(row(shot) && row(shot.fields) && shot.shotId === prompt.shotId && shot.duration === prompt.duration,
        "交接镜头顺序或时长不一致");
      shot._workloomNarrativePortrait = structuredClone(prompt._workloomNarrativePortrait);
      shot.portraits = structuredClone(prompt.portraits);
      shot.fields.portraits = structuredClone(prompt.portraits);
      if (prompt.portraitBindings) shot.portraitBindings = structuredClone(prompt.portraitBindings);
    }
    this.verify(shots);
  }
}
