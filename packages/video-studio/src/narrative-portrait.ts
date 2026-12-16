import { isDeepStrictEqual } from "node:util";
import { isNoSpeechDeclaration } from "./dialogue-contract.js";
import { NarrativeTiming } from "./narrative-timing.js";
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

  /** Apply the approved delivery format before the model call. Only the pinned
   * native template suffix may change. Story, wardrobe and actor refinement stay intact. */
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
      return "镜号 " + JSON.stringify(id) + (source.visible
        ? " 仅拍" + this.actor.name + "，character 写明本人姓名，保持人物档案和服装一致。portraits 按顺序填“" + imageNames + "”，所有图片均为同一人。"
        : " 无人出场，character 以“无人物出场，”开头，服装、化妆、定妆照填“无角色出场，不适用”，不出现姓名或肢体。");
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
    bind("_buildBatchPrompt", "\n【字段最低字符数 - 硬性要求", (text, [shots]) => {
      requireMatch(Array.isArray(shots) && shots.length, "缺少当前待融合镜头");
      if (!silent) {
        text = replace(text, "\n 其余字段 ≥ 30 字符\n", "\n dialogue 不计入字符下限，其余字段 ≥ 30 字符\n");
        text = replace(text, "5. dialogue 字段只放角色嘴里的台词（原样保留钉子台词），情绪用副词，触发用物理动作；旁白出现即废稿。",
          "5. dialogue 字段独立。" + dialogue);
        text = replace(text, "示例角色站立讲台前,自然手势讲解", "示例角色站立讲台前,自然抬手示意");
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
    return { version: silent ? 1 : 2, constraint, characterId: this.actor.id, portraitVersion: this.actor.version,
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
