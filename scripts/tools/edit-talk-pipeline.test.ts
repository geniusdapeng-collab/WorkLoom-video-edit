import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  analyzeTalkTranscript, buildEmotionCurve, buildTalkTranscriptDoc, type TalkSentence,
} from "../../packages/video-studio/src/edit/index.js";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const TSX = join(REPO_ROOT, "node_modules", ".bin", "tsx");

/** 口播执行器级回归：走真实 CLI（不依赖 ffmpeg 与 ASR 引擎），覆盖三条关键行为。 */
function runTool(script: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(TSX, [join(REPO_ROOT, "scripts", "tools", script), ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

type Part = [text: string, duration: number, gapBefore?: number];

function sentencesFrom(rows: Array<[string, Part[]]>): TalkSentence[] {
  let cursor = 0;
  const sentences = rows.map(([id, parts]) => {
    const words: Array<{ text: string; start: number; end: number }> = [];
    for (const [text, duration, gap] of parts) {
      cursor += gap ?? 0;
      words.push({
        text,
        start: Math.round(cursor * 1000) / 1000,
        end: Math.round((cursor + duration) * 1000) / 1000,
      });
      cursor += duration;
    }
    const first = words[0]!;
    const last = words[words.length - 1]!;
    return {
      id,
      text: parts.map((part) => part[0]).join(""),
      start: first.start,
      end: last.end,
      pauseAfterSeconds: null as number | null,
      words,
    };
  });
  return sentences.map((sentence, index) => {
    const next = sentences[index + 1];
    return { ...sentence, pauseAfterSeconds: next ? Math.max(0, Number((next.start - sentence.end).toFixed(3))) : 0 };
  });
}

function fixture(): { sentences: TalkSentence[]; transcript: Record<string, unknown>; emotion: Record<string, unknown> } {
  const sentences = sentencesFrom([
    ["s01", [["大家好", 0.5], ["嗯", 0.3, 0.1], ["我", 0.2], ["想", 0.2], ["聊", 0.2], ["一个", 0.3], ["事", 0.3]]],
    ["s02", [["就是", 0.3, 1.6], ["口播", 0.35], ["要", 0.2], ["真实", 0.35], ["一点", 0.3]]],
    ["s03", [["我", 0.25, 0.2], ["我", 0.2], ["我", 0.2], ["觉得", 0.3], ["这个", 0.3], ["这个", 0.3], ["问题", 0.35]]],
    ["s04", [["不对", 0.4], ["我是说", 0.5], ["真实", 0.35], ["比", 0.2], ["完美", 0.4], ["好", 0.2]]],
    ["s05", [["记住", 0.4, 1.4], ["三个", 0.3], ["方法", 0.35], ["很", 0.2], ["重要", 0.35]]],
  ]);
  const analysis = analyzeTalkTranscript(sentences);
  const emotion = buildEmotionCurve(sentences, analysis, {
    labels: [{ sentenceId: "s05", label: "笃定", valence: 0.5 }],
  });
  const transcript = buildTalkTranscriptDoc({
    sentences,
    asset: {
      assetId: "talk-fixture",
      sha256: createHash("sha256").update("fake-video-bytes-for-hash").digest("hex"),
      path: "",
      /** 素材时长必须覆盖最后一句话（时间轴会做"片段不越界"硬校验）。 */
      durationSeconds: Math.ceil(sentences[sentences.length - 1]!.end) + 1,
      fps: 30,
      language: "zh",
    },
    backend: { channel: "imported", engine: "fixture", precision: "word", engineNote: null },
    analysis,
  }) as unknown as Record<string, unknown>;
  return { sentences, transcript, emotion: emotion as unknown as Record<string, unknown> };
}

function workspace(): { dir: string; transcriptPath: string; emotionPath: string; sourcePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "wl-talk-"));
  mkdirSync(join(dir, "delivery"), { recursive: true });
  const { transcript, emotion } = fixture();
  const transcriptPath = join(dir, "talk.transcript.json");
  const emotionPath = join(dir, "talk.emotion.json");
  const sourcePath = join(dir, "talk-src.mp4");
  writeFileSync(transcriptPath, `${JSON.stringify(transcript, null, 2)}\n`, "utf8");
  writeFileSync(emotionPath, `${JSON.stringify(emotion, null, 2)}\n`, "utf8");
  /** 口播裁剪执行器只需要素材可读以计算指纹（不调用 ffmpeg），这里放一小段占位字节。 */
  writeFileSync(sourcePath, Buffer.from("fake-video-bytes-for-hash"), "utf8");
  return { dir, transcriptPath, emotionPath, sourcePath };
}

describe("edit-talk 执行器级回归", () => {
  it("词级稿全链路出五件产物，且质检硬项全过", () => {
    const { dir, transcriptPath, emotionPath, sourcePath } = workspace();
    const outDir = join(dir, "delivery");
    const result = runTool("edit-talk-cut.mts", [
      "--transcript", transcriptPath,
      "--emotion", emotionPath,
      "--out-dir", outDir,
      "--source", sourcePath,
      "--target", "12",
    ]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    for (const file of ["talk-cut-list.json", "talk.timeline.json", "talk.captions.json", "talk.srt", "talk-qc.json"]) {
      expect(existsSync(join(outDir, file))).toBe(true);
    }
    const timeline = JSON.parse(readFileSync(join(outDir, "talk.timeline.json"), "utf8")) as {
      sourceGapPolicy?: string;
      segments: Array<{ punchIn?: { scale?: number } | null }>;
    };
    expect(timeline.sourceGapPolicy).toBe("single-take-talking-head");
    expect(timeline.segments.length).toBeGreaterThan(0);
    const qc = JSON.parse(readFileSync(join(outDir, "talk-qc.json"), "utf8")) as {
      ok: boolean;
      checks: Array<{ id: string; hard: boolean; pass: boolean }>;
      metrics: { fillerKeepRate: number; smoothingRisk: number };
    };
    expect(qc.ok).toBe(true);
    expect(qc.checks.filter((check) => check.hard && !check.pass)).toEqual([]);
    expect(qc.metrics.fillerKeepRate).toBeGreaterThan(0);
    expect(qc.metrics.smoothingRisk).toBeGreaterThanOrEqual(0);
  });

  it("句级稿（precision=segment）在未显式放行时 fail-closed", () => {
    const { dir, transcriptPath, emotionPath, sourcePath } = workspace();
    const transcript = JSON.parse(readFileSync(transcriptPath, "utf8")) as { backend: { precision: string } };
    transcript.backend.precision = "segment";
    writeFileSync(transcriptPath, `${JSON.stringify(transcript, null, 2)}\n`, "utf8");
    const result = runTool("edit-talk-cut.mts", [
      "--transcript", transcriptPath,
      "--emotion", emotionPath,
      "--out-dir", join(dir, "delivery-2"),
      "--source", sourcePath,
    ]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("精度");
    expect(existsSync(join(dir, "delivery-2", "talk.timeline.json"))).toBe(false);
  });

  it("素材不在本地时拒绝出轴（时间轴必须可溯源）", () => {
    const { dir, transcriptPath, emotionPath } = workspace();
    const result = runTool("edit-talk-cut.mts", [
      "--transcript", transcriptPath,
      "--emotion", emotionPath,
      "--out-dir", join(dir, "delivery-3"),
      "--source", join(dir, "missing.mp4"),
    ]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("素材不在本地");
  });
});

describe("edit-talk 逐字稿、原片与成片回读", () => {
  it("同名换片和同句号不同内容的情绪稿均拒绝出轴", () => {
    const { dir, transcriptPath, emotionPath, sourcePath } = workspace();
    const args = ["--transcript", transcriptPath, "--emotion", emotionPath, "--source", sourcePath, "--out-dir", dir];
    const emotion = JSON.parse(readFileSync(emotionPath, "utf8"));
    emotion.prosody.sentences[0].text = "另一条视频";
    writeFileSync(emotionPath, JSON.stringify(emotion));
    expect(runTool("edit-talk-cut.mts", args).stderr).toContain("情绪");
    writeFileSync(emotionPath, JSON.stringify(fixture().emotion));
    writeFileSync(sourcePath, "unrelated");
    expect(runTool("edit-talk-cut.mts", args).stderr).toContain("指纹");
    expect(existsSync(join(dir, "talk.timeline.json"))).toBe(false);
  });

  it("情绪输出默认路径不会把非标准文件名的原稿覆盖", () => {
    const { dir, transcriptPath } = workspace();
    const file = join(dir, "transcript.json");
    const source = readFileSync(transcriptPath, "utf8");
    writeFileSync(file, source);
    const result = runTool("edit-talk-emotion.mts", ["--transcript", file]);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(source);
    expect(existsSync(join(dir, "transcript.emotion.json"))).toBe(true);
    expect(runTool("edit-talk-emotion.mts", ["--transcript", file, "--out", file]).status).not.toBe(0);
  });

  it("混合精度稿不能漏掉整句或用整句端点伪造词级精度", () => {
    const { dir, transcriptPath } = workspace();
    for (const invalid of [
      { sentences: [{ text: "开场", start: 0, end: 1, words: [{ text: "开场", start: 0, end: 1 }] }, { text: "结论", start: 2, end: 3 }] },
      { segments: [{ text: "开场", start: 0, end: 1, words: [{ word: "开场", start: 0, end: 1 }] }, { text: "结论", start: 2, end: 3 }] },
      { segments: [{ text: "开场结论", start: 0, end: 2, words: [{ word: "开场" }, { word: "结论" }] }] },
    ]) {
      writeFileSync(transcriptPath, JSON.stringify(invalid));
      const out = join(dir, "imported.json");
      const result = runTool("edit-talk-asr.mts", ["--transcript", transcriptPath, "--out", out]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("词级");
      expect(existsSync(out)).toBe(false);
    }
  });

  it("重新导入估算稿不提高精度，只有文稿时不把文稿当作视频，词表变更需重做情绪稿", () => {
    const { dir, transcriptPath, sourcePath, emotionPath } = workspace();
    const file = join(dir, "words.json");
    const words = [{ word: "今天", start: 0, end: 0.5 }, { word: "去看海", start: 0.5, end: 2 }];
    const asrArgs = ["--transcript", file, "--out", transcriptPath];
    writeFileSync(file, JSON.stringify({ words, backend: { precision: "segment" } }));
    const asr = runTool("edit-talk-asr.mts", asrArgs);
    expect(asr.status, asr.stderr).toBe(0);
    expect(JSON.parse(readFileSync(transcriptPath, "utf8")).backend.precision).toBe("segment");
    const makeEmotion = () => runTool("edit-talk-emotion.mts", ["--transcript", transcriptPath, "--out", emotionPath]);
    expect(makeEmotion().status).toBe(0);
    const cutArgs = ["--transcript", transcriptPath, "--emotion", emotionPath, "--out-dir", dir, "--allow-segment-precision"];
    expect(runTool("edit-talk-cut.mts", cutArgs).stderr).toContain("指纹");
    const transcript = JSON.parse(readFileSync(transcriptPath, "utf8"));
    transcript.asset = { ...fixture().transcript.asset as object, path: sourcePath };
    writeFileSync(transcriptPath, JSON.stringify(transcript));
    expect(makeEmotion().status).toBe(0);
    transcript.sentences[0].words[0].end = 0.3;
    writeFileSync(transcriptPath, JSON.stringify(transcript));
    expect(runTool("edit-talk-cut.mts", cutArgs).stderr).toContain("情绪");
    expect(existsSync(join(dir, "talk.timeline.json"))).toBe(false);
  });

  it("弹幕按成片时间分布，跳过整句剔除和片尾不足 3.2s 的贴纸，密度为 0 时不发射", () => {
    const { dir, transcriptPath, sourcePath, emotionPath } = workspace();
    const sentences = sentencesFrom([
      ["a", [["我们先准备今天的食材", 2], ["随后清洗蔬菜", 1]]],
      ["b", [["记住这句必须完全剔除的数字1234别再出现", 2]]],
      ...Array.from({ length: 6 }, (_, i): [string, Part[]] => [
        "k" + i, [["关键是第" + i + "步先把水烧开再放入洗干净的蔬菜", 2]],
      ]),
      ["c", [["等待", 11]]],
      ["d", [["关键是第八步这时就可以关火装盘开饭", 2]]],
      ["e", [["现在来总结一下这道菜的全部关键步骤", 2]]],
    ]);
    const analysis = analyzeTalkTranscript(sentences);
    const transcript = buildTalkTranscriptDoc({
      sentences, analysis, asset: { assetId: "annotate", sha256: createHash("sha256").update(readFileSync(sourcePath)).digest("hex"),
        path: sourcePath, durationSeconds: 32, language: "zh", fps: 30 },
      backend: { channel: "imported", engine: "fixture", precision: "word" },
    });
    writeFileSync(transcriptPath, JSON.stringify(transcript));
    writeFileSync(emotionPath, JSON.stringify(buildEmotionCurve(sentences, analysis)));
    const cut = runTool("edit-talk-cut.mts", [
      "--transcript", transcriptPath, "--emotion", emotionPath, "--source", sourcePath, "--out-dir", dir,
      "--keep-sentences", sentences.filter(s => s.id !== "b").map(s => s.id).join(","),
    ]);
    expect(cut.status, cut.stderr + cut.stdout).toBe(0);
    const annotate = (...extra: string[]) => {
      const result = runTool("edit-talk-annotate.mts", [
        "--transcript", transcriptPath, "--cut", join(dir, "talk-cut-list.json"),
        "--timeline", join(dir, "talk.timeline.json"), "--out-dir", dir, ...extra,
      ]);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(readFileSync(join(dir, "talk-annotation.json"), "utf8")) as {
        totalSeconds: number; chapters: { title: string }[]; danmaku: { text: string; at: number }[];
        stickers: { text: string; start: number; end: number; x: number; y: number }[];
      };
    };
    const output = annotate();
    expect(JSON.stringify(output)).not.toContain("剔除");
    expect(output.chapters[0]?.title).toBe("我们先准备今天的食材");
    expect(output.danmaku.length).toBeGreaterThanOrEqual(2);
    expect(output.danmaku.every((d, i) => d.at >= 2 && (i === 0 || d.at - output.danmaku[i - 1]!.at >= 10))).toBe(true);
    expect(output.danmaku.some(d => d.at > 20)).toBe(true);
    expect(output.stickers.length).toBeGreaterThan(0);
    expect(output.stickers.every(s => s.end - s.start === 3 && s.end + 0.2 <= output.totalSeconds
      && s.x >= 0.35 && s.x <= 0.65 && s.y === 0.2 && [...s.text].length <= 10
      && output.danmaku.every(d => d.at >= s.end || d.at + 4 <= s.start))).toBe(true);
    expect(annotate("--max-per-minute", "0").danmaku).toEqual([]);
    const args = ["--transcript", transcriptPath, "--cut", join(dir, "talk-cut-list.json"),
      "--timeline", join(dir, "talk.timeline.json"), "--out-dir", dir];
    for (const invalid of [["--max-per-minute", "7"], ["--bare-seconds", "-1"]]) {
      expect(runTool("edit-talk-annotate.mts", [...args, ...invalid]).status).not.toBe(0);
    }
    const timeline = JSON.parse(readFileSync(join(dir, "talk.timeline.json"), "utf8"));
    timeline.segments[0].masterOut += 0.2;
    writeFileSync(join(dir, "talk.timeline.json"), JSON.stringify(timeline));
    expect(runTool("edit-talk-annotate.mts", args).stderr).toContain("时间轴");
  }, 30_000);
});
