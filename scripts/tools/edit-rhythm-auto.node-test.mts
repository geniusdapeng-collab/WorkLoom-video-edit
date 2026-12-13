import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { planAutoRhythm } from '../../packages/video-studio/src/edit/rhythm-auto.js';
const stamp=(t:number)=>`00:00:${String(t).padStart(2,'0')}.000`;
function fixture() {
  const sources=['a','b'].map((letter,i)=>{
    const sha256=letter.repeat(64),analysis={asset:{sha256,durationSeconds:8,rights:{status:'cleared',declaredUsage:['timeline-source']}},
      shots:[{shotId:'body',inTimecode:stamp(0),outTimecode:stamp(8),quality:{score:0.9}}],probe:{speech:{sentences:[] as Array<{start:number;end:number;text:string}>}}};
    return {sourceId:'src'+i,sha256,path:'/fixture/'+i+'.mp4',fps:30,durationSeconds:8,analysis};
  });
  return {timelineId:'budget',sources,target:{durationSeconds:14,aspectRatio:'16:9',fps:30,platform:'test'}};
}
test('auto fits a feasible original target without extending its band',()=>{
  const x=fixture(),y=planAutoRhythm(x,{story:{rhythm:{mode:'natural'}},analyses:x.sources.map(s=>s.analysis)});
  assert.equal(y.plannedSeconds,14);assert.equal(y.targetSeconds,14);assert.equal(y.timeline.rhythmDirection.expectedOutputSeconds,14);
  assert.deepEqual(y.timeline.segments.map(s=>s.durationSeconds),[8,6]);
});
test('budget fitting keeps an entire final sentence and shortens silent body instead',()=>{
  const x=fixture();x.sources[1]!.analysis.probe.speech.sentences=[{start:0,end:8,text:'完整句子'}];
  const y=planAutoRhythm(x,{story:{rhythm:{mode:'natural'}},analyses:x.sources.map(s=>s.analysis)});
  assert.deepEqual(y.timeline.segments.map(s=>s.durationSeconds),[6,8]);
});
test('impossible protected budget fails rather than cutting a sentence',()=>{
  const x=fixture();for(const s of x.sources)s.analysis.probe.speech.sentences=[{start:0,end:8,text:'完整句子'}];
  assert.throws(()=>planAutoRhythm(x,{story:{rhythm:{mode:'natural'}},analyses:x.sources.map(s=>s.analysis)}),/RHYTHM_DIRECTION_UNAVAILABLE/);
});
function bookends(mustKeep=false) {
  const sha256='a'.repeat(64),ranges=mustKeep?[[0,8],[10,13],[15,18],[20,26],[28,31]]:Array.from({length:8},(_,i)=>[i*5,i*5+3]);
  const analysis={asset:{sha256,durationSeconds:75,rights:{status:'cleared',declaredUsage:['timeline-source']}},shots:ranges.map(([start,end],i)=>({shotId:'shot'+i,inTimecode:stamp(start!),outTimecode:stamp(end!),confidence:0.95,evidence:[{t:start}],quality:{score:1-i*0.01,usable:true},editing:{rhythm:{eligibleFor:['opening','ending'],speechReviewed:true,actionReviewed:true,safeRanges:[{inSeconds:start!,outSeconds:mustKeep&&i===0?1:end!,reason:'安全视觉'}],mustKeep:mustKeep&&i===0?[{inSeconds:5,outSeconds:8,kind:'action' as const,reason:'必须完整动作'}]:[]}}}))};
  const input={timelineId:'bookends',sources:[{sourceId:'src',sha256,path:'/fixture/source.mp4',fps:30,durationSeconds:75,analysis}],target:{durationSeconds:mustKeep?14:11,aspectRatio:'16:9',fps:30,platform:'test'}};
  return {input,analysis};
}
test('reservation never removes a shot containing a required disjoint action',()=>{
  const {input,analysis}=bookends(true);
  const y=planAutoRhythm(input,{analyses:[analysis],story:{rhythm:{mode:'auto',opening:{purpose:'hook',energy:0.9,reason:'进入故事'}}}});
  assert(y.timeline.segments.some(s=>s.sourceIn<=5&&s.sourceOut>=8));
});
test('auto summary uses complete compiled film clock and original target',()=>{
  const {input,analysis}=bookends();
  const y=planAutoRhythm(input,{analyses:[analysis],story:{rhythm:{mode:'auto',opening:{purpose:'hook',energy:0.9,reason:'开场'},ending:{purpose:'recap',energy:0.9,reason:'回收'},durationBand:{minSeconds:6,maxSeconds:11}}}});
  assert.equal(y.timeline.rhythmDirection.mode,'bookends');assert.equal(y.plannedSeconds,y.timeline.rhythmDirection.expectedOutputSeconds);assert.equal(y.targetSeconds,11);
});

test('auto reserves the same frames as the director and leaves dense cards in the body',()=>{
  const {input,analysis}=bookends();
  input.target.fps=24;
  Object.assign(analysis.shots[0]!,{content:{onScreenText:'海边步道开放时间与游览注意事项'}});
  const y=planAutoRhythm(input,{analyses:[analysis],story:{rhythm:{mode:'opening',durationBand:{minSeconds:6,maxSeconds:11}}}});
  assert.equal(y.timeline.rhythmDirection.mode,'opening');
  assert(!y.timeline.rhythmDirection.selections.some(s=>s.shotId==='shot0'));
  assert(y.selected.some(s=>s.shotId==='shot0'));
  const placed=y.timeline.rhythmDirection.regions[0]!.endSeconds;
  assert(Math.abs(placed-y.reservedSeconds)<1e-5);
});

test('edit:auto produces a checked local timeline with inferred and explicit duration bands',{timeout:90_000},t=>{
  const base=mkdtempSync(join(tmpdir(),'edit auto 试剪-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const cwd=resolve(import.meta.dirname,'../..');
  const env={...process.env,WORKLOOM_BGM_DISCOVER:'0',WORKLOOM_BGM_LIBRARY_DIR:join(base,'empty-library'),WORKLOOM_BGM_HOME:join(base,'empty-home')};
  for(const rate of [25,30]){
    const input=join(base,rate+'.mp4');
    const result=spawnSync(process.env.WL_FFMPEG??'ffmpeg',['-v','error','-nostdin','-n','-f','lavfi','-i',
      'testsrc2=size=160x90:duration=8:rate='+rate,'-c:v','libx264','-preset','ultrafast',input],{encoding:'utf8',env});
    assert.equal(result.status,0,result.stderr);
  }
  const story=join(base,'story.json'),single=join(base,'25.mp4');
  writeFileSync(story,JSON.stringify({rhythm:{durationBand:{minSeconds:5,maxSeconds:7}}}));
  for(const {name,inputs,args,target} of [
    {name:'inferred',inputs:base,args:[],target:10},
    {name:'explicit',inputs:base,args:['--duration','12'],target:12},
    {name:'story-band',inputs:single,args:['--story',story],target:6},
    {name:'single',inputs:single,args:[],target:8},
    {name:'impossible',inputs:single,args:['--duration','12'],target:null},
  ]){
    const out=join(base,name);
    const result=spawnSync(process.execPath,['--import','tsx','scripts/tools/edit-auto.mts','--inputs',inputs,'--out-dir',out,
      '--no-bgm','--skip-post','--skip-assemble','--json',...args],{cwd,env,encoding:'utf8'});
    if(target===null){
      assert.notEqual(result.status,0);
      assert.match(result.stderr,/RHYTHM_DIRECTION_UNAVAILABLE/);
      continue;
    }
    assert.equal(result.status,0,name+result.stderr);
    const read=(file:string)=>JSON.parse(readFileSync(join(out,file),'utf8'));
    const timeline=read('auto.timeline.json'),receipt=read('auto-receipt.json');
    assert.equal(read('cut-report.json').ok,true);
    assert.equal(read('subtitle-report.json').ok,true);
    assert.deepEqual(Object.keys(timeline.target.durationBand).sort(),['maxSeconds','minSeconds']);
    assert.deepEqual(receipt.target.durationBand,timeline.rhythmDirection.durationBand);
    assert.equal(receipt.plan.plannedSeconds,target);
    assert.equal(receipt.target.requestedSeconds,target);
    assert.equal(timeline.rhythmDirection.mode,'natural');
  }
});

test('auto reserves measured opening beats rather than guessing the nominal 0.8s',()=>{
  const {input,analysis}=bookends();
  const music={schemaVersion:'workloom.video-edit/rhythm-music/v1' as const,path:'/test/bed.wav',sha256:'b'.repeat(64),trackId:'pulse',
    durationSeconds:20,onsetTimesSeconds:[0.5,0.8,1,1.5],method:'fixture',source:{path:'/test/source.wav',sha256:'b'.repeat(64),trackId:'pulse',
      license:'owned',sectionStartSeconds:0,sectionEndSeconds:20,entrySeconds:0,repeat:false}};
  input.target.durationSeconds=10.5;
  const y=planAutoRhythm(input,{music,analyses:[analysis],story:{rhythm:{mode:'opening',beatSync:true,durationBand:{minSeconds:10.5,maxSeconds:10.5}}}});
  assert.equal(y.reservedSeconds,1.5);
  assert.equal(y.plannedSeconds,10.5);
});
