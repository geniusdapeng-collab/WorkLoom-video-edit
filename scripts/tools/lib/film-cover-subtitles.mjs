/** A prepended card moves the program clock. Stage a new set once for both
 * softmux and publication, keeping the subtitle processor's inputs immutable. */
import { createHash } from "node:crypto";
import { constants, lstatSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { assistToSeconds, parseAssEvents, srtSecondsToAss, srtTimestamp, STABLE_JSON, styleLine }
  from "../../../bundles/ai-video/connectors/subtitle-bridge/core.mjs";

const check = (ok, code) => { if (!ok) throw new Error("FILM_COVER_SUBTITLE_" + code); };
const sha = value => createHash("sha256").update(value).digest("hex");
function read(file) {
  check(lstatSync(file).isFile(), "REGULAR_FILE_REQUIRED");
  return readFileSync(file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
}

// Only change cue headers. A caption may itself contain arrows, timestamps,
// multiple lines, or the same punctuation as the timing separator.
function portable(text, format, offset, count) {
  const blocks = text.split(/(\r?\n[ \t]*\r?\n)/u);
  let seen = 0;
  const stamp = value => {
    const m = /^(\d+):([0-5]\d):([0-5]\d)([.,])(\d{3})$/u.exec(value);
    check(m && m[4] === (format === "srt" ? "," : "."), "BAD_CLOCK");
    const ms = ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[5]) + offset;
    check(Number.isSafeInteger(ms), "BAD_CLOCK");
    return { ms, text: srtTimestamp(ms / 1000).replace(",", m[4]) };
  };
  for (let i = 0; i < blocks.length; i += 2) {
    const block = blocks[i];
    if (!block.trim() || (format === "vtt" && /^\uFEFF?(?:WEBVTT|NOTE|STYLE|REGION)\b/u.test(block))) continue;
    const m = /^(\uFEFF?\d+\r?\n)(\S+)([ \t]+-->[ \t]+)(\S+)(?=[ \t]*\r?\n[^\r\n])/u.exec(block);
    check(m, "BAD_BLOCK");
    const start = stamp(m[2]), end = stamp(m[4]);
    check(start.ms < end.ms, "BAD_INTERVAL");
    blocks[i] = m[1] + start.text + m[3] + end.text + block.slice(m[0].length);
    seen++;
  }
  check(seen === count && seen > 0, "CUE_COUNT");
  return blocks.join("");
}

function composition(text, doc, offset) {
  const events = parseAssEvents(text);
  const move = value => srtSecondsToAss((Math.round(assistToSeconds(value) * 100) + offset) / 100);
  const persistent = doc.persistentText;
  // An ASS timestamp is a centisecond. Enclose the entire program interval
  // for the persistent layer so a fractional-frame offset never loses a frame.
  const intro = doc.timeline.introSeconds;
  const interval = persistent ? {
    start: srtSecondsToAss(Math.floor(intro * 100 + 1e-9) / 100),
    end: srtSecondsToAss(Math.ceil((persistent.videoDuration + intro) * 100 - 1e-9) / 100),
  } : null;
  const times = ({ style, start, end }) => interval && style === "Title" ? interval : { start: move(start), end: move(end) };
  let index = 0;
  const shifted = text.replace(/^(Dialogue:[ \t]*\d+,)[^,]+,[^,]+,/gmu, (_, prefix) => {
    const { start, end } = times(events[index++]);
    return prefix + start + "," + end + ",";
  });
  const result = parseAssEvents(shifted);
  check(events.length && events.length === result.length && events.every((event, i) =>
    result[i].start === times(event).start && result[i].end === times(event).end
    && result[i].text === event.text && result[i].style === event.style), "ASS_READBACK");
  const dialogue = result.filter(event => event.style === "Sub");
  check(dialogue.length === doc.timeline.cues, "CUE_COUNT");
  const bounds = event => event ? { start: event.start, end: event.end } : null;
  doc.timeline.first = bounds(dialogue[0]);
  doc.timeline.last = bounds(dialogue.at(-1));
  if (persistent) {
    const before = events.filter(event => event.style === "Title"), after = result.find(event => event.style === "Title");
    const { name, ...style } = persistent.style;
    const binding = event => sha(STABLE_JSON({ event, style }));
    check(before.length === 1 && persistent.readback === true && persistent.startSeconds === 0
      && Number.isFinite(persistent.videoDuration) && persistent.videoDuration > 0
      && before[0].text === persistent.assText && before[0].start === persistent.start
      && before[0].end === persistent.end && persistent.assSha256 === sha(text)
      && persistent.compositionSha256 === binding(before[0]) && name === "Title"
      && text.split(/\r?\n/u).includes(styleLine(name, style)), "PERSISTENT_MISMATCH");
    Object.assign(persistent, bounds(after), { startSeconds: assistToSeconds(after.start), endSeconds: assistToSeconds(after.end),
      videoDuration: persistent.videoDuration + doc.timeline.introSeconds, coverage: "first-through-last-program-frame",
      clockBasis: "program-after-cover", compositionSha256: binding(after), assSha256: sha(shifted) });
  }
  for (const check of doc.checks) {
    if (check.kind === "persistent_text_readback" && persistent) check.detail = persistent;
    if (check.kind === "cue_count" && dialogue.length) Object.assign(check.detail, { first: dialogue[0].start, last: dialogue.at(-1).end });
  }
  return { shifted, cueCount: result.length };
}

export function offsetFilmSubtitles({ sidecar, introSeconds, quality, master }) {
  if (introSeconds === 0) return { sidecar, persistentText: null };
  check(Number.isFinite(introSeconds) && introSeconds > 0, "BAD_OFFSET");
  check(sidecar.manifest && sidecar.timelineOk && lstatSync(sidecar.dir).isDirectory(), "MANIFEST_REQUIRED");
  const manifest = basename(sidecar.manifest);
  check(resolve(sidecar.manifest) === resolve(sidecar.dir, manifest), "PATH");
  const original = read(sidecar.manifest);
  const doc = JSON.parse(original);
  check(doc.schemaVersion === "workloom.subtitle-sidecar/v1" && Array.isArray(doc.files)
    && doc.timeline?.readback?.ass === true && doc.timeline.introSeconds === undefined
    && doc.checks?.some(check => check.kind === "timeline_readback" && check.ok === true)
    && doc.checks.every(check => check.hard === false || check.ok === true), "MANIFEST_INVALID");
  const project = doc.name;
  check(project && basename(project) === project && manifest === project + ".subtitle-manifest.json"
    && resolve(sidecar.ass) === resolve(sidecar.dir, project + ".zh.ass")
    && (sidecar.srt ? resolve(sidecar.srt) === resolve(sidecar.dir, project + ".zh.srt") : doc.timeline.cues === 0), "PATH");
  const required = new Set([project + ".zh.ass", ...(sidecar.srt ? [project + ".zh.srt", project + ".vtt"] : []),
    ...(doc.timeline.secondaryCues ? [project + ".en.srt"] : [])]);
  const paths = doc.files.map(file => {
    check(required.delete(file.path) && file.format === file.path.split(".").at(-1), "PATH");
    const path = join(sidecar.dir, file.path);
    check(lstatSync(path).isFile(), "REGULAR_FILE_REQUIRED");
    return path;
  });
  check(required.size === 0, "MANIFEST_INCOMPLETE");
  const token = quality.begin("subtitles", "cover-intro-subtitles", [master, sidecar.manifest, ...paths],
    { mode: "cover-intro-offset", request: { introSeconds, sourceManifestSha256: sha(original) } });
  try {
    check(sha(read(sidecar.manifest)) === sha(original), "MANIFEST_CHANGED");
    const dir = mkdtempSync(join(sidecar.dir, ".cover-"));
    const outputs = [];
    const write = (name, content) => {
      const file = join(dir, name);
      writeFileSync(file, content, { flag: "wx", mode: 0o600 });
      check(sha(read(file)) === sha(content), "OUTPUT_CHANGED");
      outputs.push(file);
      return file;
    };
    doc.timeline.introSeconds = introSeconds;
    let cueCount = 0;
    for (const [index, file] of doc.files.entries()) {
      const data = read(paths[index]);
      check(sha(data) === file.sha256 && file.bytes === data.length, "INPUT_CHANGED");
      const text = data.toString("utf8");
      let content;
      if (file.format === "ass") {
        const result = composition(text, doc, Math.round(introSeconds * 100));
        content = result.shifted;
        cueCount = result.cueCount;
      } else {
        content = portable(text, file.format, Math.round(introSeconds * 1000),
          file.path === project + ".en.srt" ? doc.timeline.secondaryCues : doc.timeline.cues);
      }
      write(file.path, content);
      Object.assign(file, { sha256: sha(content), bytes: Buffer.byteLength(content) });
    }
    const target = write(manifest, JSON.stringify(doc, null, 2) + "\n");
    quality.finish(token, { outputs, execution: { cueCount, introSeconds, checks: [{ kind: "offset_readback", ok: true }] } });
    return { sidecar: { dir, srt: sidecar.srt ? join(dir, basename(sidecar.srt)) : null, ass: join(dir, basename(sidecar.ass)),
      manifest: target, timelineOk: true }, persistentText: doc.persistentText ?? null };
  } catch (error) {
    quality.abort(token);
    throw error;
  }
}
