/**
 * Offline BGM 配乐师 for Film and material editing. Selection is read-only. The
 * caller pins the result in the current job and sends that same file to mix.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface PostMusicRequest {
  promptText: string;
  durationSec: number;
  cutTimes?: readonly number[];
  platform?: string;
  genre?: string;
  mood?: string;
  style?: string;
  packDir?: string;
  libraryDir?: string;
  excludeIds?: readonly string[];
  trackId?: string;
  /** The caller verifies the user-selected job file and allowed path before entry. */
  pinnedFile?: { path: string; sha256: string };
  section?: "auto" | "calm" | "climax" | "full";
  env?: NodeJS.ProcessEnv;
}

export interface PostMusicSelection {
  trackId: string;
  title: string;
  path: string;
  sha256: string;
  trackLicense: string;
  trackSource: string;
  bpm: number | null;
  sectionStartSec: number;
  sectionEndSec: number;
  musicLevelDb: number;
  duckingDb: number;
  policy: "keep-all" | "keep-dialogue";
  receipt: Record<string, unknown>;
  libraryTrack: Record<string, unknown>;
}

type Track = Record<string, unknown> & {
  id: string; title?: string; localPath: string; libraryRoot: string; libraryKind: string;
  license: string; licenseReviewed?: boolean; licenseNote?: string; licenseSource?: string;
  source?: string; sha256?: string; durationSec?: number; style?: string; bpm?: number;
  tags?: string[]; genre?: string; mood?: string; energyScore?: number;
};
type Match = { score: number; reasons: string[]; verdict?: string };
const bridge = new URL("../../../bundles/ai-video/connectors/", import.meta.url);
const scoreRole = "bgm-composer";
const ownerLabel = "机主提供的可商用纯音乐包，按机主声明登记，未随包提供逐曲上游许可文件。";
const inside = (root: string, file: string) => {
  const part = relative(root, file);
  return part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
};
const normalized = (dir: string) => existsSync(dir) ? realpathSync(dir) : resolve(dir);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const round = (value: number) => Math.round(value * 100) / 100;

/** Use the compiled clock where available. A dissolve starts before the outgoing clip ends. */
export function postMusicTiming(
  segments: readonly { durationSeconds: number }[],
  transitions: readonly { cutIndex: number; durationSeconds: number }[] = [],
  direction?: { clock: readonly { startSeconds: number }[]; expectedOutputSeconds: number } | null,
) {
  if (direction) return { durationSec: direction.expectedOutputSeconds, cutTimes: direction.clock.slice(1).map(item => item.startSeconds) };
  const overlaps = new Map(transitions.map(cut => [cut.cutIndex, cut.durationSeconds]));
  const cutTimes: number[] = [];
  let cursor = 0;
  for (const [index, segment] of segments.entries()) {
    cursor -= overlaps.get(index) ?? 0;
    if (index) cutTimes.push(Number(cursor.toFixed(6)));
    cursor += segment.durationSeconds;
  }
  return { durationSec: Number(cursor.toFixed(6)), cutTimes };
}

export async function selectBgmForPost(input: PostMusicRequest): Promise<PostMusicSelection> {
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0) throw new Error("BGM_DURATION_INVALID");
  const durationSec = input.durationSec;
  const direct = input.pinnedFile;
  if (direct && input.trackId?.trim()) throw new Error("BGM_PIN_CONFLICT");
  if (direct && (!isAbsolute(direct.path) || !existsSync(direct.path) || !lstatSync(direct.path).isFile()
      || !/^[0-9a-f]{64}$/.test(direct.sha256))) throw new Error("BGM_PIN_INVALID");
  const promptText = [input.promptText, input.genre, input.mood].filter(Boolean).join("\n").trim();
  if (!promptText) throw new Error("BGM_BRIEF_REQUIRED");
  const cuts = [...new Set(input.cutTimes ?? [])].sort((a, b) => a - b);
  if (cuts.some(at => !Number.isFinite(at) || at <= 0 || at >= durationSec)) throw new Error("BGM_CUT_OUT_OF_RANGE");

  const [core, briefEngine, tag, post, measure] = await Promise.all([
    import(new URL("bgm-bridge/core.mjs", bridge).href),
    import(new URL("bgm-bridge/brief.mjs", bridge).href),
    import(new URL("bgm-bridge/tag.mjs", bridge).href),
    import(new URL("post-bridge/core.mjs", bridge).href),
    import(new URL("bgm-bridge/measure.mjs", bridge).href),
  ]);
  const env: NodeJS.ProcessEnv = { ...(input.env ?? process.env), WORKLOOM_BGM_DISCOVER: "0" };
  const home = env.HOME || homedir();
  const owner = join(home, "Downloads", "1200可商用纯音乐");
  const pack = resolve(input.packDir || owner);
  const configuredLibrary = input.libraryDir || env.WORKLOOM_BGM_LIBRARY_DIR;
  const useOwnerPack = !direct && !configuredLibrary && pack === resolve(owner);
  if (!direct && (input.packDir || useOwnerPack) && existsSync(pack) && !lstatSync(pack).isDirectory()) {
    throw new Error("BGM_PACK_INVALID: " + pack);
  }
  const library = direct ? "" : configuredLibrary || (existsSync(join(pack, "tracks.json")) ? pack : "");
  if (library) env.WORKLOOM_BGM_LIBRARY_DIR = resolve(library);
  env.WORKLOOM_BGM_HOME ||= join(home, ".workloom-bgm");
  const bins = measure.resolveBinaries(env);
  const { result: { brief, suggestedRecipe, energyCurve } } = await core.callTool(
    "bgmread.brief", { prompt_text: promptText, duration_sec: durationSec, platform: input.platform }, { env, bins },
  );
  if (brief.noMusic) throw new Error("BGM_DISABLED_BY_BRIEF");
  const recipeCatalog = core.loadRecipes().recipes;
  const baseBpm = Math.round((suggestedRecipe?.bpm || 100) * brief.bpmScale);
  const tempo = core.deriveTempoFromCuts({ baseBpm, cuts: [0, ...cuts, durationSec].map(at => ({ at })) });
  const style = input.style?.trim() || "";
  const variant = { bgm: { style, mood: input.mood || brief.mood.join("/") } };
  const hints = { targetBpm: tempo.bpm, filmSeconds: durationSec,
    themeTokens: [...brief.genreTags, ...brief.mood, input.genre || "", ...promptText.split(/[\s，。、]+/u)] };
  const inventory = (direct ? { tracks: [], sources: [] } : core.loadAllLocalTracks(env)) as { tracks: Track[]; sources: { kind: string; tracks: number; dir: string }[] };
  const packRoot = direct ? "" : normalized(pack);
  const roots = direct ? [] : [packRoot, normalized(env.WORKLOOM_BGM_HOME), ...inventory.sources.map(s => normalized(s.dir))];
  const excluded = new Set(input.excludeIds);
  const rejected: Record<string, number> = {};
  const skip = (why: string) => { rejected[why] = (rejected[why] ?? 0) + 1; };
  const eligible: Track[] = [];
  if (direct) {
    const file = realpathSync(direct.path);
    eligible.push({
      id: "user-" + direct.sha256.slice(0, 24), title: basename(file, extname(file)), localPath: file, sha256: direct.sha256,
      libraryKind: "user-provided", libraryRoot: dirname(file), license: "user-provided-unverified", licenseReviewed: false,
      licenseNote: "用户指定的本次作业配乐，未核验商用授权，不纳入公共曲库。", source: file,
    });
  }
  for (const track of inventory.tracks) {
    if (!track.localPath || !existsSync(track.localPath)) { skip("missing"); continue; }
    const file = realpathSync(track.localPath);
    if (!roots.some(root => inside(root, file)) || lstatSync(track.localPath).isSymbolicLink()
        || !statSync(file).isFile() || !tag.AUDIO_EXTENSIONS.has(extname(file).toLowerCase())) { skip("path"); continue; }
    if (core.licenseInfo(track.license).commercial !== true || track.licenseReviewed === false) { skip("license"); continue; }
    eligible.push({ ...track, localPath: file });
  }
  // A tagged pack has already been culled for licensing, duplicates and audio
  // defects. Never recreate a rejected track from the same directory by name.
  const indexedPack = !!library || inventory.tracks.some(t => t.localPath && inside(packRoot, resolve(t.localPath)));
  let scanned = 0;
  if (useOwnerPack && !indexedPack && existsSync(pack)) {
    const files: string[] = tag.listAudioFiles(pack, { recursive: true });
    scanned = files.length;
    for (const file of files) {
      if (lstatSync(file).isSymbolicLink() || !inside(packRoot, realpathSync(file))) { skip("path"); continue; }
      const rel = relative(pack, file);
      const hint = tag.folderHintFor(rel);
      eligible.push({
        id: "owner-" + digest(rel).slice(0, 24), title: basename(file, extname(file)), localPath: file,
        libraryKind: "owner-pack", libraryRoot: packRoot, license: "royalty-free", licenseNote: ownerLabel,
        licenseSource: packRoot, style: hint?.style, genre: hint?.genre, mood: hint?.mood, tags: [rel],
      });
    }
  }
  const rank = (track: Track) => {
    const briefScore: Match = briefEngine.scoreTrackAgainstBrief({ track, brief, recipeCatalog });
    const editScore: Match = direct
      ? { score: 0, reasons: ["用户指定本次作业的音频文件，不进行曲库排名。"] }
      : post.scoreTrackForVariant(track, variant, hints);
    const styleHit = !!style && (style === track.style || track.tags?.includes(style) === true);
    const score = round(briefScore.score * 0.55 + (editScore.score / 93 * 100) * 0.45);
    return { track, briefScore, editScore, score, styleHit };
  };
  type Ranked = ReturnType<typeof rank>;
  const compare = (a: Ranked, b: Ranked) => Number(excluded.has(a.track.id)) - Number(excluded.has(b.track.id))
    || Number(b.styleHit) - Number(a.styleHit)
    || Number((b.track.durationSec ?? durationSec) >= durationSec) - Number((a.track.durationSec ?? durationSec) >= durationSec)
    || b.score - a.score || a.track.id.localeCompare(b.track.id, "en");
  const pinned = direct ? eligible[0]!.id : input.trackId?.trim();
  const ranked = eligible.filter(t => !pinned || t.id === pinned).map(rank).filter(entry => {
    if (entry.briefScore.verdict === "rejected" && !pinned) { skip("brief"); return false; }
    return true;
  }).sort(compare);
  const notes: string[] = [];
  let measured = 0;
  for (const curated of [false, true]) {
    const pool = ranked.filter(entry => (entry.track.libraryKind === "local-curated") === curated);
    if (curated && pool.length) notes.push("无可用本地候选，改用随仓授权精选库。");
    // An unindexed owner pack may contain thousands of songs. Rank every
    // folder hint first, measure a shortlist, then re-score using audio data.
    const shortlist: Ranked[] = [];
    for (const entry of pool) {
      const t = entry.track;
      if (t.libraryKind !== "owner-pack") {
        shortlist.push(entry);
      } else {
        try {
          const measurement = await tag.measureTrack({ input: t.localPath, bins, maxSeconds: Math.min(180, Math.max(45, durationSec)) });
          measured++;
          const filters = tag.applyHardFilters(measurement, { ...tag.DEFAULT_FILTERS,
            minDurationSec: Math.min(tag.DEFAULT_FILTERS.minDurationSec, durationSec) });
          if (!filters.keep) { skip("audio-filter"); continue; }
          const relativePath = relative(pack, t.localPath);
          const tags = tag.classifyTrack({ measurement, relativePath });
          const metadata = tag.buildIndexEntry({ measurement, tags, root: pack, relativePath,
            license: t.license, licenseNote: t.licenseNote, licenseSource: t.licenseSource, index: measured });
          const scored = rank({ ...t, ...metadata, id: t.id });
          if (scored.briefScore.verdict === "rejected" && !pinned) { skip("brief"); continue; }
          shortlist.push(scored);
          if (shortlist.length >= 8) break;
        } catch (error) {
          skip("measure");
          if (notes.length < 5) notes.push(t.id + ": " + String(error));
        }
      }
    }
    shortlist.sort(compare);
    for (const winner of shortlist) {
      const { track } = winner;
      const path = track.localPath;
      const sha256 = await measure.sha256File(path);
      if (track.sha256 && track.sha256 !== sha256) {
        if (direct) throw new Error("BGM_TRACK_CHANGED: " + track.id);
        skip("hash"); continue;
      }
      let structure;
      try {
        structure = await core.analyzeStructure({ input: path, bins });
      } catch (error) {
        skip("decode");
        if (notes.length < 5) notes.push(track.id + ": " + String(error));
        continue;
      }
      if (await measure.sha256File(path) !== sha256) throw new Error("BGM_TRACK_CHANGED: " + track.id);
      const policy = brief.audioPolicy === "keep-all" ? "keep-all" : "keep-dialogue";
      const mode = input.section ?? (brief.energyLevel === "low" ? "calm" : "auto");
      const plan = core.chooseSection({ structure, mode, filmDurationSec: durationSec });
      const length = Number(structure.probeDurationSec);
      if (!(length > 0)) { skip("duration"); continue; }
      const sectionStartSec = mode === "full" ? 0 : Math.max(0, Math.min(plan.chosen?.startSec ?? 0, length - durationSec));
      const sectionEndSec = mode === "full" ? length : Math.min(length, sectionStartSec + durationSec);
      const musicLevelDb = suggestedRecipe?.recommendedLevelDb ?? -26;
      const duckingDb = suggestedRecipe?.duckingDb ?? 12;
      const bpm = Number.isFinite(track.bpm) && Number(track.bpm) > 0 ? Number(track.bpm) : structure.tempo?.bpm ?? null;
      const title = track.title || track.id;
      const trackSource = track.licenseSource || track.source || track.libraryRoot;
      const license = core.licenseInfo(track.license);
      const libraryTrack = { ...track, file: path, sha256, durationSec: length, bpm, source: track.source ?? trackSource };
      if (excluded.has(track.id)) notes.push("可用曲目不足，复用已选曲目。");
      if (!pinned && style && !winner.styleHit) notes.push("可用候选未精确命中指定风格，按简报和剪辑匹配。");
      return {
        trackId: track.id, title, path, sha256, trackLicense: track.license, trackSource, bpm,
        sectionStartSec, sectionEndSec, musicLevelDb, duckingDb, policy, libraryTrack,
        receipt: {
          role: scoreRole, selectedBy: direct ? "user-pinned-file" : "bgm-agent-scored", picked: track.id, title, style,
          track: { id: track.id, path, sha256, title, bpm, durationSec: length, source: trackSource },
          libraryKind: track.libraryKind, libraryTotal: inventory.tracks.length + scanned, scanned, measured,
          sources: inventory.sources, rejected, notes, license: track.license, licenseInfo: license,
          licenseNote: track.licenseNote ?? null, attribution: core.buildAttribution(libraryTrack),
          brief, energyCurve, filmSeconds: durationSec, cutTimes: cuts, targetBpm: tempo.bpm, tempo,
          score: direct ? null : winner.score,
          reasons: direct ? winner.editScore.reasons : [...winner.briefScore.reasons, ...winner.editScore.reasons],
          scoring: { briefWeight: 0.55, editWeight: 0.45, pinned: !!pinned, preferredStyle: style, eligible: ranked.length },
          candidates: direct ? [] : shortlist.slice(0, 5).map(c => ({ id: c.track.id, score: c.score, styleHit: c.styleHit,
            briefScore: c.briefScore.score, editScore: c.editScore.score, reasons: [...c.briefScore.reasons, ...c.editScore.reasons] })),
          analysis: { analyzedSec: structure.analyzedSec, truncated: structure.truncated, tempo: structure.tempo,
            method: structure.structure?.method, segments: structure.structure?.segments?.length ?? 0 },
          section: { mode, startSec: sectionStartSec, endSec: sectionEndSec, reason: plan.reason },
          mix: { musicLevelDb, duckingDb, policy }, qualityReviewed: false,
        },
      };
    }
  }
  throw new Error("BGM_NO_AUTHORIZED_TRACK: " + JSON.stringify({ pinned, rejected, notes }));
}
