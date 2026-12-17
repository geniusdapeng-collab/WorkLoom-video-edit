type Row = Record<string, unknown>;
function record(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Operate on an unapproved marketing draft, before report generation, native
// snapshot, G6 compilation and review. Never stretch or shorten a spoken line.
function speech(shot: Row, fields: Row) {
  if (!Array.isArray(shot.dialogueBlocks) || shot.dialogueBlocks.length !== 1) return;
  const voice = shot.dialogueBlocks[0];
  if (!record(voice) || voice.type !== "narration" || typeof voice.line !== "string" || !voice.line.trim()
    || voice.line !== shot.dialogueText || typeof fields.dialogue !== "string" || !fields.dialogue.includes(voice.line)
    || typeof voice.timing !== "string") return;
  const match = /^(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)\s*(?:秒|s)$/u.exec(voice.timing);
  if (!match || Number(match[1]) >= Number(match[2])) return;
  const duration = shot.duration;
  if (typeof duration !== "number" || !Number.isSafeInteger(duration) || duration < 2 || duration > 45
    || Number(match[2]) >= duration || !record(shot.timing) || shot.timing.duration !== duration
    || typeof shot.timing.start !== "number" || typeof shot.timing.end !== "number"
    || shot.timing.end - shot.timing.start !== duration) return;
  return { line: voice.line, end: Number(match[2]), duration };
}

function ranges(text: string) {
  return [...text.matchAll(/(?<![\d.:,])(?:T(?:00[:,])?)?(\d{1,2}(?:\.\d+)?)\s*[-–—]\s*(T(?:00[:,])?)?(\d{1,2}(?:\.\d+)?)(?![\d.%％])/gu)];
}

function revise(shot: Row, fields: Row, key: string, edit: (value: string) => string) {
  const prior = fields[key];
  if (typeof prior !== "string") return false;
  const next = edit(prior);
  if (!next.trim() || next === prior) return false;
  fields[key] = next;
  if (typeof shot[key] === "string") shot[key] = edit(shot[key] as string);
  return true;
}

export function alignMarketingNarration(shot: Row): string[] {
  const fields = shot.fields;
  if (!record(fields)) return [];
  const voice = speech(shot, fields);
  if (!voice) return [];
  const { line, end, duration } = voice;
  const edits: string[] = [];
  // Only the final hold can move. Require a continuous relative clock,
  // an explicit post-voice hold and no subsequent range or spoken event.
  const timeline = typeof fields.timeline === "string" ? fields.timeline : "";
  const intervals = ranges(timeline);
  const last = intervals.at(-1);
  const old = Number(last?.[3]);
  const tail = last ? timeline.slice(last.index + last[0].length) : "";
  const hold = last && Number(last[1]) === end && old > end && old !== duration
    && Math.abs(old - duration) <= 1 && intervals.length > 1
    && intervals.every((r, i) => Number(r[1]) === (i ? Number(intervals[i - 1]![3]) : 0)
      && Number(r[1]) < Number(r[3]) && (r[0].startsWith("T") || timeline[r.index + r[0].length] === "秒"))
    && /留白|停顿|定格|落幅|收尾|静止/u.test(tail)
    && !/(?:发声|开始念|读出|旁白进入|[“「"]|T\d+(?:[.:,]\d+)?|\d+秒)/u.test(tail);
  const adjust = (text: string) => {
    if (!hold) return text;
    const matches = ranges(text);
    const r = matches.at(-1);
    if (!r || Number(r[1]) !== end || Number(r[3]) !== old || !r[3]) return text;
    const offset = r.index + r[0].length - r[3].length;
    if (!r[0].startsWith("T") && text[offset + r[3].length] !== "秒") return text;
    const seconds = String(duration).padStart(r[2]?.length === 4 ? 2 : 1, "0") + (r[3].includes(".") ? ".0" : "");
    return text.slice(0, offset) + seconds + text.slice(offset + r[3].length);
  };
  const pause = (text: string) => {
    const r = ranges(text).at(-1);
    if (!r || r.index < text.indexOf(line) + line.length || !text.includes(line)
      || !/^\s*(?:为|是)?(?:句末)?(?:停顿|留白)/u.test(text.slice(r.index + r[0].length))) return text;
    return adjust(text);
  };
  const audio = (text: string) => {
    // Drop only a separate positive backing-score instruction, not a
    // negative, live sound, quote, or an entire unparseable audio field.
    const clean = text.replace(/[；;]\s*(?:极简|暖色|轻柔|舒缓|安静|温暖|加入|加上){0,3}(?:弦乐|钢琴|配乐|背景音乐)铺底(?:低于旁白|轻入)?[。.]?(?=\s*$)/u,
      part => part.includes(line) ? part : "");
    if (!hold) return clean;
    // If the native character limit cut off the second half of a pair of
    // pauses, retain the complete audio cues and remove the dangling suffix.
    return clean.replace(/[，,]\s*T00:00(?:\.0+)?[-–—]T00:\d{2}(?:\.\d+)?\s*与(?=\s*$)/u, "。");
  };
  if (revise(shot, fields, "timeline", adjust)) {
    edits.push("timeline");
    if (revise(shot, fields, "dialogue", pause)) edits.push("dialogue");
    if (typeof shot.cameraMovement === "string" && /(?:收尾|停稳|保持不动)/u.test(shot.cameraMovement)) {
      shot.cameraMovement = adjust(shot.cameraMovement);
    }
  }
  if (revise(shot, fields, "audio", audio)) edits.push("audio");
  if (edits.length && typeof shot.prompt === "string") {
    shot.prompt = shot.prompt.replace(/(【(时间轴|台词|音频)】)([\s\S]*?)(?=\s+(?:\d{1,2}\.)?【|$)/gu,
      (_all, label: string, name: string, value: string) => label +
        (name === "时间轴" ? adjust(value) : name === "台词" ? pause(value) : audio(value)));
    shot.promptCharCount = (shot.prompt as string).length;
  }
  return edits;
}
