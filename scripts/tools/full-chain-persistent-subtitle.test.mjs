import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { callTool, parseAssEvents, plan, renderSticker } from '../../bundles/ai-video/connectors/subtitle-bridge/core.mjs';

const ROOT = resolve(import.meta.dirname, '../..'), CLI = join(ROOT, 'scripts/tools/full-chain-film.mts');
const FFMPEG = process.env.WL_FFMPEG || process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.WL_FFPROBE || process.env.FFPROBE_PATH || 'ffprobe';
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const invoke = (args, env = {}) => spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
  cwd: ROOT, env: { ...process.env, WL_FFMPEG: FFMPEG, WL_FFPROBE: FFPROBE,
    PATH: `${dirname(process.execPath)}:${process.env.PATH || ''}`, ...env },
  encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024,
});
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const walk = dir => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const file = join(dir, entry.name); return entry.isDirectory() ? walk(file) : [file];
}) : [];

test('persistent fullchain rejects missing, duplicate, malformed and title/intro conflicts before any output or source read', t => {
  const root = mkdtempSync(join(tmpdir(), 'persistent-early-guard-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, 'output'), work = join(root, 'work');
  for (const [extra, expected] of [
    [['--subtitle-persistent-text'], /PERSISTENT_SUBTITLE_TEXT_REQUIRED/],
    [['--subtitle-persistent-text=文字'], /PERSISTENT_SUBTITLE_TEXT_REQUIRED/],
    [['--subtitle-persistent-text', ' '], /bad_request|持续字幕/],
    [['--subtitle-persistent-text', 'x\ny'], /bad_request|持续字幕/],
    [['--subtitle-persistent-text', 'x'.repeat(121)], /bad_request|持续字幕/],
    [['--subtitle-persistent-text', '文字', '--subtitle-persistent-text', '重复'], /PERSISTENT_SUBTITLE_OPTION_DUPLICATE/],
    [['--subtitle-persistent-text', '文字'], /PERSISTENT_SUBTITLE_TITLE_CONFLICT/],
    [['--subtitle-persistent-text', '文字', '--no-title-card', '--no-open-with-cover', '--opening-title', '装饰'], /PERSISTENT_SUBTITLE_TITLE_CONFLICT/],
    [['--subtitle-persistent-style-json'], /PERSISTENT_SUBTITLE_STYLE_REQUIRED/],
    [['--subtitle-persistent-style-json', '{"outlinePx":2,"sideMarginPx":65}'], /持续字幕样式/],
    [['--subtitle-persistent-text', '文字', '--subtitle-persistent-style-json', '{"outlinePx":2,"sideMarginPx":65,"alignment":2}'], /持续字幕样式/],
    [['--subtitle-persistent-text', '文字', '--subtitle-persistent-anchor', 'bottom-center', '--subtitle-persistent-style-json', '{"outlinePx":2,"sideMarginPx":65}'], /不能与底部版式共用/],
    [['--subtitle-persistent-text', '文字', '--subtitle-persistent-anchor', 'bottom-center', '--subtitle-persistent-style-json', '{"fontSizePx":58.5}'], /持续字幕样式/],
    [['--subtitle-persistent-text', '文字', '--subtitle-persistent-anchor', 'bottom-center', '--subtitle-persistent-style-json', '{"fontSizePx":58,"alignment":2}'], /持续字幕样式/],
    [['--subtitle-persistent-text', '文字', '--subtitle-persistent-style-json', '{"fontSizePx":58}'], /持续字幕样式/],
  ]) {
    const result = invoke(['--shots', join(root, 'unread-source.json'), '--out', out, '--work-dir', work, ...extra]);
    assert.notEqual(result.status, 0); assert.match(result.stdout + result.stderr, expected);
    assert.equal(existsSync(work), false); assert.equal(existsSync(out), false);
  }
});

test('persistent text may coexist with a silent cover intro; only the title-card conflict remains', t => {
  const root = mkdtempSync(join(tmpdir(), 'persistent-cover-intro-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = invoke(['--shots', join(root, 'missing-source.json'), '--out', join(root, 'out'), '--work-dir', join(root, 'work'),
    '--subtitle-persistent-text', '文字', '--no-title-card']);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout + result.stderr, /PERSISTENT_SUBTITLE_INTRO_CONFLICT/);
});

test('persistent fullchain requires its subtitle consumer before creating work or output directories', t => {
  const root = mkdtempSync(join(tmpdir(), 'persistent-stage-guard-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const shots = join(root, 'shots.json'), work = join(root, 'work'), out = join(root, 'out');
  writeFileSync(shots, JSON.stringify({ title: '真实需求', durationSeconds: 1, aspect: '9:16', resolution: '720p',
    shots: [{ shotId: 'S1', duration: 1, dialogue: [] }] }));
  const original = sha(shots);
  const result = invoke(['--shots', shots, '--out', out, '--work-dir', work, '--stages', 'compose,master',
    '--subtitle-persistent-text', '持续文字', '--no-title-card', '--no-open-with-cover']);
  assert.notEqual(result.status, 0); assert.match(result.stdout + result.stderr, /PERSISTENT_SUBTITLE_STAGE_REQUIRED/);
  assert.equal(existsSync(work), false); assert.equal(existsSync(out), false); assert.equal(sha(shots), original);
});

function fixture(t, {
  dialogue = [{ speaker: '原片人物', text: '保留原片全部台词' }], hasPriorHistory = true,
  resolution = '720p', duration = 1.4, colour = 'black', clipCount = 1, sourceFps = 25,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'persistent 正式全链-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = 'PERSISTENT-OFFLINE', work = join(root, 'work'), out = join(root, 'out');
  const logs = join(work, 'logs', project), clips = join(work, 'clips', project);
  for (const dir of [logs, clips]) mkdirSync(dir, { recursive: true });
  const clipFiles = Array.from({ length: clipCount }, (_, index) => join(clips, `S${index + 1}.mp4`));
  const clip = clipFiles[0];
  const prompt = join(root, 'issued-prompt.txt'), shots = join(root, 'shots.json'), keys = join(root, 'empty.env');
  const dimensions = resolution === '1080p' ? '1080x1920' : '360x640';
  for (const [index, file] of clipFiles.entries()) {
    const media = spawnSync(FFMPEG, ['-hide_banner', '-v', 'error', '-n', '-f', 'lavfi',
      '-i', `color=c=${colour}:s=${dimensions}:r=${sourceFps}:d=${duration}`,
      '-f', 'lavfi', '-i', `sine=frequency=${417 + index}:sample_rate=48000:duration=${duration}`, '-map', '0:v', '-map', '1:a',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file],
    { encoding: 'utf8', timeout: 30000 });
    assert.equal(media.status, 0, media.stderr);
  }
  writeFileSync(prompt, 'Already issued provider prompt; immutable in all postprocessing tests.'); writeFileSync(keys, '');
  writeFileSync(shots, JSON.stringify({ title: '完整作品', durationSeconds: Number((duration * clipCount).toFixed(6)), aspect: '9:16', resolution,
    eraProfile: { storyDate: '2026-10-07' }, shots: clipFiles.map((_, index) => ({ shotId: `S${index + 1}`, duration,
      dialogue, motion: '既有动作', scene: '既有场景' })) }));
  const network = join(root, 'network.log'), preloader = join(root, 'deny-network.cjs'); writeFileSync(network, '');
  writeFileSync(preloader, `const fs=require('node:fs');const deny=k=>{fs.appendFileSync(${JSON.stringify(network)},k+'\\n');throw new Error('OFFLINE_NETWORK_FORBIDDEN:'+k)};globalThis.fetch=()=>deny('fetch');for(const n of ['node:http','node:https']){const m=require(n);m.request=()=>deny(n+'.request');m.get=()=>deny(n+'.get')};
    if(process.env.WORKLOOM_TEST_TAMPER_PERSISTENT_PROOF==='1'){const write=fs.writeFileSync;fs.writeFileSync=function(file,data,...options){if(String(file).includes('processor-')&&String(file).endsWith('.json')){const doc=JSON.parse(String(data));const proof=doc.manifest?.persistentText??doc.persistentText;if(proof){proof.assText='not the requested text';data=JSON.stringify(doc)}}return write.call(this,file,data,...options)}}`);
  const env = { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${JSON.stringify(preloader)}`,
    WORKLOOM_BGM_DISCOVER: '0', WORKLOOM_COLOR_CACHE_DIR: join(root, 'color-cache'), WORKLOOM_SUBTITLE_CACHE_DIR: join(root, 'subtitle-cache') };
  const setupCode = `import fs from 'node:fs';import path from 'node:path';
    import {loadOrCreateFilmAuthorContext} from './packages/video-studio/src/film-contracts.ts';
    import {createLineageReceipt,productionHash} from './packages/video-studio/src/production-lineage.ts';
    const x=JSON.parse(process.argv[1]),doc=JSON.parse(fs.readFileSync(x.shots));
    const author=loadOrCreateFilmAuthorContext({path:path.join(x.logs,'project-context.json'),projectId:x.project,eraProfile:doc.eraProfile});
    const {shots,durationSeconds,...common}=doc;const sourceHash=productionHash({source:{...common,shot:shots[0]},brief:null,sceneBible:null,eraProfile:author.eraProfile,aspect:'9:16',resolution:doc.resolution,fps:30});
    const lineage=createLineageReceipt({projectId:x.project,sourceHash,runId:'issued-source-run',stage:'shot',shotId:'S1',recipe:{component:'issued-source'},status:'failed',inputs:[x.prompt],outputs:[x.clip]});
    fs.writeFileSync(path.join(x.logs,'stages.jsonl'),JSON.stringify({at:'2026-10-01T00:00:00.000Z',stage:'shot',shotId:'S1',invoked:true,ok:false,cached:false,degraded:false,artifact:x.clip,verdict:{approved:false,reason:'historical quality judgment'},evidence:{taskId:'issued-task-offline-fixture',qualityScore:1},lineage})+'\\n');`;
  const history = join(logs, 'stages.jsonl');
  if (hasPriorHistory) {
    const setup = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', setupCode,
      JSON.stringify({ shots, logs, project, prompt, clip })], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(setup.status, 0, setup.stderr);
  } else writeFileSync(history, '');
  return { root, work, out, logs, project, clip, clipFiles, prompt, shots, keys, network, env, history, resolution,
    originals: [...clipFiles, prompt, shots].map(file => ({ file, sha256: sha(file) })), oldHistory: readFileSync(history) };
}
function run(f, text, env = {}, {
  stages = "compose,subtitle,master", postOnly = false, acceptMotionBaseline = false, brief, platform,
  coverPlan, coverHero, anchor, style, prepend = false, subtitleMode = 'both',
} = {}) {
  return invoke(['--shots', f.shots, '--project', f.project, '--work-dir', f.work, '--out', f.out, '--keys-file', f.keys,
    '--resolution', f.resolution, '--route-kind', 'narrative', '--stages', stages, '--xfade', '0', '--cut-transition', '',
    '--subtitle-mode', subtitleMode, ...(prepend ? ['--cover-intro-seconds', '0.6'] : ['--no-open-with-cover']), '--no-title-card', '--no-danmaku', '--no-bgm',
    ...(platform === undefined ? [] : ['--platform', platform]),
    ...(coverPlan === undefined ? [] : ['--cover-plan', coverPlan]),
    ...(coverHero === undefined ? [] : ['--cover-hero', coverHero]),
    ...(brief === undefined ? [] : ['--brief', brief]),
    ...(acceptMotionBaseline ? ['--accept-rejected', 'G-INT1'] : []),
    ...(postOnly ? ['--assembly-mode', 'post-only', '--assembly-reason', '已有原片完成本地后期'] : []),
    ...(text === null ? [] : ['--subtitle-persistent-text', text]),
    ...(anchor === undefined ? [] : ['--subtitle-persistent-anchor', anchor]),
    ...(style === undefined ? [] : ['--subtitle-persistent-style-json', JSON.stringify(style)])], { ...f.env, ...env });
}
function originals(f) {
  for (const item of f.originals) assert.equal(sha(item.file), item.sha256, item.file);
  assert.ok(readFileSync(f.history).subarray(0, f.oldHistory.length).equals(f.oldHistory));
  assert.equal(readFileSync(f.network, 'utf8'), '');
  assert.equal(walk(f.root).filter(file => /(?:asr|tts|voiced)(?:[.-]|\/)/i.test(file)).length, 0);
}

test('persistent fullchain publishes real burn and complete ASS, binds actual clock, and invalidates changed text lineage without model calls', { timeout: 180000 }, t => {
  const f = fixture(t), baseline = run(f, null);
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr); originals(f);
  const defaultSrt = readFileSync(join(f.work, 'post', f.project, 'subtitle.srt'));
  const defaultSidecarDir = join(f.work, 'post', f.project, 'subtitles');
  const defaultSidecars = ['.zh.srt', '.vtt'].map(suffix => ({ suffix, bytes: readFileSync(join(defaultSidecarDir, f.project + suffix)) }));
  const first = run(f, '赛道专用 不可上路');
  assert.equal(first.status, 0, first.stdout + first.stderr); originals(f);
  const pointer = readJson(join(f.out, 'current.json')), manifest = readJson(pointer.manifest);
  const proof = manifest.subtitles.persistentText;
  assert.equal(proof.text, '赛道专用 不可上路'); assert.equal(proof.startSeconds, 0); assert.equal(proof.readback, true);
  assert.equal(manifest.subtitles.portableSidecars, 'dialogue-only'); assert.ok(existsSync(manifest.deliverable.path));
  const ass = readFileSync(manifest.subtitles.compositionAss, 'utf8'), event = parseAssEvents(ass).filter(event => event.style === 'Title');
  assert.equal(event.length, 1); assert.equal(event[0].text, proof.assText); assert.equal(event[0].end, proof.end);
  assert.equal(sha(manifest.subtitles.compositionAss), proof.assSha256);
  assert.ok(proof.endSeconds >= proof.videoDuration && proof.endSeconds <= proof.videoDuration + .01 + 1e-9);
  assert.deepEqual(readFileSync(join(f.work, 'post', f.project, 'subtitle.srt')), defaultSrt);
  for (const sidecar of defaultSidecars) assert.deepEqual(readFileSync(join(dirname(manifest.subtitles.compositionAss), f.project + sidecar.suffix)), sidecar.bytes);
  const rows = () => readFileSync(f.history, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const firstRow = rows().filter(row => row.stage === 'subtitle' && row.evidence?.mode === 'burn').at(-1);
  assert.equal(firstRow.evidence.persistentMatchesSidecar, true);
  const second = run(f, '另一条持续文字'); assert.equal(second.status, 0, second.stdout + second.stderr); originals(f);
  const current = readJson(readJson(join(f.out, 'current.json')).manifest);
  assert.equal(current.subtitles.persistentText.text, '另一条持续文字');
  const secondRow = rows().filter(row => row.stage === 'subtitle' && row.evidence?.mode === 'burn').at(-1);
  assert.notEqual(secondRow.lineage.recipeHash, firstRow.lineage.recipeHash);
  assert.notEqual(secondRow.evidence.persistentText.compositionSha256, proof.compositionSha256);
  assert.equal(secondRow.cached, false);
});

test('persistent renderer failure or altered proof cannot publish a completion pointer or mutate source material', { timeout: 120000 }, t => {
  const f = fixture(t), impossible = join(f.root, 'missing-renderer');
  const result = run(f, '赛道专用 不可上路', { WORKLOOM_SUBTITLE_FFMPEG_PATH: impossible });
  assert.notEqual(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout + result.stderr, /SUBTITLE_SIDECAR_FAILED|ffmpeg|ENOENT/i);
  assert.equal(existsSync(join(f.out, 'current.json')), false); originals(f);
  const tampered = run(f, '赛道专用 不可上路', { WORKLOOM_TEST_TAMPER_PERSISTENT_PROOF: '1' });
  assert.notEqual(tampered.status, 0, tampered.stdout + tampered.stderr);
  assert.match(tampered.stdout + tampered.stderr, /SUBTITLE_SIDECAR_FAILED|persistent text readback/i);
  assert.equal(existsSync(join(f.out, 'current.json')), false); originals(f);
});

test('Film post-only draft retains exact persistent text with no dialogue, stale sidecars or provider calls', { timeout: 180000 }, t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false });
  const staleDir = join(f.work, 'post', f.project, 'subtitles');
  mkdirSync(staleDir, { recursive: true });
  const stale = ['.zh.srt', '.en.srt', '.vtt', '.zh.ass'].map(suffix => join(staleDir, f.project + suffix));
  stale.push(join(f.work, 'post', f.project, 'subtitle.srt'));
  for (const file of stale) writeFileSync(file, 'historical dialogue should never be picked up');
  const text = 'AI剧情演绎｜封闭赛道';
  const result = run(f, text, {}, { postOnly: true });
  assert.equal(result.status, 0, result.stdout + result.stderr); originals(f);
  const pointer = readJson(join(f.out, 'current.json')), manifest = readJson(pointer.manifest);
  const assFile = manifest.subtitles.compositionAss, proof = manifest.subtitles.persistentText;
  assert.equal(manifest.coverProof?.mode, 'draft');
  assert.equal(manifest.publish.completeVideo, false);
  assert.deepEqual(manifest.publish.recommended, []);
  assert.equal(sha(manifest.deliverable.path), manifest.deliverable.sha256);
  assert.equal(manifest.subtitles.portableSidecars, 'not-applicable-no-dialogue');
  assert.equal(proof.text, text); assert.equal(proof.readback, true);
  assert.equal(proof.style.alignment, 8);
  assert.equal(proof.layout.safeArea, 'top-12-to-40-percent');
  assert.equal(proof.startSeconds, 0); assert.ok(proof.endSeconds >= proof.videoDuration && proof.endSeconds <= proof.videoDuration + .01 + 1e-9);
  const events = parseAssEvents(readFileSync(assFile, 'utf8'));
  assert.equal(events.length, 1); assert.equal(events[0].style, 'Title'); assert.equal(events[0].text, text);
  assert.equal(sha(assFile), proof.assSha256);
  assert.ok(manifest.assets.some(asset => asset.path === assFile));
  assert.ok(!manifest.assets.some(asset => /\.(srt|vtt)$/i.test(asset.path)));
  const sidecar = readJson(join(dirname(assFile), `${f.project}.subtitle-manifest.json`));
  assert.equal(sidecar.timeline.cues, 0); assert.equal(sidecar.timeline.readback.srt, null);
  assert.deepEqual(sidecar.files.map(file => file.format), ['ass']);
  const rows = readFileSync(f.history, 'utf8').trim().split('\n').map(JSON.parse);
  const burn = rows.filter(row => row.stage === 'subtitle' && row.evidence?.mode === 'burn').at(-1);
  assert.equal(burn.evidence.persistentMatchesSidecar, true);
  assert.equal(burn.evidence.srt, null);
  assert.ok(rows.some(row => row.stepKey === 'g-post-only-assembly' && row.degraded && row.evidence?.blocked?.includes('S1')));
  assert.ok(rows.some(row => row.stage === 'master' && row.ok));
  for (const file of stale) assert.equal(readFileSync(file, 'utf8'), 'historical dialogue should never be picked up');
  const actual = spawnSync(FFPROBE, ['-v', 'error', '-show_streams', '-of', 'json', manifest.deliverable.path], { encoding: 'utf8' });
  assert.equal(actual.status, 0, actual.stderr);
  const streams = JSON.parse(actual.stdout).streams;
  assert.ok(streams.some(stream => stream.codec_type === 'audio'));
  assert.ok(!streams.some(stream => stream.codec_type === 'subtitle'));
  // The input video is solid black. At the first, middle and last video frame,
  // the top safe-area crop must contain actual bright rendered text pixels.
  const v = streams.find(stream => stream.codec_type === 'video');
  for (const at of [0, Number(v.duration) / 2, Number(v.duration) - 1 / 30]) {
    const frame = spawnSync(FFMPEG, ['-v', 'error', '-ss', at.toFixed(6), '-i', manifest.deliverable.path,
      '-frames:v', '1', '-vf', 'crop=iw:ih*0.25:0:ih*0.12,format=gray', '-f', 'rawvideo', 'pipe:1'],
    { timeout: 20000, maxBuffer: 2_000_000 });
    assert.equal(frame.status, 0, frame.stderr.toString());
    assert.ok(frame.stdout.some(pixel => pixel >= 235), `persistent burn has no bright pixels at ${at}`);
  }
});

test('post-only motion baseline requires explicit G-INT1 acceptance and records the waiver', { timeout: 180000 }, t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false });
  const source = readJson(f.shots);
  source.metadata = {
    ...source.metadata,
    customerOriginalIntent: '李英子骑行 820RR-RC 全程高燃，极速追近、持续加速并完成超越。',
  };
  source.shots[0].action = '赛车持续加速追近前车，并完成外线超越。';
  source.shots[0].motion = '高速冲刺与速度坡道';
  writeFileSync(f.shots, JSON.stringify(source));
  const brief = join(f.root, 'action-brief.json');
  writeFileSync(brief, JSON.stringify({
    tone: '冷酷精密，全程高燃',
    style: { primary: '极速竞技、低机位追车、弯道并排、外线连续超越' },
    requirements: '赛车速度明显提升，不能像恒速巡航。',
  }));
  f.originals = [f.clip, f.prompt, f.shots].map(file => ({ file, sha256: sha(file) }));

  const denied = run(f, '赛道专用 不可上路', {}, { postOnly: true, brief });
  assert.notEqual(denied.status, 0, denied.stdout + denied.stderr);
  assert.match(denied.stdout + denied.stderr, /PRODUCTION_INTENT_MOTION_REJECTED/);
  assert.equal(existsSync(join(f.out, 'current.json')), false);
  originals(f);

  const accepted = run(f, '赛道专用 不可上路', {}, { postOnly: true, acceptMotionBaseline: true, brief });
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  originals(f);
  const rows = readFileSync(f.history, 'utf8').trim().split('\n').map(JSON.parse);
  const gate = rows.filter(row => row.stepKey === 'g-intent-continuity'
    && row.shotIds?.includes('S1') && row.evidence?.baselineWaiver === true).at(-1);
  assert.ok(gate, 'accepted G-INT1 baseline gate is missing');
  assert.equal(gate.evidence.assemblyMode, 'post-only');
  assert.equal(gate.ok, true);
  assert.equal(gate.checks.find(check => check.id === 'rendered-motion-intent').hard, false);
  assert.equal(gate.checks.find(check => check.id === 'post-only-baseline-waiver').pass, true);
  assert.ok(rows.some(row => row.stepKey === 'g-post-only-assembly' && row.degraded
    && row.evidence?.blocked?.includes('S1')));
});

test('full-chain post quality binds the realized timeline after 24-to-30 fps cadence quantization', { timeout: 180000 }, t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false, clipCount: 6, duration: 1.0416666667, sourceFps: 24 });
  const result = run(f, null, {}, { postOnly: true, stages: 'compose,master' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  originals(f);
  const rows = readFileSync(f.history, 'utf8').trim().split('\n').map(JSON.parse);
  const compose = rows.filter(row => row.stage === 'compose').at(-1);
  assert.equal(compose.ok, true);
  assert.ok(Number.isFinite(compose.evidence.composedTimelineSeconds));
  assert.equal(compose.evidence.expectedMasterSeconds, compose.evidence.composedTimelineSeconds);
  const probe = spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', compose.artifact],
    { encoding: 'utf8', timeout: 30000 });
  assert.equal(probe.status, 0, probe.stderr);
  assert.ok(Math.abs(Number(probe.stdout.trim()) - compose.evidence.composedTimelineSeconds) < .001);
  assert.ok(rows.some(row => row.stage === 'master' && row.ok));
});

test('full-chain cover consumes the designer plan and draws from the clean master, not burned subtitles', { timeout: 120000 }, t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false, resolution: '1080p' });
  const master = join(f.work, 'post', f.project, 'master-raw.mp4');
  assert.ok(existsSync(f.clip), `fixture clip missing; files: ${walk(f.root).join(', ')}`);
  mkdirSync(dirname(master), { recursive: true });
  copyFileSync(f.clip, master);
  const coverPlan = join(f.root, 'cover-plan.json');
  writeFileSync(coverPlan, JSON.stringify({
    headline: '赛道极速',
    subline: '封闭赛道专用',
    badge: '820RR-RC',
    layout: 'person-right',
    background: { shotId: 'S1', atSec: .2, treatment: 'scrim' },
    person: { enabled: false, widthRatio: .42 },
    typography: {
      fontId: 'source-han-heavy', headlineSizeRatio: .08, sublineSizeRatio: .035,
      color: '#FFFFFF', accentColor: '#FF3B30', align: 'left',
    },
    rationale: '测试设计师稿绑定干净母版与指定镜头',
    source: 'llm',
    copyCandidates: Array.from({ length: 5 }, (_, index) => ({ id: `H-${index + 1}`, formula: '测试', fact: '测试', score: 8 })),
    copySelfCheck: { forbiddenWordCheck: 'passed' },
  }));
  const result = run(f, null, {}, { stages: 'cover', postOnly: true, platform: 'douyin', coverPlan, coverHero: 'subject' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const rows = readFileSync(f.history, 'utf8').trim().split('\n').map(JSON.parse);
  const cover = rows.filter(row => row.stage === 'cover').at(-1);
  assert.equal(cover.evidence.designVia, 'provided-plan');
  assert.equal(cover.evidence.plan.source, 'provided-plan');
  assert.equal(cover.evidence.designSha256, sha(coverPlan));
  assert.equal(cover.evidence.plan.background.shotId, 'S1');
  assert.equal(cover.evidence.background.shotId, 'S1');
  assert.equal(cover.evidence.background.source, master);
  assert.equal(cover.evidence.background.sourceSha256, sha(master));
  assert.equal(cover.evidence.copyCandidates.length, 5);
  assert.ok(existsSync(cover.artifact));
});

test('Film post-only burns and exports one bottom-centered persistent plan at the approved 1080p style bounds', { timeout: 180000 }, t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false, resolution: '1080p' });
  const text = 'AI剧情演绎｜封闭赛道';
  const result = run(f, text, {}, { postOnly: true, platform: 'douyin', anchor: 'bottom-center' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  originals(f);
  const manifest = readJson(readJson(join(f.out, 'current.json')).manifest);
  const { compositionAss, persistentText: proof } = manifest.subtitles;
  assert.equal(proof.layout.anchor, 'bottom-center');
  assert.equal(proof.layout.platform, '抖音/快手');
  assert.equal(proof.style.alignment, 2);
  assert.equal(proof.style.borderStyle, 1);
  assert.equal(proof.style.primaryColour, '&H00FFFFFF');
  assert.equal(proof.style.outlineColour, '&H00000000');
  assert.ok(proof.style.fontSize >= Math.ceil(1080 * 0.04));
  assert.ok(proof.style.marginL >= Math.ceil(1080 * 0.08) && proof.style.marginR >= Math.ceil(1080 * 0.08));
  assert.ok(proof.style.outline >= Math.ceil(proof.layout.ink.inkHeight * 0.12));
  const { x, y, w, h } = proof.layout.rect;
  assert.ok(x >= .08 && x + w <= .92 && Math.abs(x + w / 2 - .5) < .01);
  assert.ok(y >= .60 && y + h <= .88);
  assert.deepEqual(proof.layout.occlusionHits, []);
  assert.equal(sha(compositionAss), proof.assSha256);
  const sidecar = readJson(join(dirname(compositionAss), `${f.project}.subtitle-manifest.json`));
  assert.equal(sidecar.persistentText.compositionSha256, proof.compositionSha256);
  assert.equal(sidecar.persistentText.assSha256, proof.assSha256);
  assert.deepEqual(sidecar.layout.occlusionZones.map(zone => zone.id), ['right-rail', 'bottom-caption', 'top-follow']);
  assert.deepEqual(sidecar.files.map(file => file.format), ['ass']);
  const burn = readFileSync(f.history, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(row => row.stage === 'subtitle' && row.evidence?.mode === 'burn').at(-1);
  assert.equal(burn.evidence.persistentMatchesSidecar, true);
  const streams = JSON.parse(spawnSync(FFPROBE, ['-v', 'error', '-show_streams', '-of', 'json', manifest.deliverable.path],
    { encoding: 'utf8' }).stdout).streams;
  const video = streams.find(stream => stream.codec_type === 'video');
  assert.deepEqual([video.width, video.height], [1080, 1920]);
  assert.ok(streams.some(stream => stream.codec_type === 'audio'));
  for (const at of [0, Number(video.duration) / 2, Number(video.duration) - 1 / 30]) {
    const frame = spawnSync(FFMPEG, ['-v', 'error', '-ss', at.toFixed(6), '-i', manifest.deliverable.path,
      '-frames:v', '1', '-vf', 'crop=iw:ih*0.22:0:ih*0.64,format=gray', '-f', 'rawvideo', 'pipe:1'],
    { timeout: 20000, maxBuffer: 2_000_000 });
    assert.equal(frame.status, 0, frame.stderr.toString());
    assert.ok(frame.stdout.some(pixel => pixel >= 235), `bottom persistent burn has no bright pixels at ${at}`);
  }
});

test('Film refuses invalid persistent anchors or conflicting lower text before publishing', { timeout: 120000 }, t => {
  const f = fixture(t, { hasPriorHistory: false });
  for (const [text, anchor, expected] of [
    [null, 'bottom-center', /持续字幕锚点需要持续文字/u],
    ['文字', 'bottom-right', /持续字幕锚点仅支持/u],
    ['文字', 'bottom-center', /PERSISTENT_BOTTOM_ANCHOR_REQUIRES_PERSISTENT_ONLY/u],
  ]) {
    const result = run(f, text, {}, { postOnly: true, anchor });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, expected);
    assert.equal(existsSync(join(f.out, 'current.json')), false);
    originals(f);
  }
});

test('native Film lower persistent font has exact source-sized glyphs and a visibly translucent black backdrop', { timeout: 180000 }, t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false, resolution: '1080p', colour: '0x8080c0' });
  const result = run(f, 'AI剧情演绎｜封闭赛道', {}, { postOnly: true, anchor: 'bottom-center', style: { fontSizePx: 58 } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  originals(f);
  const manifest = readJson(readJson(join(f.out, 'current.json')).manifest);
  const proof = manifest.subtitles.persistentText;
  assert.equal(proof.style.fontSize, 58);
  assert.equal(proof.style.alignment, 2);
  assert.equal(proof.style.borderStyle, 3);
  assert.equal(proof.style.primaryColour, '&H00FFFFFF');
  assert.equal(proof.style.outlineColour, '&H80000000');
  assert.equal(proof.style.backColour, '&H80000000');
  assert.equal(proof.layout.anchor, 'bottom-center');
  assert.equal(proof.layout.platform, '抖音/快手');
  assert.deepEqual(proof.layout.occlusionHits, []);
  assert.ok(proof.style.marginL >= Math.ceil(1080 * .06) && proof.style.marginR >= Math.ceil(1080 * .06));
  const { x, y, w, h } = proof.layout.rect;
  assert.ok(x >= .08 && x + w <= .92 && y >= .60 && y + h <= .88);
  const ass = manifest.subtitles.compositionAss;
  assert.equal(sha(ass), proof.assSha256);
  assert.equal(parseAssEvents(readFileSync(ass, 'utf8')).length, 1);
  const sidecar = readJson(join(dirname(ass), `${f.project}.subtitle-manifest.json`));
  assert.equal(sidecar.persistentText.compositionSha256, proof.compositionSha256);
  assert.equal(sidecar.persistentText.assSha256, proof.assSha256);
  const crop = `crop=${Math.ceil(w * 1080)}:${Math.ceil(h * 1920)}:${Math.floor(x * 1080)}:${Math.floor(y * 1920)}:exact=1,format=rgb24`;
  const frame = spawnSync(FFMPEG, ['-v', 'error', '-i', manifest.deliverable.path, '-frames:v', '1', '-vf', crop,
    '-f', 'rawvideo', 'pipe:1'], { timeout: 20000, maxBuffer: 2_000_000 });
  assert.equal(frame.status, 0, frame.stderr.toString());
  let transmitted = 0, white = 0;
  for (let index = 0; index < frame.stdout.length; index += 3) {
    const [r, g, b] = frame.stdout.subarray(index, index + 3);
    if (r >= 48 && r <= 85 && g >= 48 && g <= 85 && b >= 72 && b <= 120) transmitted++;
    if (r >= 230 && g >= 230 && b >= 230) white++;
  }
  assert.ok(transmitted > 500, `translucent backdrop transmission missing (${transmitted})`);
  assert.ok(white > 100, `visible white glyphs missing (${white})`);
});

test('native lower font option stays bounded by the actual portrait and measured platform exclusions', { timeout: 120000 }, async t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false, resolution: '1080p' });
  const fontsDir = join(ROOT, 'bundles/ai-video/library/fonts'), bins = { ffmpeg: FFMPEG, ffprobe: FFPROBE };
  const input = { input_path: f.clip, output_dir: join(f.root, 'lower-tool'), platform: '抖音',
    persistent_text: 'AI剧情演绎｜封闭赛道', persistent_anchor: 'bottom-center', persistent_style: { fontSizePx: 58 } };
  const env = { ...process.env, WORKLOOM_SUBTITLE_ALLOWED_ROOTS: f.root, WORKLOOM_SUBTITLE_FONTS_DIR: fontsDir };
  const actual = await callTool('subtitlewrite.plan', input, { bins, env });
  assert.equal(actual.result.plan.persistentText.style.fontSize, 58);
  assert.equal(actual.result.plan.persistentText.style.borderStyle, 3);
  assert.equal(actual.result.plan.persistentText.layout.contrast, 'white-on-translucent-black-backdrop');
  for (const fontSizePx of [12, 116]) {
    await assert.rejects(plan({ input: f.clip, platform: '抖音', persistentText: input.persistent_text,
      persistentAnchor: 'bottom-center', persistentStyle: { fontSizePx }, fontsDir, bins,
      outputDir: join(f.root, `invalid-${fontSizePx}`) }), /实际画高的 2%–6%/u);
  }
  const catalog = readJson(join(ROOT, 'bundles/ai-video/library/font-catalog/font_db.json'));
  catalog.layout_policy['抖音/快手'].occlusion_zones.push({ id: 'fixture-lower-cover', x: .15, y: .75, w: .7, h: .13 });
  await assert.rejects(plan({ input: f.clip, persistentText: input.persistent_text,
    persistentAnchor: 'bottom-center', persistentStyle: { fontSizePx: 58 }, platform: '抖音',
    catalog, fontsDir, bins, outputDir: join(f.root, 'blocked-lower') }), /未能.*底部居中安全区/u);
  originals(f);
});

test('Film publishes one bounded two-pixel persistent style and exact same ASS for burn and sidecar', { timeout: 180000 }, t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false, resolution: '1080p' });
  const style = { outlinePx: 2, sideMarginPx: 65 };
  const result = run(f, 'AI剧情演绎｜封闭赛道', {}, { postOnly: true, style });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  originals(f);
  const manifest = readJson(readJson(join(f.out, 'current.json')).manifest);
  const { compositionAss, persistentText: proof } = manifest.subtitles;
  assert.equal(proof.layout.anchor, 'top-center');
  assert.equal(proof.layout.platform, '抖音/快手');
  assert.deepEqual(proof.layout.occlusionHits, []);
  assert.equal(proof.style.outline, 2);
  assert.equal(proof.style.borderStyle, 1);
  assert.equal(proof.style.marginL, 65);
  assert.equal(proof.style.marginR, 65);
  assert.ok(proof.style.fontSize >= 44);
  assert.ok(proof.layout.rect.x >= 65 / 1080 && proof.layout.rect.x + proof.layout.rect.w <= 1 - 65 / 1080);
  assert.equal(sha(compositionAss), proof.assSha256);
  const sidecar = readJson(join(dirname(compositionAss), `${f.project}.subtitle-manifest.json`));
  assert.equal(sidecar.persistentText.assSha256, proof.assSha256);
  assert.equal(sidecar.persistentText.compositionSha256, proof.compositionSha256);
  assert.deepEqual(sidecar.layout.occlusionZones.map(zone => zone.id), ['right-rail', 'bottom-caption', 'top-follow']);
  const rows = readFileSync(f.history, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.find(row => row.stage === 'subtitle' && row.evidence?.mode === 'burn').evidence.persistentMatchesSidecar, true);
});

test('native sticker preserves an explicit two-pixel outline and full static font size at its first event frame', { timeout: 120000 }, async t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false, resolution: '1080p', duration: 2.4 });
  const report = await renderSticker({ input: f.clip, output: join(f.root, 'title.mp4'), platform: '抖音/快手',
    evidenceDir: join(f.root, 'title'), stickers: [{ text: '张雪机车 820RR-RC', start: .4, end: 2.4,
      x: .47, y: .4, preset: '国风', scale: .72, outlinePx: 2, staticSize: true }] });
  originals(f);
  const text = readFileSync(report.assPath, 'utf8'), style = text.split('\n').find(line => line.startsWith('Style: ')).split(',');
  assert.equal(Number(style[2]), 54);
  assert.equal(Number(style[15]), 1);
  assert.equal(Number(style[16]), 2);
  assert.doesNotMatch(parseAssEvents(text)[0].text, /\\(?:fsc[xy]|t\()/u);
  assert.equal(sha(report.assPath), report.assSha256);
  assert.equal(report.checks.timeline_within_video, true);
  assert.deepEqual(report.placements[0].typography, { fontSizePx: 54, outlinePx: 2, staticSize: true });
  const frame = spawnSync(FFMPEG, ['-v', 'error', '-ss', '0.4', '-i', report.output.path,
    '-frames:v', '1', '-vf', 'crop=iw:ih*0.15:0:ih*0.32,format=gray', '-f', 'rawvideo', 'pipe:1'],
  { timeout: 20000, maxBuffer: 2_000_000 });
  assert.equal(frame.status, 0, frame.stderr.toString());
  assert.ok(frame.stdout.some(pixel => pixel >= 220));
});

test('native tool binds explicit top typography to its real platform and rejects bad options before writing', { timeout: 120000 }, async t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false, resolution: '1080p' });
  const fontsDir = join(ROOT, 'bundles/ai-video/library/fonts');
  const bins = { ffmpeg: FFMPEG, ffprobe: FFPROBE };
  const env = { ...process.env, WORKLOOM_SUBTITLE_ALLOWED_ROOTS: f.root, WORKLOOM_SUBTITLE_FONTS_DIR: fontsDir };
  const input = { input_path: f.clip, output_dir: join(f.root, 'tool-top'), platform: '抖音',
    persistent_text: 'AI剧情演绎｜封闭赛道', persistent_style: { outlinePx: 2, sideMarginPx: 65 } };
  const result = await callTool('subtitlewrite.plan', input, { bins, env });
  assert.equal(result.result.plan.platform, '抖音/快手');
  assert.equal(result.result.plan.styles.find(style => style.name === 'Title').outline, 2);
  const blocked = join(f.root, 'blocked-style');
  await assert.rejects(callTool('subtitlewrite.plan', { ...input, output_dir: blocked,
    persistent_style: { outlinePx: 13, sideMarginPx: 65 } }, { bins, env }), /持续字幕样式/u);
  assert.equal(existsSync(blocked), false);
  const catalog = readJson(join(ROOT, 'bundles/ai-video/library/font-catalog/font_db.json'));
  catalog.layout_policy['抖音/快手'].occlusion_zones.push({ id: 'fixture-center-top', x: .35, y: .12, w: .30, h: .1 });
  await assert.rejects(plan({ input: f.clip, persistentText: input.persistent_text, persistentStyle: input.persistent_style,
    platform: '抖音', catalog, fontsDir, bins, outputDir: join(f.root, 'blocked-top-zone') }), /未能.*放入顶部安全区/u);
  originals(f);
});

test('native plan accepts the bottom anchor but rejects a real ink collision with a platform exclusion', { timeout: 120000 }, async t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false });
  const fontsDir = join(ROOT, 'bundles/ai-video/library/fonts');
  const bins = { ffmpeg: FFMPEG, ffprobe: FFPROBE };
  const input = { input_path: f.clip, output_dir: join(f.root, 'tool-plan'), platform: '抖音',
    persistent_text: 'AI剧情演绎｜封闭赛道', persistent_anchor: 'bottom-center' };
  const tool = await callTool('subtitlewrite.plan', input, { bins,
    env: { ...process.env, WORKLOOM_SUBTITLE_ALLOWED_ROOTS: f.root, WORKLOOM_SUBTITLE_FONTS_DIR: fontsDir } });
  assert.equal(tool.result.plan.styles.find(style => style.name === 'Title').alignment, 2);
  assert.equal(tool.result.plan.platform, '抖音/快手');
  assert.ok(tool.result.checks.some(check => check.kind === 'persistent_text_layout' && check.ok));
  const catalog = readJson(join(ROOT, 'bundles/ai-video/library/font-catalog/font_db.json'));
  catalog.layout_policy['抖音/快手'].occlusion_zones.push({ id: 'fixture-center-bottom', x: .35, y: .60, w: .30, h: .28 });
  await assert.rejects(plan({ input: f.clip, persistentText: input.persistent_text, persistentAnchor: 'bottom-center',
    platform: '抖音', catalog, fontsDir, bins, outputDir: join(f.root, 'blocked-plan') }), /未能.*放入底部居中安全区/u);
  originals(f);
});

test('Film rejects an explicitly requested dialogue soft mux when only persistent text is present', { timeout: 120000 }, t => {
  const f = fixture(t, { dialogue: [], hasPriorHistory: false });
  const result = run(f, 'AI剧情演绎｜封闭赛道', {}, { stages: 'compose,subtitle,mux,master', postOnly: true });
  assert.notEqual(result.status, 0); assert.match(result.stdout + result.stderr, /PERSISTENT_ONLY_MUX_UNSUPPORTED/);
  assert.equal(existsSync(f.out), false); originals(f);
});

for (const persistent of [false, true]) {
  test('FilmCoverSubtitle CLI prepends once with ' + (persistent ? 'persistent-only burn and ASS' : 'sidecars and softmux'), { timeout: 180000 }, async t => {
    const f = fixture(t, { dialogue: persistent ? [] : [{ speaker: '原片人物', text: '第一句对白' }], hasPriorHistory: false });
    const coverPlan = join(f.root, 'cover-plan.json');
    writeFileSync(coverPlan, JSON.stringify({
      headline: '暮色', subline: '夜幕降临', badge: '夜景', layout: 'person-right',
      background: { shotId: 'S1', atSec: .2, treatment: 'scrim' }, person: { enabled: false, widthRatio: .42 },
      typography: { fontId: 'source-han-heavy', headlineSizeRatio: .08, sublineSizeRatio: .035,
        color: '#FFFFFF', accentColor: '#FF3B30', align: 'left' },
      rationale: '用首镜暗色背景承接白色片名', source: 'llm',
      copyCandidates: ['暮色', '夜幕低垂', '暗夜', '静夜', '入夜'].map(text => ({
        text, hookFormula: '场景', fact: '首镜暗色', reason: '呼应首镜', total: 8,
      })), copySelfCheck: { passed: true, forbiddenExamplesHit: [] },
    }));
    const result = run(f, persistent ? '持续标识' : null, {}, {
      stages: persistent ? 'compose,subtitle,cover,master' : 'compose,subtitle,cover,mux,master',
      postOnly: true, platform: 'douyin', coverPlan, coverHero: 'subject', prepend: true, subtitleMode: persistent ? 'both' : 'sidecar',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    originals(f);
    const pointer = readJson(join(f.out, 'current.json')), manifest = readJson(pointer.manifest), root = pointer.releaseDir;
    const { assertFilmCoverProof } = await import('./lib/film-cover-proof.mjs');
    const { inspectGenerationManifest } = await import('./generation-quality.mjs');
    assert.equal(manifest.coverProof.mode, 'prepend', JSON.stringify(manifest.coverProof));
    const cover = assertFilmCoverProof({ root, manifest, profile: manifest.coverProfile });
    assert.equal(cover.introSeconds, .6);
    assert.equal(cover.coverFrames, 18);
    assert.equal(manifest.publish.completeVideo, true);
    const quality = await inspectGenerationManifest({ root, manifest, bins: { ffmpeg: FFMPEG, ffprobe: FFPROBE } });
    assert.equal(quality.passed, true, JSON.stringify(quality.checks.filter(row => row.hard && !row.ok)));
    const receipts = manifest.generationQuality.processing.filter(row => row.id === 'cover-intro-subtitles' && row.stage === 'subtitles');
    assert.equal(receipts.length, 1);
    const proof = readJson(join(root, receipts[0].path));
    assert.equal(proof.parameters.request.introSeconds, cover.introSeconds);
    assert.ok(proof.inputs.some(input => input.sha256 === manifest.deliverable.sha256));
    const dir = join(root, 'subtitles');
    const sidecar = readJson(join(dir, f.project + '.subtitle-manifest.json'));
    assert.equal(sidecar.timeline.introSeconds, cover.introSeconds);
    for (const file of sidecar.files) {
      assert.equal(sha(join(dir, file.path)), file.sha256);
      assert.ok(proof.outputs.some(row => row.sha256 === file.sha256));
    }
    const ass = join(dir, f.project + '.zh.ass'), events = parseAssEvents(readFileSync(ass, 'utf8'));
    if (persistent) {
      assert.equal(events.length, 1); assert.equal(events[0].style, 'Title');
      assert.equal(events[0].start, '0:00:00.60'); assert.equal(events[0].end, '0:00:02.00');
      assert.equal(events[0].text, '持续标识');
      assert.deepEqual(sidecar.persistentText, manifest.subtitles.persistentText);
      assert.equal(manifest.subtitles.persistentText.assSha256, sha(ass));
      assert.equal(manifest.subtitles.compositionAss, ass);
      assert.deepEqual(sidecar.files.map(file => file.format), ['ass']);
    } else {
      const sub = manifest.generationQuality.artifacts.find(row => row.id === 'softsub');
      const decoded = spawnSync(FFMPEG, ['-v', 'error', '-i', join(root, sub.path), '-map', '0:s:0', '-f', 'srt', '-'],
        { encoding: 'utf8', timeout: 30000 });
      assert.equal(decoded.status, 0, decoded.stderr);
      const srt = readFileSync(join(dir, f.project + '.zh.srt'), 'utf8');
      const vtt = readFileSync(join(dir, f.project + '.vtt'), 'utf8');
      const original = readFileSync(join(f.work, 'post', f.project, 'subtitles', f.project + '.zh.srt'), 'utf8');
      const timing = text => text.match(/\d+:\d+:\d+[,\.]\d+ --> \d+:\d+:\d+[,\.]\d+/u)[0].replaceAll('.', ',');
      assert.equal(timing(decoded.stdout), timing(srt));
      assert.equal(timing(vtt), timing(srt));
      assert.ok(decoded.stdout.includes('第一句对白'));
      const { parseSrt, assistToSeconds } = await import('../../bundles/ai-video/connectors/subtitle-bridge/core.mjs');
      const body = parseSrt(original)[0], final = parseSrt(srt)[0];
      for (const edge of ['start', 'end']) {
        assert.equal(final[edge], events.find(event => event.style === 'Sub')[edge]);
        assert.ok(Math.abs(assistToSeconds(final[edge]) - assistToSeconds(body[edge]) - cover.introSeconds) < .0001);
      }
    }
  });
}
