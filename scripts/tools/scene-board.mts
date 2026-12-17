/** Private G6 editing aid. Only scene-archive preview and lock can authorize a selection. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { inspectSceneInventory, readSceneDraft, sceneBoardPreview } from "../../packages/video-studio/src/scene-archive.js";
import { sceneInbox } from "../../packages/video-studio/src/scene-handoff.js";
import { privateFile, SceneArchiveError, sceneCheck, sceneHash } from "../../packages/video-studio/src/scene-image.js";

const jsonLimit = 4 * 1024 * 1024;
const boardLimit = 64 * 1024 * 1024;
function record(raw: unknown) {
  sceneCheck(raw && typeof raw === "object" && !Array.isArray(raw), "SCENE_REQUEST_INVALID");
  return raw as Record<string, unknown>;
}
function readRequest(bytes: Buffer) {
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString("utf8")); }
  catch { throw new SceneArchiveError("SCENE_REQUEST_INVALID"); }
  const data = record(raw);
  const text = (v: unknown) => {
    sceneCheck(typeof v === "string" && v.length > 0 && v.length <= 128, "SCENE_REQUEST_INVALID");
    return v;
  };
  const hint = (v: unknown) => typeof v === "string" && !/(?:data:|https?:\/\/|file:)/i.test(v) ? v.slice(0, 800) : "";
  sceneCheck(Array.isArray(data.shots) && data.shots.length > 0 && data.shots.length <= 1000, "SCENE_REQUEST_INVALID");
  const shots = data.shots.map(rawShot => {
    const row = record(rawShot);
    return { shotId: text(row.shotId), sceneId: hint(row.sceneId), spaceId: hint(row.spaceId), scene: hint(row.scene), camera: hint(row.camera) || hint(row.camera_movement),
      composition: hint(row.composition), action: hint(row.action) };
  });
  return { shots, input: {
    tenantId: text(data.tenantId), workspaceId: text(data.workspaceId), projectId: text(data.projectId),
    modelId: text(data.modelId), aspectRatio: text(data.aspectRatio), shotIds: shots.map(row => row.shotId), requestSha256: sceneHash(bytes),
  } };
}

function snapshot(root: string, inventoryName: string) {
  const { shots, input } = readRequest(privateFile(root, "request.json", jsonLimit));
  const inventory = { path: join(root, inventoryName), sha256: sceneHash(privateFile(root, inventoryName, jsonLimit)) };
  const now = Date.now();
  const project = { ...input, inventory, now };
  const draft = readSceneDraft(project);
  sceneCheck(draft.shots.every((row, i) => !shots[i]?.spaceId || !("spaceId" in row) || shots[i]?.spaceId === row.spaceId),
    "SCENE_SPACE_MISMATCH");
  // Always pin a browser edit to the same request, even if the original draft was made manually.
  draft.requestSha256 = input.requestSha256;
  const images: Record<string, string> = Object.create(null);
  let imageBytes = 0;
  const previews = draft.views.map(view => {
    // Do not copy arbitrary links, absolute paths or traversal strings into the exported draft.
    for (const ref of [view.sourceRef, view.rightsRef]) {
      sceneCheck(ref.split("/").every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,180}$/u.test(part)
        && !/[ .]$/.test(part)), "SCENE_PATH_INVALID");
    }
    const state = draft.spaces.find(row => row.spaceId === view.spaceId && row.stateId === view.stateId);
    if (!state) return { code: "SCENE_STATE_MISSING" };
    try {
      const { jpeg, grant, crop } = sceneBoardPreview({ root, scope: draft.scope, state, view, now });
      const sha256 = sceneHash(jpeg);
      if (!images[sha256]) {
        imageBytes += jpeg.length;
        sceneCheck(imageBytes <= boardLimit, "SCENE_BOARD_TOO_LARGE");
        images[sha256] = jpeg.toString("base64");
      }
      return { sha256, crop, evidenceId: grant.evidenceId, validFrom: grant.validFrom, expiresAt: grant.expiresAt,
        permissions: grant.permissions };
    } catch (error) {
      if (!(error instanceof SceneArchiveError) || error.code === "SCENE_BOARD_TOO_LARGE") throw error;
      return { code: error.code };
    }
  });
  const report = inspectSceneInventory(project);
  sceneCheck(report.shots.every(row => row.status !== "selected" ||
    previews[draft.views.findIndex(view => view.viewId === row.viewId)]?.sha256 === row.sha256), "SCENE_SELECTION_CHANGED");
  const finished = Date.now();
  sceneCheck(previews.every(item => !item.expiresAt || Date.parse(item.expiresAt) > finished), "SCENE_RIGHTS_EXPIRED");
  sceneCheck(input.requestSha256 === sceneHash(privateFile(root, "request.json", jsonLimit))
    && inventory.sha256 === sceneHash(privateFile(root, inventoryName, jsonLimit)), "SCENE_SELECTION_CHANGED");
  return { shots, draft, previews, images, createdAt: finished, inventorySha256: inventory.sha256,
    selection: report.shots.map(({ status, code, viewId }) => ({ status, code, viewId })) };
}

const css = String.raw`
:root{color-scheme:dark;--bg:#101417;--pane:#181e22;--line:#30393e;--muted:#a6b3bb;--ink:#f4f6f5;--mint:#91ebce;--amber:#ffca80}
*{box-sizing:border-box} body{background:var(--bg);color:var(--ink);margin:0;font:14px/1.55 system-ui,"PingFang SC","Microsoft YaHei",sans-serif}
body,button,textarea,input{overflow-wrap:anywhere} button,input,textarea,select{font:inherit;color:inherit;border:1px solid var(--line);border-radius:8px;background:#20282d;padding:9px 12px;min-width:0}
button{cursor:pointer;font-weight:550;transition:background-color .15s,border-color .15s}button:hover:not(:disabled),select:hover{background:#303b41;border-color:#687981}
button:active:not(:disabled){transform:translateY(1px)}button:disabled{opacity:.45;cursor:not-allowed}
:focus-visible{outline:3px solid #94e7ff;outline-offset:2px} [hidden]{display:none!important}
strong,h1,h2,p{margin:0}h1{font-size:21px;letter-spacing:.04em}h2{font-size:16px}.hint,small,footer{color:var(--muted);font-size:13px}
.wrap{width:min(1640px,100%);margin:auto;padding:0 clamp(16px,3vw,42px)}
header,.line,.controls,footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap}.spread,header,footer{justify-content:space-between}
header{padding:22px 0 18px;border-bottom:1px solid var(--line)}.mast{padding:2px 12px 2px 0;border-right:1px solid #455059;font-weight:700;letter-spacing:.07em;color:var(--mint);font-size:16px}
#project{margin-top:6px;line-height:1.5;color:var(--muted)} .primary{background:var(--mint);border-color:var(--mint);color:#092b20}
.primary:hover:not(:disabled){background:#baf9e5;color:#071d16}.ok{color:var(--mint)}.warn,[role=alert]{color:var(--amber)}
#summary,.tag,.counter{font-size:13px;font-variant-numeric:tabular-nums}
#feedback{margin:12px 0}#feedback:empty{display:none}
main{display:grid;grid-template-columns:minmax(215px,21%) minmax(0,1fr) minmax(268px,24%);gap:24px;margin:24px 0;align-items:start}
main>*{min-width:0}aside,.card{background:var(--pane);border:1px solid var(--line);border-radius:14px;padding:17px}
#filter{width:100%;margin:14px 0 9px}#queue{display:grid;gap:7px;max-height:calc(100vh - 265px);overflow-y:auto;padding:4px;margin:0 -4px}
.shot{display:flex;align-items:center;gap:10px;padding:11px 9px;width:100%;text-align:left;background:transparent;border-color:transparent}
.shot[aria-current=true],.choice[aria-pressed=true]{background:#203831;border-color:#68c3a6}
.thumb{width:64px;aspect-ratio:1.55;flex:none;border-radius:5px;background:#0d1214;display:grid;place-items:center;color:var(--muted);object-fit:contain}
.shot>span:last-child{display:grid;gap:3px;min-width:0}.shot strong{font-size:14px}.shot small,.choice span{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#shotName{font-weight:650;font-size:18px}.counter{color:var(--muted)}.nav button{padding:4px 12px;font-size:18px}
.viewport{background:#070a0c;position:relative;margin:14px 0 10px;aspect-ratio:16/9;display:grid;place-items:center;border-radius:11px;overflow:hidden}
#screen{width:100%;height:100%;position:absolute;inset:0;object-fit:contain}
#empty{color:var(--muted);text-align:center;max-width:80%}.legend{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--muted)}
.legend label{cursor:pointer}input[type=checkbox]{accent-color:var(--mint);vertical-align:middle}
#notes,.data{margin:12px 0;display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:12px;row-gap:8px}
dt,dd{margin:0}dt{color:var(--muted)}.section{padding-top:17px;border-top:1px solid var(--line);margin-top:17px}
#choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(136px,1fr));gap:10px;margin:12px 0;max-height:405px;overflow:auto;padding:3px}
.choice{text-align:left;padding:7px;background:var(--pane);display:grid;gap:5px;align-content:start}
.choice .thumb{width:100%;aspect-ratio:16/9}.choice .warn{white-space:normal}.choice:disabled{opacity:.8}
#lookup{width:min(100%,205px);font-size:13px;padding:7px 10px}
.card{display:grid;gap:10px}.card>*,.card label,dl,dd{min-width:0}.card button,textarea,.card select{width:100%}
.card .data{font-size:13px;margin:0;row-gap:7px}.card h2+strong{font-size:16px}.card textarea{resize:vertical;min-height:68px}
.card .section{margin-top:4px;padding-top:14px}.card .stack{display:grid;gap:8px}.card p{font-size:13px}
.tag{padding:4px 9px;border-radius:5px;background:#283239}#restore{background:transparent}
footer{border-top:1px solid var(--line);padding:18px 0 26px}#feedback{padding:12px 16px;background:#202c32;border-radius:8px}
@media(max-width:1100px){main{grid-template-columns:minmax(0,1fr) minmax(250px,31%);gap:18px}aside{grid-column:1/-1;padding:12px}
#queue{display:flex;max-height:none;overflow-x:auto;margin-top:6px}#filter{width:170px;margin:0}.shot{flex:0 0 178px}aside .spread{gap:6px}}
@media(max-width:720px){main{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;margin:16px 0}header{padding:15px 0;gap:14px}.controls{justify-content:space-between;width:100%;gap:8px}
#summary{font-size:12px}.controls button{font-size:13px}h1{font-size:19px}.mast{font-size:14px}.shot{flex-basis:156px;padding:7px}.thumb{width:50px}
#shotName{font-size:16px}#lookup{width:160px}.nav{gap:8px}#choices{grid-auto-flow:column;grid-auto-columns:140px;grid-template-columns:none;overflow:auto}
#notes{font-size:13px}#feedback{font-size:13px}.card{padding:15px}#filter{width:150px}.counter{font-size:12px}.line{gap:8px}}
`;

const client = String.raw`
"use strict";
const byId = id => document.getElementById(id);
const {draft, shots, selection, previews, images, createdAt, inventorySha256} = JSON.parse(byId("data").textContent);
const views = draft.views;
const viewIndex = new Map(views.map((view,i) => [view.viewId,i]));
const initial = draft.shots.map((row,i) => selection[i].status === "selected" ? {...row, viewId:selection[i].viewId} : {...row});
const edited = initial.slice();
const reasons = {
  SCENE_SHOT_UNASSIGNED:"待分配场景图",SCENE_STATE_MISSING:"空间状态缺失",SCENE_VIEW_MISSING:"缺少匹配的机位",
  SCENE_REAL_VIEW_MISSING:"需补交该机位的实景照片",SCENE_LOCATION_UNVERIFIED:"地点未经实拍核验",
  SCENE_NOT_CLEAN:"人物或水印检查未通过",SCENE_RIGHTS_INVALID:"授权记录不完整",SCENE_RIGHTS_DENIED:"未取得项目使用许可",
  SCENE_RIGHTS_EXPIRED:"许可未生效或已过期",SCENE_VIEW_MISMATCH:"空间、版本或机位不匹配",SCENE_SOURCE_CHANGED:"原图已变化",
  SCENE_SAFE_AREA_MISSING:"标题安全区不足",SCENE_LANDMARK_CUT:"裁切会遮挡地标",SCENE_CROP_INVALID:"画幅或裁切不合规",
  SCENE_FILE_UNAVAILABLE:"原图或许可文件不可读",SCENE_DECODE_FAILED:"图片解码失败"
};
const explain = code => reasons[code] || ("需核查 " + code);
const date = time => new Date(time).toLocaleString("zh-CN",{hour12:false});
const active = p => p && p.sha256 && Date.parse(p.validFrom) <= Date.now() && Date.now() < Date.parse(p.expiresAt);
function permitted() { return previews.map(p => !!active(p)); }
let permissions = permitted();
const target = row => row.need === "required" || row.need === "optional";
const constraint = i => target(initial[i]) ? initial[i] : null;
function matches(i,v) {
  const t = constraint(i);
  return (!shots[i].spaceId || shots[i].spaceId === v.spaceId)
    && (!t || t.spaceId === v.spaceId && t.stateId === v.stateId && t.cameraId === v.cameraId);
}
const within = ([x,y,w,h],[a,b,c,d]) => x <= a && y <= b && a+c <= x+w && b+d <= y+h;
function problem(i,v) {
  const p = previews[v], view = views[v], t = constraint(i);
  if (!view) return selection[i].code || "SCENE_VIEW_MISSING";
  if (!matches(i,view)) return "SCENE_VIEW_MISMATCH";
  if (!active(p)) return p.code || "SCENE_RIGHTS_EXPIRED";
  if (t && t.safeRect) {
    const [x,y,w,h] = t.safeRect, projected = [x+p.crop[0], y+p.crop[1], w,h];
    if (!within(p.crop,projected) || !view.clearAreas?.some(rect => within(rect,projected))) return "SCENE_SAFE_AREA_MISSING";
  }
  return "";
}
function state(i) {
  const row = edited[i];
  if (row.need === "none") return {name:"无需场景图",detail:row.reason};
  const v = viewIndex.get(row.viewId);
  const code = row.need === "unassigned" ? "SCENE_SHOT_UNASSIGNED" : problem(i,v);
  if (code) return {name:row.need === "optional" ? "可选未命中" : "待补图",detail:explain(code),gap:true};
  return {name:row.need === "optional" ? "可选已配" : "必需已配",detail:views[v].description,v};
}
let current = 0, candidate, epoch = 0;
function notify(message,error=false) {
  byId("feedback").textContent = message;
  byId("feedback").className = error ? "warn" : "ok";
  byId("localFeedback").textContent = message;
  byId("localFeedback").className = error ? "warn" : "ok";
}
function node(tag,text,cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function facts(id,rows) {
  const box = byId(id);
  box.replaceChildren();
  for (const [key,value] of rows) {
    if (value) box.append(node("dt",key),node("dd",value));
  }
}
function thumb(v) {
  if (v === undefined || !active(previews[v])) return node("span","—","thumb");
  const img = node("img",undefined,"thumb");
  img.alt = "";
  img.loading = "lazy";
  img.src = "data:image/jpeg;base64," + images[previews[v].sha256];
  img.onerror = () => img.replaceWith(node("span","不可读","thumb"));
  return img;
}
function queue() {
  const statuses = edited.map((_,i)=>state(i));
  const used = statuses.filter(s=>s.v!==undefined).length;
  const gaps = statuses.filter(s=>s.gap).length;
  byId("summary").textContent = used+" 已配  ·  "+gaps+" 待处理  ·  "+(shots.length-used-gaps)+" 无需";
  const box = byId("queue");
  const left = box.scrollLeft, top = box.scrollTop;
  box.replaceChildren();
  const query = byId("filter").value.toLowerCase().trim();
  shots.forEach((shot,i)=>{
    const s = statuses[i];
    if (query && ![shot.shotId,shot.scene,shot.sceneId,shot.camera,s.name,s.detail].join(" ").toLowerCase().includes(query)) return;
    const btn = node("button",undefined,"shot"), caption = node("span");
    btn.setAttribute("aria-current",String(i === current));
    btn.title = s.detail;
    caption.append(node("strong",shot.shotId),node("small",s.name,s.gap?"warn":s.v!==undefined?"ok":""));
    btn.append(thumb(s.v),caption);
    btn.onclick = ()=>focusShot(i);
    box.append(btn);
  });
  if (!box.children.length) box.append(node("small","未找到镜头，请更换关键词。"));
  box.scrollLeft = left; box.scrollTop = top;
}
function choices() {
  const box = byId("choices"), query = byId("lookup").value.trim().toLowerCase();
  const left = box.scrollLeft, top = box.scrollTop;
  box.replaceChildren();
  views.forEach((view,v)=>{
    if (!matches(current,view)) return;
    const fields = [view.viewId,view.spaceId,view.stateId,view.description,view.cameraId,view.evidenceId];
    if (query && !fields.join(" ").toLowerCase().includes(query)) return;
    const issue = problem(current,v);
    const caption = (v===state(current).v?"已配 · ":"") + view.description;
    const btn = node("button",undefined,"choice");
    btn.setAttribute("aria-pressed",String(v===candidate));
    btn.title = fields.join(" · ");
    btn.disabled = !!issue;
    btn.append(thumb(v),node("span",caption),node("span",issue?explain(issue):view.cameraId,issue?"warn":"hint"));
    btn.onclick = ()=>{candidate=v; notify(""); details(); choices();};
    box.append(btn);
  });
  byId("totalViews").textContent = box.childElementCount;
  if (!box.children.length) box.append(node("small",query?"没有匹配的候选。":"暂无匹配视图，请补充本机库存。"));
  box.scrollLeft = left; box.scrollTop = top;
}
function draw() {
  const canvas = byId("screen"), message = byId("empty");
  const ticket = ++epoch;
  canvas.hidden = true;
  message.hidden = false;
  if (candidate === undefined || problem(current,candidate)) {
    const s=state(current);
    message.textContent = s.detail + (s.gap ? "。请选取获准的候选图，或补齐库存。" : "");
    return;
  }
  const p = previews[candidate], view = views[candidate], shot = constraint(current);
  message.textContent = "正在载入构图…";
  const img = new Image();
  img.onerror = ()=>{ if(ticket===epoch) message.textContent="预览解码失败，请重新生成分镜表。"; };
  img.onload = ()=>{
    if (ticket!==epoch || !active(p)) return;
    const [x,y,w,h] = p.crop, scale = Math.min(1,1800/Math.max(w,h));
    canvas.width = Math.round(w*scale); canvas.height = Math.round(h*scale);
    const ctx = canvas.getContext("2d");
    if(!ctx){ message.textContent="浏览器不支持本地构图预览。"; return; }
    ctx.scale(scale,scale); ctx.drawImage(img,0,0,w,h);
    if(byId("guides").checked){
      const stroke=(r,color,dx=0,dy=0)=>{
        ctx.lineWidth=Math.max(2,w/250);ctx.strokeStyle=color;ctx.fillStyle=color+"22";
        ctx.fillRect(r[0]-dx,r[1]-dy,r[2],r[3]);ctx.strokeRect(r[0]-dx,r[1]-dy,r[2],r[3]);
      };
      for(const rect of view.protectedAreas||[]) stroke(rect,"#ffbd61",x,y);
      if(shot?.safeRect) stroke(shot.safeRect,"#73ffcd");
    }
    canvas.setAttribute("aria-label",view.description+"，"+w+" × "+h);
    message.hidden = true; canvas.hidden = false;
  };
  img.src="data:image/jpeg;base64,"+images[p.sha256];
}
function siblings(i) {
  const id=edited[i].viewId;
  return id ? edited.flatMap((row,j)=>i!==j && row.viewId===id ? [j] : []) : [];
}
function details() {
  const i = current, row = edited[i], s = state(i), view = views[candidate], p = previews[candidate];
  const others = siblings(i);
  const usable = !!view && !problem(i,candidate);
  const changed = usable && candidate!==s.v;
  byId("status").textContent = s.name;
  byId("status").className = "tag "+(s.gap?"warn":s.v!==undefined?"ok":"");
  byId("gap").textContent = s.gap ? s.detail : row.need==="none" ? "无需原因 · "+row.reason : "";
  byId("shown").textContent = !usable ? "未选图" : (changed ? "候选预览" : "当前视图")+" · "+view.viewId+" / v"+view.revision;
  byId("source").textContent = usable ? view.description : "选择一个可用视图";
  byId("format").textContent = usable ? p.crop[2]+" × "+p.crop[3]+" px" : draft.scope.aspectRatio;
  byId("apply").textContent = s.v===undefined ? "分配给本镜" : "替换本镜";
  byId("apply").disabled = !usable || (!changed && row.need===byId("need").value);
  byId("restore").disabled = row===initial[i] && candidate===s.v;
  byId("impact").textContent = others.length
    ? "原图还用于 "+others.map(j=>shots[j].shotId).join("、")+"。只替换本镜将保留其他镜头。"
    : "本镜未与其他镜头共用视图。";
  byId("group").hidden = !others.length || !changed;
  byId("group").disabled = !changed || others.some(j=>problem(j,candidate));
  byId("group").textContent = "替换共用的 "+(others.length+1)+" 镜";
  if (others.length && changed && byId("group").disabled) byId("impact").textContent+=" 部分镜头的构图不符，不能一并替换。";
  const spatial = usable && draft.spaces.find(item=>item.spaceId===view.spaceId && item.stateId===view.stateId);
  facts("evidence",usable ? [
    ["空间",view.spaceId+" · "+view.stateId],["状态",spatial.description],["机位",view.cameraId],
    ["来源",({photo:"照片",illustration:"插画",generated:"生成图"})[view.origin]+" · "+view.evidenceId],
    ["地点",spatial.truth==="verified-location"?"实景已核验":"虚构空间"],
    ["授权",p.evidenceId],["用途",p.permissions.map(k=>({"model-input":"模型输入",derive:"裁切派生","generated-output":"生成物使用"})[k]).join("、")],
    ["有效至",date(p.expiresAt)],["原图摘要",view.sourceSha256.slice(0,16)+"…"],["裁切起点",p.crop[0]+", "+p.crop[1]]
  ] : []);
  draw();
}
function focusShot(i) {
  current=i;
  const shot=shots[i], row=edited[i], t=constraint(i), s=state(i);
  candidate=s.v;
  byId("lookup").value="";
  byId("shotName").textContent=shot.shotId+(shot.sceneId?" · "+shot.sceneId:"");
  byId("counter").textContent=(i+1)+" / "+shots.length;
  byId("prev").disabled=i===0;byId("next").disabled=i===shots.length-1;
  byId("reason").value=row.reason||"";
  byId("reason").setCustomValidity("");
  byId("need").value=target(row)?row.need:t?.need||"required";
  facts("notes",[["场景",shot.scene],["运镜",shot.camera],["构图",shot.composition],["动作",shot.action],
    ["限定",t ? [t.spaceId,t.stateId,t.cameraId].join(" · ") : shot.spaceId || "按本镜需求选择合规视图"]]);
  queue();choices();details();
  byId("queue").querySelector('[aria-current="true"]')?.scrollIntoView({block:"nearest",inline:"nearest"});
}
function assign(group) {
  if(candidate===undefined) return;
  const indexes=group?[current,...siblings(current)]:[current];
  if(indexes.some(i=>problem(i,candidate))) { notify("许可、机位或构图不匹配，未执行替换。",true);return; }
  const v=views[candidate];
  for(const i of indexes) {
    const row=edited[i];
    edited[i]={...constraint(i),shotId:shots[i].shotId,need:i===current?byId("need").value:row.need,
      spaceId:v.spaceId,stateId:v.stateId,cameraId:v.cameraId,viewId:v.viewId};
  }
  focusShot(current);notify("已更新 "+indexes.map(i=>shots[i].shotId).join("、")+" 的本地草稿。");
}
byId("skip").onclick=()=>{
  const field=byId("reason"), reason=field.value.trim();
  if(!reason || reason.length>300 || /[\p{C}\p{Zl}\p{Zp}@＠【】\/\\]/u.test(reason)){
    field.setCustomValidity("请输入 1 至 300 字的单行原因，不含路径、括号标签和 @。");
    field.reportValidity();return;
  }
  edited[current]={shotId:shots[current].shotId,need:"none",reason};
  focusShot(current);notify(shots[current].shotId+" 已注明无需场景图。");
};
byId("reason").oninput=()=>byId("reason").setCustomValidity("");
byId("restore").onclick=()=>{edited[current]=initial[current];focusShot(current);notify("已恢复本镜原始选择。");};
byId("apply").onclick=()=>assign(false);
byId("group").onclick=()=>assign(true);
byId("prev").onclick=()=>{notify("");focusShot(current-1);};
byId("next").onclick=()=>{notify("");focusShot(current+1);};
byId("guides").onchange=draw;
byId("need").onchange=details;
byId("filter").oninput=queue;
byId("lookup").oninput=choices;
byId("download").onclick=()=>{
  try {
    const failed=edited.findIndex((row,i)=>row.viewId && problem(i,viewIndex.get(row.viewId))==="SCENE_RIGHTS_EXPIRED");
    if(failed>=0) {focusShot(failed);notify("许可已过期，请更新授权并重新生成分镜表。",true);return;}
    const blob=new Blob([JSON.stringify({...draft,shots:edited})+"\n"],{type:"application/json"});
    if(blob.size>4194304) throw new Error("limit");
    const anchor=node("a");
    anchor.download="inventory-draft-v"+draft.revision+".json";
    anchor.href=URL.createObjectURL(blob);
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(()=>URL.revokeObjectURL(anchor.href),10000);
    const gap=edited.filter((row,i)=>state(i).gap && row.need!=="optional").length;
    notify("已请求下载 "+anchor.download+"。"+(gap?"还有 "+gap+" 镜未分配。":"")+"请保存到私有目录，用 scene-archive 预检后再锁版。");
  } catch {notify("导出失败。请检查下载权限和草稿大小上限 4 MB。",true);}
};
byId("project").textContent=draft.scope.projectId+"  ·  "+draft.scope.aspectRatio+"  ·  HappyWan  ·  库存 v"+draft.revision;
byId("stamp").textContent="离线快照 "+date(createdAt)+" · "+inventorySha256.slice(0,12);
focusShot(0);
byId("loading").hidden=true;byId("download").disabled=false;
setInterval(()=>{
  const next=permitted();
  if(next.some((allowed,i)=>permissions[i]!==allowed)){
    permissions=next;queue();choices();details();notify("许可状态已变化，请用最新库存重新预检。",true);
  }
},1000);
`;

function html(data: ReturnType<typeof snapshot>) {
  const hash = (text: string) => createHash("sha256").update(text).digest("base64");
  // No request or inventory value is part of an executable script, attribute or HTML fragment.
  const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; connect-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; style-src 'sha256-${hash(css)}'; script-src 'sha256-${hash(client)}'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>场景分镜表 · WorkLoom Edit</title><style>${css}</style></head>
<body><div class="wrap">
<header><div><div class="line"><span class="mast">WorkLoom Edit</span><h1>场景分镜表</h1></div><p id="project"></p></div>
<div class="controls"><span id="summary"></span><button class="primary" id="download" disabled>导出草稿 ↓</button></div></header>
<p role="status" id="loading">正在读取本地分镜。若界面未加载，请检查浏览器是否启用了 JavaScript。</p>
<p role="status" id="feedback"></p>
<main>
<aside><div class="line spread"><h2>镜头</h2><input type="search" id="filter" aria-label="筛选镜头" placeholder="镜号、场景或状态"></div><nav id="queue" aria-label="镜头列表"></nav></aside>
<section><div class="line spread"><div class="line"><h2 id="shotName"></h2><span id="status"></span></div>
<div class="line nav"><span class="counter" id="counter"></span><button aria-label="上一镜" id="prev">‹</button><button aria-label="下一镜" id="next">›</button></div></div>
<div class="viewport"><p id="empty"></p><canvas id="screen" hidden></canvas></div>
<div class="line spread"><strong id="shown"></strong><small id="format"></small></div>
<div class="legend"><label><input type="checkbox" id="guides" checked>构图标记</label><span class="ok">▢ 标题安全区</span><span class="warn">▢ 地标保护区</span></div>
<p class="warn" id="gap"></p>
<dl id="notes"></dl>
<div class="section"><div class="line spread"><h2>候选视图 <span class="counter" id="totalViews"></span></h2>
<input type="search" id="lookup" placeholder="空间、机位或来源" aria-label="检索候选视图"></div><div id="choices"></div></div>
</section>
<section class="card"><h2>视图与许可</h2><strong id="source"></strong><dl class="data" id="evidence"></dl>
<div class="section stack"><p id="impact" class="hint"></p>
<select id="need" aria-label="场景图需求"><option value="required">必需 · 缺图时停止</option><option value="optional">可选 · 缺图时允许跳过</option></select>
<button id="apply" class="primary"></button><button id="group" hidden></button><button id="restore">恢复本镜</button>
<p id="localFeedback"></p></div>
<div class="section stack"><label for="reason">本镜无需场景图</label>
<textarea maxlength="300" id="reason" rows="2" placeholder="请说明原因，例如只拍产品细节"></textarea><button id="skip">标记无需</button></div></section>
</main>
<footer><span>仅供项目内部选图。导出后还需重新预检和锁版，尚未送交模型。</span><span id="stamp"></span></footer></div>
<script type="application/json" id="data">${json}</script><script>${client}</script></body></html>`;
}

function run() {
  const { values } = parseArgs({ options: {
    root: { type: "string" }, name: { type: "string" }, inventory: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return "scene-board --root <私有目录绝对路径> [--inventory inventory-draft-v1.json] [--name scene-board-v2.html]  详见 docs/scene-board.md";
  const root = sceneInbox({ HR_SCENE_ARCHIVE_INBOX: values.root });
  const name = values.name ?? "scene-board.html";
  sceneCheck(values.inventory === undefined || /^inventory-[A-Za-z0-9_-]{1,100}\.json$/.test(values.inventory), "SCENE_INVENTORY_NAME_INVALID");
  sceneCheck(root && /^scene-board(?:-[A-Za-z0-9_-]{1,64})?\.html$/.test(name), "SCENE_ARGUMENT_INVALID");
  const target = join(root, name);
  sceneCheck(!existsSync(target), "SCENE_BOARD_EXISTS");
  const data = snapshot(root, values.inventory ?? "inventory.json");
  const temp = join(root, ".scene-board-" + randomUUID() + ".tmp");
  sceneCheck(realpathSync(root) === root, "SCENE_PATH_INVALID");
  writeFileSync(temp, html(data), { flag: "wx", mode: 0o600 });
  try {
    sceneCheck(realpathSync(root) === root, "SCENE_PATH_INVALID");
    linkSync(temp, target);
  } finally {
    unlinkSync(temp);
  }
  return JSON.stringify({ board: name, shots: data.shots.length, available: data.previews.filter(p => p.sha256).length,
    gaps: data.selection.filter(s => s.status === "gap").length, inventorySha256: data.inventorySha256 });
}

try { console.log(run()); }
catch (error) {
  console.error(error instanceof SceneArchiveError ? error.code
    : (error as NodeJS.ErrnoException).code === "EEXIST" ? "SCENE_BOARD_EXISTS" : "SCENE_BOARD_IO_OR_ARGUMENT_INVALID");
  process.exitCode = 1;
}
