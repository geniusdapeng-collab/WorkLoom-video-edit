import { dialogueLines, isNoSpeechDeclaration, languageLabel } from "./dialogue-contract.js";

type Row = Record<string, unknown>;
function row(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap(strings) : typeof value === "string" ? [value.trim()] : [];
}

export interface SpeechDirection {
  mode: "silent" | "preferred" | "required";
  language: string;
  /** Permitted performance forms, independent of whether a face is visible. */
  narration: boolean;
  dialogue: boolean;
  instruction: string;
}

function languageOf(brief: Row, request: string): string {
  const value = strings(brief.language)[0] ?? "";
  const names: Record<string, string> = {
    英文: "en", 英语: "en", 中文: "zh", 汉语: "zh", 普通话: "zh", 法语: "fr",
    日语: "ja", 韩语: "ko", 德语: "de", 西班牙语: "es", 葡萄牙语: "pt", 泰语: "th", 越南语: "vi",
    english: "en", chinese: "zh", french: "fr", german: "de", spanish: "es", japanese: "ja",
  };
  const requested = value || /(?:用|使用|以|讲|说|全程|只要|^)\s*(英语|英文|汉语|中文|普通话|法语|日语|韩语|德语|西班牙语|葡萄牙语|泰语|越南语)(?!字幕|标题|字卡|封面)/u.exec(request)?.[1]
    || /\b(english|chinese|french|spanish|german|japanese)\s+(?:dialogue|voiceover|voice-over|narration)\b/iu.exec(request)?.[1];
  if (!requested) return "";
  return names[requested.toLowerCase()] ?? (/^[a-z]{2}(?:[-_][\w-]+)?$/iu.test(requested)
    ? requested.slice(0, 2).toLowerCase() : requested);
}

// Only read the customer brief, never biography, shot examples, generated
// text or the instructions appended by the visual casting adapter.
export function resolveSpeechDirection(brief: unknown, intent = ""): SpeechDirection {
  const b = row(brief), p = row(b.productionRequirements);
  const request = [intent, ...strings(b.requirements), ...strings(b.specialRequirements), ...strings(b.voice),
    ...strings(b.dialogue), ...strings(b.sound)].join("\n");
  const language = languageOf(b, request);
  const clauses = request.split(/[。！？!?\n;；]/u).map(x => x.trim()).filter(Boolean);
  let noVoice = p.speechPolicy === "none" || b.audio === false || p.nativeAudio === false || b.voice === false;
  let noDialogue = b.character === "none" || b.dialogue === false || /全片无人出镜|全片无人物/u.test(request), noNarration = false;
  let requireNarration = false, requireDialogue = false, requireSpeech = false;
  for (const part of clauses) {
    const scoped = /(?:片头|开场|开头|结尾|片尾|最后|前\d+秒|第.{1,5}[镜场秒]|这一镜|本镜|仅此|可选|备选|任选|版本|如需|如果|unless|intro|outro|first shot|last shot)/iu.test(part);
    for (const raw of part.split(/[，,]/u)) {
      const clause = raw.trim();
      if (!clause || /(?:不限制|不限|不禁止|不要求|无需强制|不一定|可以没有|没有提供|未提供|限制$)/u.test(clause)) continue;
      const global = !scoped || /^(?:全片|全程|整部|从头到尾)/u.test(clause);
      const neg = /^(?:请)?(?:全片|全程|整部影片|全段|从头到尾|影片|本片)?(?:均|都)?(?:不要|禁止|不加|不设|不含|不用|不出现|不需要|不添加|不使用|不得有|没有|免|无|零|no\s+|without\s+)(.+)$/iu.exec(clause);
      if (neg) {
        if (!global) continue;
        const items = neg[1]!.split(/、|与|以及|及|或|和|\s+(?:and|or)\s+/iu);
        for (const item of items) {
          const noun = item.trim().replace(/^(?:无|不加|不要|禁止)?(?:有)?(?:任何形式的|任何|可辨识的?|可听见的|额外的|human\s+)?/iu, "");
          if (/^(?:人声|语音|讲话|说话|发声|声音|speech|voices?|spoken words?)$/iu.test(noun)) noVoice = true;
          if (/^(?:对白|台词|对话|口播|人物说话|dialogue|dialog)$/iu.test(noun)) noDialogue = true;
          if (/^(?:旁白|画外音|配音|voice[ -]?over|narration)$/iu.test(noun)) noNarration = true;
        }
        continue;
      }
      if (global && /^(?:请)?(?:全片|全程|本片)?(?:静音|默片|纯音乐|纯环境音|(?:只|仅)(?:要|保留|用|有)?(?:自然)?(?:环境音效?|环境声|现场声|音乐|配乐|音效)|silent film|music only|ambient sound only)$/iu.test(clause)) noVoice = true;
      if (/(?:必须|务必|需要|保留|采用|安排|加上?|使用|配上?|加入|要有|全程|只用|^)(?:有|一段|自然|清晰|可听见的|英文|英语|中文|男声|女声|普通话|的|\s)*(?:旁白|画外音)|\b(?:with|include|use|english)\s+(?:a\s+)?(?:voice[ -]?over|narration)\b/iu.test(clause)) requireNarration = true;
      if (/(?:必须有|保留|安排|要有|加入|使用|全程)(?:角色|人物|英语|英文|中文|自然|的|\s)*(?:对白|对话|口播)|\bwith dialogue\b/iu.test(clause)) requireDialogue = true;
      if (/必须有台词|要有台词|用.{1,8}语介绍|用英文介绍|说出[「“"]|台词[：:]/u.test(clause)) requireSpeech = true;
    }
  }
  if (noVoice || noDialogue && noNarration) return { mode: "silent", language, narration: false, dialogue: false,
    instruction: "全片不添加可辨识人声，无对白、无旁白，逐场 dialogue 为空字符串。按要求保留环境和动作音，关闭原声时不生成声音。" };
  const required = requireSpeech || requireDialogue && !noDialogue || requireNarration && !noNarration;
  const narration = !noNarration && (!requireDialogue || requireNarration || noDialogue);
  const dialogue = !noDialogue && (!requireNarration || requireDialogue || noNarration);
  const instruction = [
    language ? "台词按客户指定语种写成" + languageLabel(language) + "原句。" : "语言按客户指定，其次按受众与场景选择，未指定时沿用创作请求的语言。",
    dialogue ? "人物出镜优先为角色设计推动故事的自然对白或独白，不硬塞台词。" : "无人物对白，不让画面主体开口。",
    narration ? "空镜需要交代背景、信息或情绪时设计简短画外旁白，画外声不新增出镜人物。" : "不加旁白或画外音。",
    required ? "本片必须有符合请求的可听台词，不能用字幕、音效或音乐代替。"
      : "尽可能有台词。只有剧情需要时才全片留白，须在逐场 audioRequirements 写明“剧情留白：”及具体叙事理由，未提供原句不是禁声要求。",
    "逐场把实际说出的原句写入 dialogue，注明说话人、声源与时机，留足时长。尊重明确的局部禁声和指定原句。照片仅供视觉参考，使用非仿声的普通合成音色，禁止模仿本人或把创作内容冒充本人证言。",
  ].join("");
  return { mode: required ? "required" : "preferred", language, narration, dialogue, instruction };
}

function spoken(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(spoken);
  const item = row(value);
  if (item.lines || item.blocks) {
    const lines = spoken(item.lines);
    const content = lines.length ? lines : spoken(item.blocks);
    if (content.length && (item.has_dialogue === false || item.hasDialogue === false)) {
      throw new Error("SPEECH_FIELD_CONFLICT: 分镜声明无台词，但台词行或分句包含原文");
    }
    return content;
  }
  // Native blocks store the utterance under line. Preserve the speaker so
  // a literal spoken “无台词” stays distinct from a production note.
  if (typeof item.line === "string" && item.line.trim()) {
    return typeof item.speaker === "string" && item.speaker.trim()
      ? dialogueLines({ dialogue: { speaker: item.speaker, text: item.line } })
      : spoken(item.line);
  }
  if (isNoSpeechDeclaration(value) || typeof value === "string" && /^(?:无台词|无对白|无旁白|无人声|none|no dialogue|silent|n\/a)[。.!！]?$/iu.test(value.trim())) return [];
  return dialogueLines({ dialogue: value });
}

export function speechLines(value: unknown): string[] {
  const source = row(value), fields = row(source.fields);
  const primary = fields.dialogue ?? source.dialogue;
  const lines = spoken(primary);
  const other = [fields, source].flatMap(part => [part.dialogue, part.dialogueText, part.dialogueBlocks, part.dialogue_blocks,
    part.narration, part.voiceOver, part.voiceover, part.voice_over, part.spoken_dialogue].flatMap(spoken));
  if (primary !== undefined && !lines.length && other.length) {
    throw new Error("SPEECH_FIELD_CONFLICT: 主台词字段为空，但其他声轨字段含已写台词");
  }
  return lines.length ? lines : other;
}

export function approvedStorySilence(prd: unknown): boolean {
  const scenes = row(row(prd).scenePlan).scenes;
  return Array.isArray(scenes) && scenes.length > 0 && scenes.every(scene => {
    const actual = row(scene);
    return !speechLines(actual).length && strings(actual.audioRequirements).some(note => {
      const reason = /剧情留白[：:]\s*([^。；\n]+)/u.exec(note)?.[1]?.trim();
      return reason && reason.length >= 6 && !/未提供|未给|未要求|未授权|无需对白|无需台词|没有台词/u.test(reason);
    });
  });
}

export function assertSpeechPackage(shots: unknown, direction: SpeechDirection, stage: string, allowStorySilence = false): void {
  if (direction.mode === "silent") return; // the stricter existing no-speech guard owns this path
  if (!Array.isArray(shots) || !shots.length) throw new Error("SPEECH_UNVERIFIED: " + stage + " 缺少逐镜台词数据");
  const lines = shots.flatMap(speechLines);
  if (!lines.length && (direction.mode === "required" || !allowStorySilence)) {
    throw new Error("SPEECH_REQUIRED: " + stage + " 未写出可听台词，须回到剧本设计对白、旁白，或提供已审剧情留白依据");
  }
  // Native fusion renders blocks even when the display field has other text.
  // Check their language without duplicating lines in the returned transcript.
  const blocks = shots.flatMap(shot => [row(shot), row(row(shot).fields)].flatMap(part =>
    [part.dialogueBlocks, part.dialogue_blocks, row(part.dialogue).blocks].flatMap(spoken)));
  for (const line of new Set([...lines, ...blocks])) {
    const body = line.replace(/^(?:[^：“”\n]{1,18}[:：]\s*)?/u, "");
    if (direction.language === "en" && /\p{Script=Han}/u.test(body) && !/[a-z]{2,}/iu.test(body)) {
      throw new Error("SPEECH_LANGUAGE_MISMATCH: " + stage + " 英文台词中出现纯中文句子");
    }
    if (direction.language === "zh" && /^[\s\p{P}a-z]+$/iu.test(body) && /\b[a-z]+\s+[a-z]+\b/iu.test(body)) {
      throw new Error("SPEECH_LANGUAGE_MISMATCH: " + stage + " 中文台词中出现全英文句子");
    }
  }
}
