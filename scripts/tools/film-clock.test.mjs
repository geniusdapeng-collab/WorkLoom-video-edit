/** Local-only regression fixtures. Media is generated for the test and never submitted. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { assertFilmClock, checkSourceClock, filmClock, readFilmClock } from '../../bundles/ai-video/connectors/post-bridge/film-clock.mjs';
import { inspectGenerationManifest } from './generation-quality.mjs';

const root = resolve(import.meta.dirname, '../..');
const ffmpeg = process.env.WL_FFMPEG || 'ffmpeg', ffprobe = process.env.WL_FFPROBE || 'ffprobe';
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const project = 'CLOCK';
function media(...args) {
  const result = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-n', ...args], { encoding: 'utf8', timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function fixture(t, durations, platform = '通用') {
  const dir = mkdtempSync(join(tmpdir(), 'film 时间轨-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work'), out = join(dir, 'delivery'), shots = join(dir, 'shots.json');
  const clips = join(work, 'clips', project), temp = join(dir, 'temp');
  mkdirSync(temp);
  const doc = {
    title: '古诗视听', aspect: '16:9', resolution: '480p',
    durationSeconds: durations.reduce((a,b) => a+b, 0),
    metadata: { brief: { platform, productionRequirements: { openWithCover: false, coverDelivery: 'none' } } },
    shots: durations.map((duration, index) => ({
      shotId: 'S' + (index + 1), duration, dialogue: [],
      scene: '湖中木舟', ...(index ? { action: '芦苇间露出一弯月色' } : { composition: '绿柳掩去桥上行人' }),
    })),
  };
  write(shots, doc);
  const sources = doc.shots.map(shot => join(clips, shot.shotId + '.mp4'));
  const prepare = (extra = 1) => {
    mkdirSync(clips, { recursive: true });
    for (const [i, duration] of durations.entries()) {
      const seconds = (duration * 24 + extra) / 24;
      media('-f', 'lavfi', '-i', `color=c=0x40${i + 21}50:s=854x480:r=24:d=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=${220 + i * 110}:sample_rate=48000:duration=${seconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', sources[i]);
    }
  };
  const env = {
    HOME: dir, TMPDIR: temp, PATH: process.env.PATH, LLM_PROVIDER: 'mock', WORKLOOM_FILM_BUDGET_RELAY: '1',
    WORKLOOM_BGM_DISCOVER: '0', WL_FFMPEG: ffmpeg, WL_FFPROBE: ffprobe,
  };
  const invoke = (stages, ...args) => {
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/tools/full-chain-film.mts',
      '--project', project, '--work-dir', work, '--out', out, '--shots', shots, '--stages', stages,
      '--assembly-mode', 'post-only', '--assembly-reason', '离线自动化测试合成输入', '--native-audio', '1',
      '--fps', '24', '--xfade', '0', '--no-danmaku', ...args], { env, cwd: root, encoding: 'utf8', timeout: 150_000 });
    assert.ifError(res.error);
    assert.equal(existsSync(join(work, 'video-submissions')), false);
    return { status: res.status, log: res.stdout + res.stderr };
  };
  const rows = () => readFileSync(join(work, 'logs', project, 'stages.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { dir, work, out, shots, sources, prepare, env, invoke, rows };
}

test('absolute frame boundaries conserve fractional cuts, selected transitions and audio samples', () => {
  const cut = filmClock(Array(6).fill(25 / 24), 30);
  assert.equal(cut.programmeFrames, 188);
  assert.equal(cut.shots.reduce((n, shot) => n + shot.samples, 0), 300800);
  const mixed = filmClock([5, 7, 10, 5, 3], 24, { overlapSeconds: .18, enteringShots: [2, 4] });
  assert.deepEqual(mixed.shots.map(shot => shot.startFrame), [0, 116, 284, 520, 640]);
  assert.equal(mixed.programmeFrames, 712);
  assert.throws(() => filmClock([], 24), /ARGUMENT/);
  assert.throws(() => filmClock([5, 0], 24), /DURATION/);
  assert.throws(() => filmClock([1, 1], 24, { declaredSeconds: 3 }), /TOTAL_CONFLICT/);
  assert.throws(() => filmClock([1, 1, 1], 24, { overlapSeconds: .5 }), /EXCEEDS_SHOT/);
  assert.throws(() => filmClock([1, 1], 24, { overlapSeconds: .01 }), /BELOW_ONE_FRAME/);
});

test('the clock rejects short, locked, audio-less and off-by-one inputs', () => {
  const target = filmClock([5], 24).shots[0];
  const source = { fps: 24, frames: 121, videoSeconds: 121 / 24, videoStart: 0, audioSeconds: 121 / 24, audioStart: 0 };
  assert.throws(() => checkSourceClock(source, target, 24, 'S1', { lockTrim: true }), /LOCKED/);
  assert.throws(() => checkSourceClock({ ...source, frames: 119 }, target, 24, 'S1'), /SOURCE_SHORT/);
  for (const audioSeconds of [null, 4.99]) assert.throws(() =>
    checkSourceClock({ ...source, audioSeconds }, target, 24, 'S1', { requireAudio: true }), /AUDIO_SHORT/);
  assert.throws(() => assertFilmClock(source, 120, 24), /VIDEO_CLOCK/);
  assert.throws(() => assertFilmClock({ ...source, audioSeconds: 5 }, 121, 24), /AUDIO_CLOCK/);
  assert.equal(checkSourceClock(source, target, 24, 'S1').trimmedFrames, 1);
});

test('five real clips, native audio, poem sidecars, burn and mix yield exactly 720 frames from 725', { timeout: 220_000 }, async t => {
  const f = fixture(t, [5, 7, 10, 5, 3]);
  f.prepare();
  const before = f.sources.map(digest);
  const poem = join(f.dir, '诗文.json'), track = join(f.work, '配乐.wav');
  write(poem, [{ start: .75, end: 4.83, text: '兰舟才过石桥东，' }, { start: 23, end: 30, text: '一弯新月泊芦丛。' }]);
  media('-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=2', track);
  const run = f.invoke('compose,subtitle,bgm,master', '--poem-track', poem, '--subtitle-mode', 'both', '--bgm-track', track);
  assert.equal(run.status, 0, run.log);
  const pointer = json(join(f.out, 'current.json')), manifest = json(pointer.manifest);
  const contract = manifest.generationQuality.frameContract;
  const composed = json(join(f.work, 'post', project, 'master-raw.av-sync.json'));
  assert.deepEqual(contract, composed.frameContract);
  assert.deepEqual(composed.measuredShots.map(s => s.source.frames), [121, 169, 241, 121, 73]);
  assert.deepEqual(composed.measuredShots.map(s => s.trimmedFrames), [1,1,1,1,1]);
  assert.deepEqual(composed.measuredShots.map(s => s.sha256), before);
  assert.deepEqual(composed.measuredShots.map(s => s.normalized.frames), [120, 168, 240, 120, 72]);
  assert.deepEqual(composed.measuredShots.map(s => s.normalized.audioSeconds), [5, 7, 10, 5, 3]);
  assert.deepEqual(composed.cuts.map(cut => cut.at), [5, 12, 22, 27]);
  assert.deepEqual(f.sources.map(digest), before);
  const master = readFilmClock(manifest.deliverable.path, ffprobe);
  assertFilmClock(master, 720, 24);
  assert.equal(master.audioSeconds, 30);
  const ass = readFileSync(join(pointer.releaseDir, 'subtitles', project + '.zh.ass'), 'utf8');
  assert.match(ass, /Style: Sub,LXGW WenKai,/);
  assert.match(ass, /0:00:00.75,0:00:04.83,Sub,.*兰舟才过石桥东/);
  assert.match(ass, /0:00:23.00,0:00:30.00,Sub,.*一弯新月泊芦丛/);
  const rows = f.rows();
  assert.ok(rows.filter(row => row.stage === 'subtitle').every(row => row.evidence.poemTrack.sha256 === digest(poem)));
  const hook = rows.find(row => row.stage === 'hook-audit').evidence;
  assert.equal(hook.platform, '通用');
  assert.equal(hook.windowSec, 5);
  assert.equal(hook.hook.type, 'visual-reveal');
  assert.equal(hook.hook.payoffShotId, 'S5');
  assert.equal(hook.hookSfxEnabled, false);
  assert.equal(hook.hard + hook.soft, 0);
  assert.equal(rows.find(row => row.stage === 'bgm').evidence.trackSha256, digest(track));
  assert.equal(manifest.bgm.postSelection.role, 'bgm-composer');
  assert.equal(manifest.bgm.postSelection.selectedBy, 'user-pinned-file');
  assert.equal(manifest.bgm.postSelection.track.sha256, digest(track));
  assert.deepEqual(manifest.bgm.postSelection.cutTimes, [5,12,22,27]);
  // A later metadata rewrite cannot legitimize a different clock.
  contract.programmeFrames += 1;
  const rejected = await inspectGenerationManifest({ root: pointer.releaseDir, manifest, bins: { ffmpeg, ffprobe } });
  assert.equal(rejected.passed, false);
  assert.ok(rejected.checks.some(check => check.kind.endsWith(':frame-contract') && !check.ok));
});

test('a short source is refused before publication without altering its bytes', { timeout: 60_000 }, t => {
  const f = fixture(t, [2]);
  f.prepare(-1);
  const before = f.sources.map(digest);
  const run = f.invoke('compose,master');
  assert.notEqual(run.status, 0);
  assert.match(run.log, /FILM_SOURCE_SHORT/);
  assert.deepEqual(f.sources.map(digest), before);
  assert.equal(existsSync(join(f.out, 'current.json')), false);
});

test('explicit platform wins over the frozen short-form platform and missing hook is still visible', t => {
  const f = fixture(t, [5], 'douyin');
  for (const [extra, seconds, hard] of [[[], 3, 1], [['--platform', '通用'], 5, 0]]) {
    const run = f.invoke('compose,master', '--dry-run', ...extra);
    assert.equal(run.status, 0, run.log);
    const hook = f.rows().findLast(row => row.stage === 'hook-audit').evidence;
    assert.equal(hook.windowSec, seconds);
    assert.equal(hook.hard, hard);
    assert.equal(hook.hook, null);
  }
});

test('invalid timeline or a sibling soundtrack behind a symlink fails before a stage starts', t => {
  const f = fixture(t, [3]);
  const file = join(f.dir, 'input.json');
  for (const [entries, expected] of [
    [[], /POEM_TRACK_EMPTY/],
    [[{ start: 0, end: 2, text: '石桥' }, { start: 1, end: 3, text: '岸柳' }], /POEM_TRACK_TIMING/],
    [[{ start: 0, end: .015, text: '岸柳' }], /POEM_TRACK_TIMING/],
    [[{ start: 0, end: 1, text: '{\\an8}诗' }], /POEM_TRACK_TEXT/],
    [[{ start: 0, end: 4, text: '越过片尾' }], /POEM_TRACK_OVERRUN/],
  ]) {
    write(file, entries);
    const run = f.invoke('compose,subtitle,master', '--poem-track', file);
    assert.notEqual(run.status, 0);
    assert.match(run.log, expected);
    assert.equal(existsSync(join(f.out, 'current.json')), false);
  }
  const other = join(f.dir, 'sibling.wav'), link = join(f.work, 'bed.wav');
  media('-f', 'lavfi', '-i', 'sine=frequency=900:duration=1', other);
  mkdirSync(f.work, { recursive: true });
  symlinkSync(other, link);
  const run = f.invoke('compose,bgm,master', '--bgm-track', link);
  assert.notEqual(run.status, 0);
  assert.match(run.log, /BGM_PATH_NOT_ALLOWED/);
  assert.equal(existsSync(join(f.work, 'post', project, 'master-raw.mp4')), false);
});

for (const kind of ['exit', 'signal']) test(`color processor ${kind} preserves both process results and source hash`, { timeout: 60_000 }, t => {
  const f = fixture(t, [1]);
  f.prepare();
  const wrapper = join(f.dir, 'ffmpeg.sh');
  writeFileSync(wrapper, `#!/bin/sh
case "$*" in
  *master-graded.mp4*) echo "offline grading fault" >&2
    ${kind === 'exit' ? 'exit 43' : 'kill -TERM $$'} ;;
  *) exec "$REAL_ENCODER" "$@" ;;
esac
`);
  chmodSync(wrapper, 0o700);
  f.env.REAL_ENCODER = ffmpeg;
  f.env.WL_FFMPEG = wrapper;
  const run = f.invoke('compose,color,master', '--color-mode', 'grade');
  assert.notEqual(run.status, 0);
  assert.match(run.log, /COLOR_UNVERIFIED/);
  const row = f.rows().findLast(candidate => candidate.stage === 'color');
  assert.equal(row.ok, false);
  assert.equal(row.evidence.selected, null);
  assert.equal(row.evidence.inputSha256, digest(join(f.work, 'post', project, 'master-raw.mp4')));
  assert.equal(row.evidence.failure.status, 3);
  assert.equal(row.evidence.failure.subprocess.status, kind === 'exit' ? 43 : null);
  assert.equal(row.evidence.failure.subprocess.signal, kind === 'signal' ? 'SIGTERM' : null);
  assert.equal(existsSync(join(f.out, 'current.json')), false);
});

test('Film refuses retired recipe and composition flags before touching media', t => {
  const f = fixture(t, [4]);
  for (const flags of [['--bgm-source-policy', 'compose-only'], ['--bgm', 'best'], ['--bgm=compose']]) {
    const run = f.invoke('compose,bgm,master', ...flags);
    assert.notEqual(run.status, 0);
    assert.match(run.log, /BGM_POST_AGENT_REQUIRED/);
    assert.equal(existsSync(join(f.work, 'post', project, 'master-raw.mp4')), false);
  }
});
