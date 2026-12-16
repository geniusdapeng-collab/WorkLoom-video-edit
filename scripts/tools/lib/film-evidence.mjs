/** Current local executor evidence. Never infer an independent employee login
 * from a preset, a file name or a renderer-provided "reviewed" flag. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const sha = data => createHash('sha256').update(data).digest('hex');
const roles = Object.freeze({ transitions: 'post-editor', resolution: 'post-editor',
  subtitles: 'subtitle-stylist', danmaku: 'subtitle-stylist', bgm: 'bgm-composer', color: 'colorist', cover: 'cover-designer' });

export function assignedProcessor(stage) {
  if (!Object.hasOwn(roles, stage)) throw new Error('FILM_STAGE_NOT_REGISTERED');
  const role = roles[stage];
  const bytes = readFileSync(new URL('../../../bundles/ai-video/presets/' + role + '.yml', import.meta.url));
  if (!bytes.toString().split(/\r?\n/).includes('preset_key: ' + role)) throw new Error('FILM_ROLE_PRESET_MISMATCH');
  return { role, presetSha256: sha(bytes), executor: 'workloom.local-post', employeeIdentity: 'unverified' };
}

// An already released package is independently readable even if its source
// preset is later revised. Current hashes are captured before the original call.
export function processingLedger(documents, { readArchive = false } = {}) {
  const used = new Set();
  return documents.map(({ document: d, proof }) => {
    const x = d.execution, a = x?.assignment;
    // Issued v1 packages used the audio designer for music. Only independent
    // readback may accept those existing receipts. New assignments cannot.
    const historic = readArchive && d.stage === 'bgm' && a?.role === 'audio-designer';
    if (!x?.beginToken || used.has(x.beginToken) || x.exitCode !== 0 || d.status !== 'completed'
        || d.sourcePreserved !== true || !d.inputs?.length || !d.outputs?.length
        || !(Date.parse(x.completedAt) >= Date.parse(x.startedAt))
        || (!historic && a?.role !== roles[d.stage]) || !/^[a-f0-9]{64}$/.test(a?.presetSha256)
        || a.executor !== 'workloom.local-post' || a.executor !== d.engine || a.employeeIdentity !== 'unverified'
        || !isDeepStrictEqual(x.actualSourceRechecks, d.inputs.map(i => ({ sha256: i.sha256, unchanged: true })))) {
      throw new Error('FILM_PROCESSOR_EVIDENCE_INVALID');
    }
    used.add(x.beginToken);
    const row = { ...a, stage: d.stage, id: d.id, invocation: x.beginToken, startedAt: x.startedAt, completedAt: x.completedAt,
      receiptSha256: proof.sha256, requestSha256: d.requestSha256,
      inputSha256: d.inputs.map(i => i.sha256), outputSha256: d.outputs.map(o => o.sha256) };
    if (d.stage !== 'cover') return row;
    if (d.id === 'cover') {
      const designInput = x.designSha256 && row.inputSha256.includes(x.designSha256);
      return { ...row, designSource: designInput ? 'provided-plan' : 'requested-layout',
        designSha256: designInput ? x.designSha256 : null, copyCount: x.copyCandidates?.length ?? 0,
        copySelfChecked: x.copySelfCheck?.passed === true, kbIds: x.coverKb?.trace?.map(v => v.kbId) ?? [],
        frameSourceSha256: x.background?.sourceSha256 ?? null, frameSeconds: x.background?.atSec ?? null,
        rendered: row.outputSha256.includes(x.outputSha256), designerIdentity: 'unverified' };
    }
    return { ...row, mode: x.mode ?? null, introFrames: x.coverFrames ?? 0 };
  });
}

// For an overlap, compare the last untouched outgoing frame with the first
// untouched incoming frame. Do not compare two blended frames inside the fade.
export function cutPairs(contract) {
  const master = contract.artifacts.find(row => row.id === 'master');
  const clock = contract.frameContract;
  const offset = master.expectedFrames - clock.programmeFrames;
  if (!Number.isSafeInteger(offset) || offset < 0 || contract.sources.length !== clock.shots.length)
    throw new Error('FILM_CONTINUITY_CLOCK_INVALID');
  return clock.shots.slice(1).map(({ startFrame, overlapFrames }, index) => {
    const before = startFrame + offset - 1, after = startFrame + overlapFrames + offset;
    if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || before < 0 || before >= after || after >= master.expectedFrames)
      throw new Error('FILM_CONTINUITY_CUT_INVALID');
    return { before, after, outgoing: contract.sources[index].id, incoming: contract.sources[index + 1].id };
  });
}

export function writeCutReview(root, contract, ffmpeg) {
  const rows = cutPairs(contract), sheets = [];
  const master = contract.artifacts.find(row => row.id === 'master');
  const dir = join(root, 'quality', 'continuity');
  if (rows.length) mkdirSync(dir, { recursive: true });
  // Batch pages, preserve display aspect and allow two cuts to share a
  // one-frame middle shot without accidentally dropping its second appearance.
  for (let i = 0; i < rows.length; i += 8) {
    const page = rows.slice(i, i + 8), frameNos = page.flatMap(row => [row.before, row.after]);
    const unique = Array.from(new Set(frameNos)).sort((a,b) => a-b);
    const filter = 'select=' + unique.map(n => 'eq(n\\,' + n + ')').join('+')
      + ',scale=400:240:force_original_aspect_ratio=decrease,pad=400:240:(ow-iw)/2:(oh-ih)/2,setsar=1';
    const options = { timeout: 600000, maxBuffer: 8 * 1024 * 1024, stdio: ['pipe','pipe','pipe'], env: { PATH: process.env.PATH, LANG: 'C' } };
    const bytes = execFileSync(ffmpeg, ['-v','error','-xerror','-nostdin','-protocol_whitelist','file,pipe','-f','mov',
      '-i',join(root, master.path),'-map','0:v:0','-an','-vf',filter,'-fps_mode','passthrough',
      '-frames:v',String(unique.length),'-f','rawvideo','-pix_fmt','rgb24','pipe:1'], options);
    const size = 400 * 240 * 3;
    if (bytes.length !== unique.length * size) throw new Error('FILM_CONTINUITY_DECODE_FAILED');
    const frames = frameNos.map(n => { const start = unique.indexOf(n) * size; return bytes.subarray(start, start + size); });
    const png = execFileSync(ffmpeg, ['-v','error','-xerror','-f','rawvideo','-pix_fmt','rgb24','-s','400x240',
      '-i','pipe:0','-vf','tile=2x' + page.length + ':padding=2','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'],
      { ...options, input: Buffer.concat(frames) });
    if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('FILM_CONTINUITY_PNG_FAILED');
    const path = 'quality/continuity/' + master.sha256 + '-' + (i / 8 + 1) + '.png';
    writeFileSync(join(root, path), png, { flag: 'wx' });
    sheets.push({ path, sha256: sha(png), pairs: page });
  }
  return { videoSha256: master.sha256, role: 'continuity-reviewer', mode: 'paired-frames', sheets,
    visualReview: rows.length ? 'unverified' : 'not_applicable' };
}
