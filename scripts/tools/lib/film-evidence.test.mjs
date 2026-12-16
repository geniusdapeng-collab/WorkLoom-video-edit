import test from 'node:test';
import assert from 'node:assert/strict';
import { assignedProcessor, cutPairs, processingLedger } from './film-evidence.mjs';
import { filmClock } from '../../../bundles/ai-video/connectors/post-bridge/film-clock.mjs';

const input = 'a'.repeat(64), output = 'b'.repeat(64);
const result = () => ({
  proof:{sha256:'c'.repeat(64)},
  document:{stage:'cover', id:'cover', requestSha256:'d'.repeat(64), engine:'workloom.local-post',
    status:'completed', sourcePreserved:true, inputs:[{sha256: input}], outputs:[{sha256:output}],
    execution:{beginToken:'invocation',exitCode:0,startedAt:'2026-12-14T00:00:00Z',completedAt:'2026-12-14T00:00:01Z',
      assignment:assignedProcessor('cover'),actualSourceRechecks:[{sha256:input,unchanged:true}],
      designSha256:input,outputSha256:output,copyCandidates:[{text:'雨停之前'}]}},
});
test('a design file proves its input bytes, not its creator', () => {
  const [entry] = processingLedger([result()]);
  assert.equal(entry.designSource, 'provided-plan');
  assert.equal(entry.designerIdentity, 'unverified');
  assert.equal(entry.rendered, true);
  assert.equal(entry.role, 'cover-designer');
  assert.equal(entry.executor, 'workloom.local-post');
  assert.throws(()=>assignedProcessor('unregistered'), /STAGE_NOT_REGISTERED/);
});
test('replayed, untouched, failed, unrelated or self-attested receipts do not attest execution', () => {
  assert.throws(()=>processingLedger([result(),result()]), /EVIDENCE_INVALID/);
  for (const patch of [
    {exitCode:1}, {actualSourceRechecks:[]}, {actualSourceRechecks:[{sha256:output,unchanged:true}]},
    {completedAt:'2026-12-12T12:00:00Z'}, {assignment:assignedProcessor('color')},
    {assignment:{...assignedProcessor('cover'),employeeIdentity:'verified'}},
  ]) {
    const row=result();
    Object.assign(row.document.execution,patch);
    assert.throws(()=>processingLedger([row]),/EVIDENCE_INVALID/);
  }
});
test('cut pairs skip blended frames, include a prepended intro and handle a single frame twice', () => {
  const shots = durations => durations.map((_,i)=>({id:String(i)}));
  const frameContract=filmClock([5,7,10,5,3],24,{overlapSeconds:.18,enteringShots:[2,4]});
  const contract={frameContract, sources:shots(frameContract.shots),artifacts:[{id:'master',expectedFrames:frameContract.programmeFrames+24}]};
  assert.deepEqual(cutPairs(contract).map(x=>[x.before,x.after]),[[139,144],[307,308],[543,548],[663,664]]);
  const tiny=filmClock([1,1/24,1],24);
  assert.deepEqual(cutPairs({frameContract:tiny,sources:shots(tiny.shots),artifacts:[{id:'master',expectedFrames:49}]})
    .map(x=>[x.before,x.after]),[[23,24],[24,25]]);
  assert.throws(()=>cutPairs({...contract, sources:[]}),/CLOCK_INVALID/);
  frameContract.shots[1].startFrame=-30;
  assert.throws(()=>cutPairs(contract),/CUT_INVALID/);
});

test('BGM is assigned to the post composer and old audio-designer receipts remain read-only', () => {
  const receipt = result();
  const d = receipt.document;
  d.stage = d.id = 'bgm';
  d.execution.assignment = assignedProcessor('bgm');
  assert.equal(processingLedger([receipt])[0].role, 'bgm-composer');
  d.execution.assignment.role = 'audio-designer';
  assert.throws(() => processingLedger([receipt]), /EVIDENCE_INVALID/);
  assert.equal(processingLedger([receipt], { readArchive: true })[0].role, 'audio-designer');
});
