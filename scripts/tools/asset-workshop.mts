/** Operator-only CLI. Paths for files, host identity and network trust never come from model prompts. */
import { linkSync, lstatSync, mkdtempSync, rmSync, unlinkSync, constants, closeSync, fstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { AssetWorkshop, WorkshopError, type WorkshopDraftInput, type WorkshopImpactReportInput, type WorkshopRemoteRequest,
  type WorkshopRemoteResult, type WorkshopPlanInput } from "../../packages/video-studio/src/asset-workshop.js";
import { auditAssetViews, deriveAssetMedia, inspectAssetMedia } from "../../packages/video-studio/src/asset-media.js";
import { receiveProductShots } from "./lib/asset-film-usage.mjs";
import { EditAssetSupply } from "../../packages/video-studio/src/asset-supply.js";

import { coordinateAssets, missingWork } from "../../packages/video-studio/src/asset-director.js";
import { assetEngine } from "./lib/asset-engine.mjs";

const commands = ["coordinate","replace-view","engine","draft","candidate","candidates","supplement","publish","suspend","search","rank-search","similar","plan","bind",
  "binding","read","impacts","impact-report","usage","feedback","history","inspect","derive","audit","team-search","team-supplement","team-replies","team-report","receive-film"];
function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new WorkshopError("MISSING_" + name);
  return value;
}

function inputFile(path: string, max: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > max) throw new WorkshopError("INVALID_INPUT_SIZE");
    const data = readFileSync(fd);
    if (data.length !== stat.size) throw new WorkshopError("INPUT_CHANGED");
    return data;
  } finally { closeSync(fd); }
}

function reader() {
  let bytes = 0;
  return (path: string) => {
    if (typeof path !== "string" || !path || isAbsolute(path)) throw new WorkshopError("INVALID_INPUT_PATH");
    const root = realpathSync(required("EDIT_ASSET_INBOX"));
    const full = resolve(root,path);
    if (relative(root,full).startsWith("..") || realpathSync(full) !== full) throw new WorkshopError("INVALID_INPUT_PATH");
    const data = inputFile(full, 25 * 1024 * 1024);
    bytes += data.length;
    if (bytes > 128 * 1024 * 1024) throw new WorkshopError("BATCH_TOO_LARGE");
    return data;
  };
}

function remoteKey(r: WorkshopRemoteRequest) {
  return JSON.stringify([r.tenantId,r.workspaceId,r.projectId,r.purpose,r.kind,r.assetId,r.revisionId,r.truth,r.view,
    Object.entries(r.fields).sort(([a],[b])=>a.localeCompare(b))]);
}

type RequestedView = Omit<WorkshopDraftInput["views"][number],"data"> & {file:string};
export async function runWorkshop(command:string, input:Record<string,unknown>, output?:string): Promise<unknown> {
  if (!commands.includes(command) || !input || typeof input !== "object" || Array.isArray(input)) throw new WorkshopError("INVALID_COMMAND");
  if (command === "coordinate") {
    const proposal = coordinateAssets(input);
    const plan = await runWorkshop("plan",proposal.request as unknown as Record<string,unknown>) as Parameters<typeof missingWork>[0];
    return {...proposal,plan,work:missingWork(plan)};
  }
  const read = reader();
  const write = (bytes:Buffer) => {
    if (!output) throw new WorkshopError("MISSING_OUTPUT");
    writeFileSync(output,bytes,{mode:0o600,flag:"wx"});
    return {bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex")};
  };
  if (command === "engine") {
    const files = input.files ?? [];
    if (!Array.isArray(files) || files.length>24) throw new WorkshopError("INVALID_FILES");
    return assetEngine(input.operation,input.params,files.map(read),output);
  }
  if (command === "inspect") {
    const {thumbnailRGBA:_thumbnail,...info} = inspectAssetMedia(read(String(input.file)));
    return info;
  }
  if (command === "derive") {
    if (!Array.isArray(input.files) || input.files.length > 24) throw new WorkshopError("INVALID_FILES");
    const result = deriveAssetMedia(input.files.map(read), input.recipe as Parameters<typeof deriveAssetMedia>[1]);
    return {...write(result.data),receipt:result.receipt};
  }
  if (command === "audit") {
    if (!Array.isArray(input.views) || input.views.length > 24) throw new WorkshopError("INVALID_VIEWS");
    return auditAssetViews(input.views.map(({file,...item})=>({...item,data:read(file)})),input.requiredViews as string[]);
  }
  const scope = {tenantId:required("EDIT_ASSET_TENANT_ID"),workspaceId:required("EDIT_ASSET_WORKSPACE_ID")};
  if (command === "impact-report") {
    const projectId = process.env.EDIT_ASSET_PROJECT_ID === undefined ? input.projectId : required("EDIT_ASSET_PROJECT_ID");
    if (input.projectId !== undefined && input.projectId !== projectId) throw new WorkshopError("WORKSHOP_PROJECT_MISMATCH",403);
    // Reporting has no media reader or remote resolver, even for platform references.
    const local = new AssetWorkshop({...scope,root:required("EDIT_ASSET_WORKSHOP_ROOT")});
    return local.impactReport({...input,projectId} as WorkshopImpactReportInput);
  }
  if (command === "receive-film") {
    if (typeof input.file !== "string" || typeof input.projectId !== "string") throw new WorkshopError("INVALID_INPUT");
    return receiveProductShots({...scope,root:required("EDIT_ASSET_WORKSHOP_ROOT")},input.projectId,read(input.file),
      required("WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY"));
  }
  const team = () => new EditAssetSupply({...scope,endpoint:required("ASSETS_URL"),token:required("ASSETS_TOKEN"),
    publicKey:required("ASSETS_PUBLIC_KEY"),actor:required("ASSETS_ACTOR"),consumer:required("ASSETS_CONSUMER")});
  if (command === "team-search") return team().search({...input,...scope} as Parameters<EditAssetSupply["search"]>[0]);
  if (command === "team-replies") return team().replies(input as Parameters<EditAssetSupply["replies"]>[0]);
  if (command === "team-supplement") return team().supplement(input as Parameters<EditAssetSupply["supplement"]>[0]);
  const live = new Map<string,WorkshopRemoteResult & {useId:string}>();
  const operation = command==="read" ? [input.bindingId,input.projectId,input.shotId,input.ordinal] : input;
  const previews = new Map<string,{sha256:string}|null>();
  const workshop = new AssetWorkshop({...scope,root:required("EDIT_ASSET_WORKSHOP_ROOT"),previewRemote(q) {
    const result = previews.get(remoteKey(q));
    if (!result) throw new WorkshopError("REMOTE_NOT_VERIFIED");
    return result;
  },resolveRemote(q) {
    const result = live.get(remoteKey(q));
    if (!result) throw new WorkshopError("REMOTE_NOT_VERIFIED");
    return result;
  }});
  if (command === "rank-search") {
    // Text / reference search over already usable local revisions only. Exact
    // permissions and publication scope still come from AssetWorkshop.search.
    const kk = ["character","product","scene"] as const;
    const purpose = input.purpose, projectId = input.projectId;
    const kind = input.kind;
    if (typeof purpose !== "string" || typeof projectId !== "string" ||
      (kind !== undefined && !kk.includes(kind as typeof kk[number])))
      throw new WorkshopError("WORKSHOP_INVALID");
    const kinds = kind === undefined ? [...kk] : [kind as typeof kk[number]];
    const found = kinds.flatMap(k => workshop.search({kind:k,purpose,projectId} as Parameters<AssetWorkshop["search"]>[0]));
    const query:Record<string,unknown> = {};
    for(const k of ["text","q","intent","must","prefer","diverseViews","limit"]) if(input[k]!==undefined) query[k]=input[k];
    if(query.limit===undefined) query.limit=20;
    const reference = input.reference as {file?:unknown;regionNormalized?:unknown}|undefined;
    if(reference!==undefined) {
      if(!reference || typeof reference!=="object" || Array.isArray(reference) || typeof reference.file!=="string")
        throw new WorkshopError("WORKSHOP_INVALID");
      query.reference = reference.regionNormalized===undefined ? {} : {regionNormalized:reference.regionNormalized};
    }
    if(query.text===undefined && query.q===undefined && reference===undefined)
      throw new WorkshopError("WORKSHOP_INVALID");
    const candidates = found.flatMap(revision => revision.views.map(view => {
      const claims = (revision as {claims?:Array<{field?:string;value?:string;evidence?:string}>}).claims ?? [];
      return {
        renditionId: createHash("sha256").update(JSON.stringify([revision.revisionId,view.view,view.sha256])).digest("hex"),
        assetId: revision.assetId, revisionId: revision.revisionId, kind: revision.kind, name: revision.name,
        role: view.view, view: view.view, origin: view.origin, sha256: view.sha256,
        width: view.width, height: view.height, truth: revision.truth,
        metadata: {...revision.fields, view:view.view, origin:view.origin, truth:revision.truth},
        analysis: {text: [revision.name,...claims.map(x=>[x.field,x.value,x.evidence].filter(Boolean).join(" "))].join(" "),
          width:view.width, height:view.height}
      };
    }));
    let finalCandidates = candidates;
    let inputs:Buffer[] = [];
    let bounded = false;
    if(reference!==undefined) {
      const pre:Record<string,unknown> = {...query};
      delete pre.reference;
      pre.limit=100;
      const preRank = assetEngine("rank",{query:pre,candidates},[]).results as Array<{renditionId:string}>;
      const foundIds = new Set(preRank.map(x=>x.renditionId));
      if(preRank.length>=100) bounded = true;
      finalCandidates = candidates.filter(c=>foundIds.has(c.renditionId));
      if(finalCandidates.length>23) bounded = true;
      finalCandidates = finalCandidates.slice(0,23);
      if(!finalCandidates.length) return {schema:"workloom.asset-rank-search/v1",upstream:null,
        candidates:candidates.length,candidateWindow:0,bounded,results:[]};
      inputs = [read(reference.file as string), ...finalCandidates.map(c=>workshop.preview({
        purpose,projectId,revisionId:c.revisionId,view:c.view
      }))];
      finalCandidates = finalCandidates.map((c,i)=>({...c,_input:i+1}));
    }
    const reply = reference===undefined
      ? assetEngine("rank",{query,candidates:finalCandidates},[])
      : assetEngine("rank",{query,candidates:finalCandidates,referenceInput:0},inputs);
    return {schema:"workloom.asset-rank-search/v1",upstream:reply.upstream,engine:reply.operation,
      candidates:candidates.length,candidateWindow:finalCandidates.length,bounded,results:reply.results};
  }
  async function fetchOne(q:WorkshopRemoteRequest) {
    const key = remoteKey(q);
    if (!live.has(key)) {
      if (live.size >= 24) throw new WorkshopError("REMOTE_BATCH_TOO_LARGE");
      const result = await team().fetch(q,command + "." + createHash("sha256").update(JSON.stringify(operation)).digest("hex"));
      if ([...live.values()].reduce((n, r) => n + r.data.length, result.data.length) > 128 * 1024 * 1024)
        throw new WorkshopError("REMOTE_BATCH_BYTES");
      live.set(key,result);
    }
  }
  if (command === "plan" || command === "bind") {
    const request = input as unknown as WorkshopPlanInput;
    // Validate the entire request via the local resolver before making a network call.
    const {round:_round,planHash:_hash,...plan} = input;
    const local = workshop.plan(plan as unknown as WorkshopPlanInput);
    if (command === "plan" && !local.gaps.some(g=>g.demand.source==="assets")) return local;
    if (command==="bind" && (!Number.isSafeInteger(input.round) || Number(input.round)<1 ||
      typeof input.planHash!=="string" || !/^[0-9a-f]{64}$/.test(input.planHash))) throw new WorkshopError("INVALID_BINDING");
    const {projectId,purpose} = request;
    for (const shot of request.shots) for (const item of shot.items) {
      if (item.source !== "assets") continue;
      const {kind,assetId,revisionId,fields={},truth} = item;
      if (!assetId || !revisionId) throw new WorkshopError("REMOTE_NEEDS_EXACT_ID");
      for (const view of item.views) {
        const query={...scope,projectId,purpose,kind,assetId,revisionId,fields,truth,view:view==="three-quarter" ? "threeQuarter" : view};
        if (command==="bind") { await fetchOne(query); continue; }
        const key=remoteKey(query);
        if (previews.has(key)) continue;
        if (previews.size>=24) throw new WorkshopError("REMOTE_BATCH_TOO_LARGE");
        try { previews.set(key,await team().preview(query)); }
        catch { previews.set(key,null); } // Resolve as an explicit per-shot gap. No fallback or local copy.
      }
    }
    return command === "plan" ? workshop.plan(request) : workshop.bind(input as Parameters<AssetWorkshop["bind"]>[0]);
  }
  if (command === "read" || command === "team-report") {
    const {bindingId,projectId,shotId,ordinal} = input as Parameters<AssetWorkshop["read"]>[0];
    const binding = workshop.binding({bindingId,projectId});
    const item = binding.shots.find(s=>s.shotId===shotId)?.items[ordinal];
    if (!item || item.ordinal!==ordinal) throw new WorkshopError("INPUT_UNKNOWN");
    if (command === "team-report") {
      const record = workshop.history({bindingId,projectId,shotId,ordinal}).find(r=>r.eventId===input.eventId);
      if (item.source!=="assets" || !item.decisionId || !record || !("sha256" in record)) throw new WorkshopError("NO_PLATFORM_USAGE");
      if (binding.purpose!=="edit.reference") throw new WorkshopError("PLATFORM_PURPOSE");
      const delivery = workshop.delivery({bindingId,projectId,shotId,ordinal});
      if (!delivery || delivery.sha256!==item.sha256) throw new WorkshopError("NO_PLATFORM_DELIVERY");
      const reported = await team().usage(delivery.decisionId,record.stage,record.sha256);
      if (reported.decisionId!==delivery.decisionId || reported.useId!==delivery.useId ||
        reported.resultHash!==record.sha256 || reported.stage!=="edit."+record.stage) throw new WorkshopError("PLATFORM_RECEIPT_MISMATCH");
      return reported;
    }
    if (item.source === "assets") {
      const {kind,assetId,revisionId,fields,view,truth} = item;
      const target = {...scope,projectId,purpose:binding.purpose,kind,assetId,revisionId,fields,view,truth};
      await fetchOne(target);
      const {decisionId,useId} = live.get(remoteKey(target))!;
      const bytes = workshop.read({bindingId,projectId,shotId,ordinal});
      const prior = workshop.delivery({bindingId,projectId,shotId,ordinal});
      if (prior && prior.decisionId!==decisionId && workshop.history({bindingId,projectId,shotId,ordinal}).some(e=>e.stage!=="feedback"))
        throw new WorkshopError("ALREADY_USED");
      if (!output) throw new WorkshopError("MISSING_OUTPUT");
      const staging = mkdtempSync(join(dirname(output),".edit-private-"));
      const file = join(staging,"verified");
      let published = false;
      try {
        writeFileSync(file,bytes,{mode:0o600,flag:"wx"});
        workshop.recordDelivery({bindingId,projectId,shotId,ordinal,sha256:item.sha256,decisionId,useId},()=>{
          linkSync(file,output);
          published = true;
        });
        return {bytes:bytes.length,sha256:item.sha256,decisionId,useId};
      } catch (error) {
        if (published) {
          const actual = lstatSync(output), source = lstatSync(file);
          if (actual.dev===source.dev && actual.ino===source.ino) unlinkSync(output);
        }
        throw error;
      } finally { rmSync(staging,{recursive:true,force:true}); }
    }
    return write(workshop.read({bindingId,projectId,shotId,ordinal}));
  }
  if (command === "draft" || command === "supplement" || command === "replace-view") {
    const {views,...rest} = input;
    if (!Array.isArray(views) || views.length>64) throw new WorkshopError("INVALID_VIEWS");
    const files = views.map(({file,...row}:RequestedView)=>({...row,data:read(file)}));
    if (command==="draft") return workshop.draft({...rest,views:files} as WorkshopDraftInput);
    if (command==="replace-view") {
      if (files.length!==1) throw new WorkshopError("INVALID_VIEWS");
      return workshop.replaceView({draftId:String(rest.draftId),view:files[0]!});
    }
    return workshop.supplement({draftId:String(rest.draftId),views:files});
  }
  if (command === "similar") {
    const {file,...query} = input;
    return workshop.similar({...query,data:read(String(file))} as Parameters<AssetWorkshop["similar"]>[0]);
  }
  switch (command) {
    case "candidate": case "candidates": case "publish": case "suspend": case "search": case "binding":
    case "impacts": case "usage": case "history": case "feedback":
      // Each selected method validates an exact, closed schema at the storage boundary.
      return workshop[command](input as never);
    default: throw new WorkshopError("INVALID_COMMAND");
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  try {
    const {positionals,values} = parseArgs({allowPositionals:true,options:{
      input:{type:"string"},out:{type:"string"},help:{type:"boolean"},
    }});
    if (values.help) console.log("asset:workshop <"+commands.join("|")+"> --input request.json [--out new-file]");
    else {
      if (!values.input || positionals.length!==1) throw new WorkshopError("INPUT_REQUIRED");
      const payload = JSON.parse(inputFile(values.input,2*1024*1024).toString("utf8"));
      console.log(JSON.stringify(await runWorkshop(positionals[0]!,payload,values.out)));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const code = /^[A-Z][A-Z0-9_]{2,100}$/.test(message) ? message : (error as NodeJS.ErrnoException)?.code ?? "INVALID_REQUEST";
    console.error(JSON.stringify({ok:false,code}));
    process.exitCode = 1;
  }
}
