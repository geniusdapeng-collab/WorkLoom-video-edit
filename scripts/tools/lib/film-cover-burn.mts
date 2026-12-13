import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { COVER_DIFF_PSNR_DB } from "../../../packages/video-studio/src/cover-design.js";

export type FilmTitleLayer = { path: string; sha256: string };
export interface FilmCoverOptions {
  ffmpeg: string;
  ffprobe: string;
  source: string;
  output: string;
  width: number;
  height: number;
  fps: number;
  cover: string;
  card: string;
  seconds: number;
  mode?: "prepend" | "overlay";
  titleLayer?: FilmTitleLayer;
  alreadyApplied?: boolean;
  zoom?: boolean;
}

type Stream = {
  codec_type: string; codec_name: string; duration?: string; width?: number; height?: number;
  start_time?: string; sample_aspect_ratio?: string; r_frame_rate?: string; nb_read_frames?: string;
  time_base?: string; sample_rate?: string;
};
const MARK = "workloom.film-cover/v1:";
const MOV = ["-protocol_whitelist", "file,pipe", "-f", "mov"];
const IMAGE = ["-protocol_whitelist", "file,pipe", "-f", "png_pipe"];
const VIDEO = ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"];
const AUDIO = ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k"];

function requireCover(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error("FILM_COVER_" + code);
}

function execute(bin: string, args: string[]) {
  return execFileSync(bin, ["-v", "error", ...args], {
    env: { PATH: process.env.PATH, LANG: "C" },
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, timeout: 1_200_000,
  });
}

function probe(ffprobe: string, path: string, image = false) {
  const raw = execute(ffprobe, [
    ...(image ? IMAGE : MOV), "-count_frames", "-show_entries",
    "stream=codec_type,codec_name,width,height,sample_aspect_ratio,r_frame_rate,nb_read_frames,duration,time_base,start_time,sample_rate:format_tags=comment",
    "-of", "json", path,
  ]);
  const data = JSON.parse(raw.toString()) as { streams: Stream[]; format?: {tags?: {comment?: string}} };
  const videos = data.streams.filter(s => s.codec_type === "video");
  const audio = data.streams.filter(s => s.codec_type === "audio");
  const v = videos[0];
  requireCover(v && videos.length === 1 && audio.length <= 1, "STREAMS");
  const frames = Number(v.nb_read_frames);
  requireCover(Number.isSafeInteger(frames) && frames > 0, "FRAME_COUNT");
  return { v, audio: audio[0], frames, mark: data.format?.tags?.comment ?? "" };
}

function audioDigest(ffprobe: string, path: string) {
  // Include packet timing as well as compressed payloads, including AAC priming.
  const packets = execute(ffprobe, [...MOV, "-select_streams", "a:0", "-show_packets",
    "-show_data_hash", "sha256", "-show_entries", "packet=pts,dts,duration,size,data_hash",
    "-of", "compact", path]);
  requireCover(packets.includes("data_hash=SHA256:"), "AUDIO_PACKETS");
  return createHash("sha256").update(packets).digest("hex");
}

function signature(path: string) {
  const s = lstatSync(path, { bigint: true });
  requireCover(s.isFile() && s.size > 0n, "INPUT_INVALID");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

function checkTarget(path: string, sources: string[]) {
  const canonical = (name: string) => join(realpathSync(dirname(name)), basename(name));
  const target = canonical(path);
  requireCover(sources.every(name => canonical(name) !== target), "PATH_COLLISION");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat) {
    requireCover(stat.isFile() && stat.nlink === 1, "OUTPUT_INVALID");
    for (const file of sources) {
      const other = lstatSync(file, { throwIfNoEntry: false });
      requireCover(!other || other.dev !== stat.dev || other.ino !== stat.ino, "PATH_COLLISION");
    }
  }
}

function checkLayer(o: FilmCoverOptions, layer: FilmTitleLayer) {
  const file = resolve(layer.path);
  const image = probe(o.ffprobe, file, true);
  const width = image.v.width ?? 0, height = image.v.height ?? 0;
  requireCover(image.v.codec_name === "png" && image.frames === 1 && width > 0 && height > 0
    && width * height <= 32_000_000 && Math.abs(width * o.height / (height * o.width) - 1) < 0.005,
  "LAYER_GEOMETRY");
  const alpha = execute(o.ffmpeg, ["-nostdin", "-xerror", ...IMAGE, "-i", file, "-frames:v", "1",
    "-vf", "format=rgba,alphaextract", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]);
  requireCover(alpha.length === width * height && alpha.some(n => n !== alpha[0]), "LAYER_ALPHA");
}

// Measure both before encoding (so compression noise cannot pass a blank
// title) and on the decoded first frame of the actual candidate. A submitted
// layer can be anywhere on screen, so compare the entire native canvas.
function checkOpening(o: FilmCoverOptions, source: string, candidate: string, rendered: boolean) {
  const main = "[0:v:0]trim=end_frame=1,format=yuv420p,setpts=N,setsar=1";
  const comparison = rendered
    ? main + "[before];[1:v:0]trim=end_frame=1,format=yuv420p,setpts=N,setsar=1[after]"
    : main + ",split[before][body];[1:v:0]scale=" + o.width + ":" + o.height
      + ":flags=lanczos,format=rgba,setsar=1,setpts=N[type];[body][type]overlay,setsar=1[after]";
  const stats = execute(o.ffmpeg, ["-nostdin", "-xerror", ...MOV, "-i", source,
    ...(rendered ? MOV : IMAGE), "-i", candidate, "-filter_complex",
    comparison + ";[before][after]psnr=stats_file=-[diff]", "-map", "[diff]", "-frames:v", "1", "-f", "null", "-"]);
  const psnr = Number(/\bpsnr_avg:(\S+)/u.exec(stats.toString())?.[1]);
  requireCover(Number.isFinite(psnr) && psnr < COVER_DIFF_PSNR_DB, "LAYER_INVISIBLE");
}

/**
 * Both master and variants start from the unadorned timeline. Prepend adds a
 * fixed number of frames and silence. Overlay only burns a pinned transparent
 * layer into existing frames. It may never fall back to adding an intro.
 */
export function burnFilmCover(o: FilmCoverOptions) {
  const mode = o.mode ?? "prepend";
  requireCover(mode === "prepend" || mode === "overlay", "MODE");
  const overlay = mode === "overlay";
  const source = resolve(o.source), output = resolve(o.output), cover = resolve(o.cover), card = resolve(o.card);
  requireCover(!o.alreadyApplied && !/(?:-with-cover|\.cover|^cover-card)\.mp4$/iu.test(basename(source)), "ALREADY_APPLIED");
  const { width, height } = o;
  requireCover([width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384 && n % 2 === 0), "SIZE");
  requireCover(Number.isFinite(o.seconds) && o.seconds > 0 && o.seconds <= 5, "DURATION");
  requireCover(Number.isFinite(o.fps) && o.fps > 0 && o.fps <= 240, "FPS");
  const layer = o.titleLayer;
  requireCover(overlay ? (layer && layer.path && /^[a-f0-9]{64}$/u.test(layer.sha256)) : !layer, "LAYER_REQUIRED");
  const textures = layer ? [cover, resolve(layer.path)] : [cover];
  const inputs = [source, ...textures];
  const pins = inputs.map(signature);
  checkTarget(output, inputs);
  if (!overlay) checkTarget(card, [...inputs, output]);

  const main = probe(o.ffprobe, source);
  requireCover(!main.mark.startsWith(MARK), "ALREADY_APPLIED");
  requireCover(main.v.width === width && main.v.height === height, "SOURCE_SIZE");
  const [num, den] = (main.v.r_frame_rate ?? "").split("/").map(Number);
  requireCover(num && den && Number.isSafeInteger(num) && Number.isSafeInteger(den)
    && num > 0 && den > 0 && Math.abs(num / den - o.fps) < 0.001, "SOURCE_CADENCE");
  const fps = num / den;
  const rate = num + "/" + den;
  const coverFrames = Math.max(1, Math.round(o.seconds * fps));
  const sourceFrames = main.frames;
  const outputFrames = sourceFrames + (overlay ? 0 : coverFrames);
  const fadeFrames = overlay ? Math.min(coverFrames - 1, Math.max(1, Math.round(coverFrames / 4))) : 0;
  const introSeconds = overlay ? 0 : coverFrames / fps;
  const durationSec = outputFrames / fps;
  const hasAudio = Boolean(main.audio);
  requireCover(Math.abs(Number(main.v.duration) - sourceFrames / fps) <= 0.51 / fps
    && Math.abs(Number(main.v.start_time)) <= 0.51 / fps, "SOURCE_TIMELINE");
  const ff = (args: string[]) => execute(o.ffmpeg, ["-nostdin", "-xerror", "-n", ...args]);
  const frameClock = "settb=" + den + "/" + num + ",setpts=N,setsar=1,format=yuv420p";
  const mark = MARK + mode + ":" + coverFrames;
  const target = (path: string, comment: string) => [
    ...VIDEO, "-r", rate, "-fps_mode", "cfr", "-metadata", "comment=" + comment, "-movflags", "+faststart", path,
  ];
  const checkOutput = (path: string, count: number, comment: string) => {
    const result = probe(o.ffprobe, path);
    requireCover(result.frames === count && result.v.width === width && result.v.height === height
      && result.v.sample_aspect_ratio === "1:1" && result.v.r_frame_rate === rate
      && Math.abs(Number(result.v.duration) - count / fps) < 0.001
      && Math.abs(Number(result.v.start_time)) < 0.001 && result.mark === comment, "OUTPUT_TIMELINE");
    requireCover(Boolean(result.audio) === hasAudio, "AUDIO_STREAM");
    if (result.audio) {
      requireCover(Math.abs(Number(result.audio.duration) - count / fps) <= (overlay ? 0.08 : 0.025), "AUDIO_DURATION");
      if (overlay) requireCover(result.audio.codec_name === main.audio?.codec_name && result.audio.time_base === main.audio?.time_base
        && audioDigest(o.ffprobe, source) === audioDigest(o.ffprobe, path), "AUDIO_CHANGED");
    }
  };
  const temporary = (path: string) => join(dirname(path), ".cover-" + randomUUID() + ".mp4");
  const pending = temporary(output), still = temporary(card);
  try {
    if (overlay) {
      requireCover(layer && coverFrames <= sourceFrames, "OVERLAY_DURATION");
      requireCover(lstatSync(layer.path).size <= 128 * 1024 * 1024, "LAYER_SIZE");
      requireCover(createHash("sha256").update(readFileSync(layer.path)).digest("hex") === layer.sha256, "LAYER_DIGEST");
      checkLayer(o, layer);
      checkOpening(o, source, resolve(layer.path), false);
      // Frames [0, hold) are fully visible. Fade only the layer's alpha.
      // The following frame is transparent, then the secondary input ends.
      const fade = fadeFrames ? ",fade=t=out:start_frame=" + (coverFrames - fadeFrames - 1)
        + ":nb_frames=" + (fadeFrames + 1) + ":alpha=1" : "";
      const graph = "[0:v:0]" + frameClock + "[body];[1:v:0]trim=end_frame=" + coverFrames
        + ",scale=" + width + ":" + height + ":flags=lanczos,format=rgba,setsar=1,settb=" + den + "/" + num
        + ",setpts=N" + fade + "[title];[body][title]overlay=eof_action=pass:repeatlast=0:shortest=0,setsar=1[v]";
      ff([...MOV, "-i", source, "-loop", "1", "-framerate", rate, ...IMAGE, "-i", resolve(layer.path),
        "-filter_complex", graph, "-map", "[v]", ...(hasAudio ? ["-map", "0:a:0", "-c:a", "copy"] : ["-an"]),
        ...target(pending, mark)]);
    } else {
      const oversample = o.zoom ? 1.1 : 1;
      const w = Math.round(width * oversample / 2) * 2, h = Math.round(height * oversample / 2) * 2;
      const zoom = o.zoom ? "1+0.06*on/" + coverFrames : "1";
      const cardFilter = "scale=" + w + ":" + h + ":force_original_aspect_ratio=increase,crop=" + w + ":" + h
        + ",setsar=1,zoompan=z='" + zoom + "':d=" + coverFrames + ":s=" + width + "x" + height + ":fps=" + rate
        + ",trim=end_frame=" + coverFrames + "," + frameClock;
      const leadSamples = Math.round(introSeconds * 48000);
      ff([...IMAGE, "-i", cover, ...(hasAudio ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"] : []),
        "-vf", cardFilter, "-map", "0:v:0",
        ...(hasAudio ? ["-map", "1:a:0", "-af", "atrim=end_sample=" + leadSamples, ...AUDIO] : ["-an"]),
        ...target(still, MARK + "card")]);
      checkOutput(still, coverFrames, MARK + "card");
      // Never concatenate AAC packets from different encoders. Pad/trim the
      // program by exact samples, independently of the card's encoded padding.
      const graph = "[0:v:0]" + frameClock + "[card];[1:v:0]" + frameClock
        + "[body];[card][body]concat=n=2:v=1:a=0," + frameClock + "[v]"
        + (hasAudio ? ";[1:a:0]aresample=48000:first_pts=0,adelay=" + leadSamples
          + "S:all=1,apad,atrim=end_sample=" + Math.round(durationSec * 48000) + ",asetpts=N/SR/TB[a]" : "");
      ff([...MOV, "-i", still, ...MOV, "-i", source, "-filter_complex", graph,
        "-map", "[v]", ...(hasAudio ? ["-map", "[a]", ...AUDIO] : ["-an"]), ...target(pending, mark)]);
    }
    checkOutput(pending, outputFrames, mark);
    if (overlay) checkOpening(o, source, pending, true);
    requireCover(inputs.every((path, i) => pins[i] === signature(path)), "INPUT_CHANGED");
    if (!overlay) renameSync(still, card);
    renameSync(pending, output);
  } finally {
    rmSync(pending, { force: true });
    if (!overlay) rmSync(still, { force: true });
  }
  return { mode, sourceFrames, outputFrames, coverFrames, fadeFrames, introSeconds, durationSec, hasAudio };
}
