#!/usr/bin/env tsx
/**
 * edit-talk-annotate —— 口播点睛层：知识点弹幕 / 贴纸卡 / 章节条（一次产出，供后期工位渲染）。
 *
 * 口播的信息密度靠"说"，但观众的记忆点靠"看"。点睛层做三件事（全部来自逐字稿，不引入素材外事实）：
 *   ① 章节条：话题块 → 章节（保留段才有章节，删掉的块不生成）；
 *   ② 知识点弹幕：金句/数字/结论句 → 顶部弹幕（短句、可扫读），氛围句 → 滚动弹幕；
 *   ③ 贴纸卡：数字卡（"3 个方法"）、清单卡、金句引用卡——都带进出时间，落在字幕安全区之外。
 *
 * 纪律（与 skills/talk-annotation 同口径）：
 *   · 不遮挡：顶部弹幕与贴纸默认避开字幕带与人脸区（渲染工位按安全区放置；本步只产出计划与告警）；
 *   · 不刷屏：默认上限 6 条/分钟，前 2 秒留白（钩子画面必须干净）；
 *   · 不编造：文案逐字取自逐字稿；弹幕不写"逐字稿里没有的数字/结论"；
 *   · 不重复：同一条弹幕只出现一次；与字幕重复的整句不发射（弹幕是补充，不是复读机）。
 *
 * 用法：
 *   pnpm edit:talk-annotate -- --transcript <talk.transcript.json> --cut <talk-cut-list.json>
 *     --timeline <talk.timeline.json> --out-dir <交付目录> [--platform 微信视频号]
 *     [--max-per-minute 6] [--bare-seconds 2] [--json]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  analysisFromTranscriptDoc, looksLikeTalkInsight, normalizeTalkText, validateTalkCut,
  type EditTimeline, type TalkCutPlan, type TalkTranscriptDoc,
} from "../../packages/video-studio/src/edit/index.js";

const REPO_ROOT = resolve(import.meta.dirname ?? process.cwd(), "../..");
const flag = (name: string) => process.argv.includes(name);
function arg(name: string, fallback = ""): string {
  const index = process.argv.indexOf(name);
  return index >= 0 ? (process.argv[index + 1] ?? fallback) : fallback;
}
const abs = (p: string) => (isAbsolute(p) ? p : resolve(REPO_ROOT, p));

const round = (value: number) => Math.round(value * 1000) / 1000;

/** 逐词核对成片。仅引用源稿中连续保留的原文，不让前一段的结束端点命中下一句。 */
function retainedPhrases(transcript: TalkTranscriptDoc, plan: TalkCutPlan, timeline: EditTimeline) {
  const source = timeline.sources[0];
  if (!source || timeline.sources.length !== 1 || source.sha256 !== transcript.asset.sha256
    || timeline.segments.some(segment => segment.sourceId !== source.sourceId || (segment.speed ?? 1) !== 1)) {
    throw new Error("时间轴与逐字稿不属于同一条原速口播素材");
  }
  const cues = timeline.segments.map(segment => {
    const lines = segment.subtitle?.lines ?? [];
    return {
      segmentId: segment.segmentId, sourceStart: segment.sourceIn, sourceEnd: segment.sourceOut,
      masterStart: segment.masterIn!, masterEnd: segment.masterOut!,
      lines, text: lines.join(""), emphasis: [],
    };
  });
  const qc = validateTalkCut({ sentences: transcript.sentences, analysis: analysisFromTranscriptDoc(transcript),
    plan, captions: { cues } });
  const mismatch = qc.checks.find(check => !check.pass && check.hard && !check.id.startsWith("humanness."));
  if (mismatch) throw new Error(`时间轴与逐字稿或剪取台账不一致：${mismatch.detail}`);

  type Phrase = { sentenceId: string; text: string; tokens: string[]; start: number; end: number };
  const phrases: Phrase[] = [];
  const skipped = new Set<string>();
  let index = 0;
  for (const sentence of transcript.sentences) {
    let current: Phrase | undefined;
    for (const word of sentence.words) {
      const start = round(word.start), end = round(word.end);
      while (index < cues.length && cues[index]!.sourceEnd <= start) index++;
      const cue = cues[index];
      if (!cue || start < cue.sourceStart || end > cue.sourceEnd) {
        current = undefined;
        skipped.add(sentence.id);
        continue;
      }
      const master = (time: number) => round(cue.masterStart + time - cue.sourceStart);
      if (!current) {
        current = { sentenceId: sentence.id, text: "", tokens: [], start: master(start), end: master(end) };
        phrases.push(current);
      }
      current.text += word.text;
      current.tokens.push(word.text);
      current.end = master(end);
    }
  }
  return { phrases, skipped: [...skipped], subtitleTexts: new Set(cues.map(cue => normalizeTalkText(cue.text))) };
}

/** 优先沿完整词界截取。遇到整句一个词的粗粒度稿也不能把 1200 改成 12。 */
function excerpt({ text, tokens }: { text: string; tokens: string[] }, limit: number): string {
  const chars = [...normalizeTalkText(text)];
  if (chars.length <= limit) return chars.join("");
  let prefix = "", best = "";
  for (const token of tokens) {
    prefix += token;
    const candidate = normalizeTalkText(prefix);
    if ([...candidate].length > limit) break;
    if (!/[的和与或但]$/u.test(candidate)) best = candidate;
  }
  if (best) limit = [...best].length;
  const numeric = (i: number) => /[0-9０-９A-Za-z.]/u.test(chars[i] ?? "");
  if (numeric(limit)) while (limit > 0 && numeric(limit - 1)) limit--;
  return chars.slice(0, limit).join("");
}

function main(): void {
  const transcriptPath = arg("--transcript");
  const cutPath = arg("--cut");
  const timelinePath = arg("--timeline");
  const outDirArg = arg("--out-dir");
  if (!transcriptPath || !cutPath || !timelinePath || !outDirArg) {
    throw new Error("用法：pnpm edit:talk-annotate -- --transcript <…> --cut <…> --timeline <…> --out-dir <目录>");
  }
  const transcriptFile = abs(transcriptPath);
  const cutFile = abs(cutPath);
  const timelineFile = abs(timelinePath);
  for (const file of [transcriptFile, cutFile, timelineFile]) {
    if (!existsSync(file)) throw new Error(`输入不存在：${file}`);
  }
  const outDir = abs(outDirArg);
  mkdirSync(outDir, { recursive: true });

  const transcript = JSON.parse(readFileSync(transcriptFile, "utf8")) as TalkTranscriptDoc;
  const plan = JSON.parse(readFileSync(cutFile, "utf8")) as TalkCutPlan;
  const timeline = JSON.parse(readFileSync(timelineFile, "utf8")) as EditTimeline;
  const platform = arg("--platform", "微信视频号");
  const maxPerMinute = Number(arg("--max-per-minute", "6"));
  const bareSeconds = Number(arg("--bare-seconds", "2"));
  if (!Number.isInteger(maxPerMinute) || maxPerMinute < 0 || maxPerMinute > 6) throw new Error("--max-per-minute 需要 0–6 的整数");
  if (!Number.isFinite(bareSeconds) || bareSeconds < 2) throw new Error("--bare-seconds 必须至少 2 秒");
  const { phrases, skipped, subtitleTexts } = retainedPhrases(transcript, plan, timeline);
  const totalSeconds = plan.metrics.keptSeconds;
  const allowance = Math.floor(totalSeconds * maxPerMinute / 60);
  const spacing = maxPerMinute ? 60 / maxPerMinute : Infinity;

  const chapters: Array<{ chapterId: string; title: string; start: number; end: number; blockId: string }> = [];
  for (const block of transcript.blocks) {
    const ids = new Set(block.sentenceIds);
    const retained = phrases.filter(phrase => ids.has(phrase.sentenceId));
    if (!retained.length) continue;
    const first = retained[0]!;
    const start = first.start, end = retained[retained.length - 1]!.end;
    const title = excerpt(first, 14);
    if (!title || round(end - start) < 3) continue;
    chapters.push({ chapterId: `ch-${String(chapters.length + 1).padStart(2, "0")}`, title, start, end, blockId: block.id });
  }

  // 先给金句与数字留位置。再按主轨时间补氛围句，不能把整片配额挤在片头。
  const candidates = phrases
    .filter(phrase => phrase.start >= bareSeconds && [...normalizeTalkText(phrase.text)].length >= 6)
    .map(phrase => ({ ...phrase, insight: looksLikeTalkInsight(phrase.text) }))
    .sort((a, b) => Number(b.insight) - Number(a.insight) || a.start - b.start);
  const chosen: Array<{ text: string; at: number; end: number; sentenceId: string; mode: "top" | "scroll" }> = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (chosen.length >= allowance) break;
    const { start: at, insight, sentenceId } = candidate;
    // subtitle-bridge 的顶部弹幕停留 4s，滚动至少 7s，短句另留 1s 通过屏边。
    const end = round(at + (insight ? 4 : 8));
    if (end > totalSeconds || chosen.some(item => round(Math.abs(item.at - at)) < spacing)) continue;
    const text = excerpt(candidate, insight ? 14 : 10);
    if (!text || (insight && !looksLikeTalkInsight(text)) || seen.has(text)
      || subtitleTexts.has(text) || normalizeTalkText(candidate.text) === text) continue;
    seen.add(text);
    chosen.push({ text, at, end, sentenceId, mode: insight ? "top" : "scroll" });
  }
  const danmaku = chosen.sort((a, b) => a.at - b.at).map((item, index) => ({
    ...item,
    id: `dk-${String(index + 1).padStart(3, "0")}`,
    fontSize: null,
    color: item.mode === "top" ? "#FFE9A8" : "#FFFFFF",
    kind: item.mode === "top" ? "knowledge" : "ambience",
    reason: item.mode === "top" ? "含数字或结论，保留知识点" : "短口语片段，补充氛围",
  }));

  const stickers = [];
  let nextStickerStart = bareSeconds;
  for (const candidate of candidates) {
    if (!candidate.insight || stickers.length >= Math.ceil(allowance / 2)) break;
    const { start, sentenceId } = candidate;
    // subtitle-bridge.renderSticker 的单卡上限为 3s。另留 0.2s 净空，避免贴纸和弹幕接力闪烁。
    const end = round(start + 3);
    const clearAt = round(end + 0.2);
    if (start < nextStickerStart || clearAt > totalSeconds || chosen.some(item => start < item.end && clearAt > item.at)) continue;
    const text = excerpt(candidate, 10);
    if (!looksLikeTalkInsight(text) || seen.has(text)) continue;
    seen.add(text);
    const kind = /[0-9０-９]/u.test(text) ? "number" : "quote";
    stickers.push({
      id: `st-${String(stickers.length + 1).padStart(3, "0")}`,
      kind, text, start, end, sentenceId,
      position: kind === "number" ? "top-right" : "top-left",
      x: kind === "number" ? 0.58 : 0.42, y: 0.2, scale: 0.85,
      avoidSubtitleBand: true,
      note: "贴纸显示 3s，离场后留白 0.2s。渲染时需复核字幕带与人脸区",
    });
    nextStickerStart = round(start + spacing);
  }

  const annotation = {
    schema: "workloom.video-edit/talk-annotation/v1",
    platform,
    totalSeconds: round(totalSeconds),
    policy: {
      maxPerMinute,
      allowance,
      bareSeconds,
      note: `前 ${bareSeconds} 秒不加弹幕和贴纸，按成片时间分配，文案仅用保留的原话`,
    },
    chapters,
    danmaku,
    stickers,
    warnings: [
      ...(danmaku.length === 0 ? ["弹幕为空，片长配额不足或没有合适的保留原话"] : []),
      ...(allowance && danmaku.length >= allowance ? ["弹幕已达密度上限"] : []),
      ...(chapters.length === 0 ? ["未生成章节：话题块都被剪掉了或每块不足 3 秒"] : []),
    ],
  };
  const receipt = {
    schema: "workloom.video-edit/talk-annotation-receipt/v1",
    inputs: { transcript: transcriptFile, cut: cutFile, timeline: timelineFile },
    outputs: { annotation: join(outDir, "talk-annotation.json"), danmaku: join(outDir, "danmaku.json"), stickers: join(outDir, "stickers.json"), chapters: join(outDir, "chapters.json") },
    counts: { chapters: chapters.length, danmaku: danmaku.length, stickers: stickers.length },
    excluded: { sentenceIds: skipped, reason: "部分或整句词区间被剪掉，未引用该部分" },
    densityPerMinute: round(danmaku.length * 60 / totalSeconds),
    warnings: annotation.warnings,
    generatedAt: new Date().toISOString(),
  };
  writeFileSync(join(outDir, "talk-annotation.json"), `${JSON.stringify(annotation, null, 2)}\n`, "utf8");
  writeFileSync(join(outDir, "danmaku.json"), `${JSON.stringify({
    items: danmaku.map((item) => ({
      text: item.text,
      time: item.at,
      mode: item.mode,
      color: item.color,
      colour: item.color,
    })),
    note: "供 pnpm edit:danmaku -- --items danmaku.json 渲染（滚动/顶部混合，2–4 分道）",
  }, null, 2)}\n`, "utf8");
  writeFileSync(join(outDir, "stickers.json"), `${JSON.stringify({ stickers }, null, 2)}\n`, "utf8");
  writeFileSync(join(outDir, "chapters.json"), `${JSON.stringify({ chapters }, null, 2)}\n`, "utf8");
  writeFileSync(join(outDir, "talk-annotation-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, "utf8");

  if (flag("--json")) {
    console.log(JSON.stringify(receipt, null, 2));
  } else {
    console.log(`✓ 点睛层完成：章节 ${chapters.length} · 知识点弹幕 ${danmaku.length}/${allowance}（上限）· 贴纸卡 ${stickers.length}`);
    console.log(`  产物：${outDir}/talk-annotation.json（渲染入口：danmaku.json / stickers.json / chapters.json）`);
    for (const warning of annotation.warnings) console.log(`  ! ${warning}`);
  }
}

try {
  main();
} catch (err) {
  console.error(`✗ edit-talk-annotate 失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
