/** Optional WorkLoom Assets application client. Local work never needs a connection. */
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { WorkshopRemoteRequest, WorkshopRemoteResult } from "./asset-workshop.js";

type Scope = { tenantId: string; workspaceId: string };
type Remote = WorkshopRemoteRequest;
type Context = Pick<Remote, "projectId" | "purpose">;
type Options = Scope & { endpoint: string; token: string; publicKey: string; consumer: string; actor: string };
const variants = new Set(["roleId", "lookId", "setId", "skuId", "variantId", "packId", "spaceId", "stateId", "viewId"]);
const digest = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const hash = (v: unknown) => digest(JSON.stringify(v));
const limit = 25 * 1024 * 1024;
class SupplyError extends Error {
  constructor(code: string) { super("ASSET_SUPPLY_" + code); }
}
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new SupplyError(code);
}
function id(v: unknown): string {
  check(typeof v === "string" && /^[a-zA-Z0-9_-]{1,150}$/.test(v), "ID");
  return v;
}
function value(v: unknown) {
  check(typeof v === "string" && v.trim() && v.length <= 250 && !/[\p{C}]/u.test(v), "VALUE");
  return v;
}
const platformTruth = (truth: NonNullable<Remote["truth"]>) => truth === "factual" ? "verified" : "fiction";

// Search, preview and signed delivery must apply the same source constraints.
// Catalog references are an Edit-local option. Team factual inputs require a photo.
function matchesSource(q: Pick<Remote,"truth">, truth: unknown, origin: unknown) {
  return (!q.truth || truth === platformTruth(q.truth)) && (q.truth !== "factual" || origin === "photo");
}

function target(q: Remote) {
  const fields = Object.entries(q.fields ?? {}).sort(([a],[b]) => a.localeCompare(b));
  for (const [key, v] of fields) check(variants.has(key) && value(v), "UNSUPPORTED_CONSTRAINT");
  check(["product","character","scene"].includes(q.kind) && (!q.truth || ["factual","creative"].includes(q.truth)), "KIND");
  return { key: "edit", kind: q.kind, assetId: id(q.assetId), revisionId: id(q.revisionId),
    ...Object.fromEntries(fields), ...(q.truth ? { truth: platformTruth(q.truth) } : {}),
    media: [{ role: value(q.view), ...(q.truth === "factual" ? { origin: "photo" } : {}) }] };
}
async function bounded(response: Response, max: number) {
  check(response.ok, "HTTP_" + response.status);
  check(response.body && Number(response.headers.get("content-length") ?? 0) <= max, "SIZE");
  const parts: Buffer[] = [];
  let length = 0;
  for await (const bytes of response.body) {
    length += bytes.length;
    check(length <= max, "SIZE");
    parts.push(Buffer.from(bytes));
  }
  check(length > 0, "EMPTY");
  return Buffer.concat(parts);
}
function context({projectId, purpose}: Context) {
  check(purpose==="edit.reference" && typeof projectId==="string" && projectId.trim()===projectId && projectId!=="*", "PURPOSE");
  return { contextRef: value(projectId), purpose: value(purpose), channel: "local-layered", region: "internal", provider: "internal" };
}
export class EditAssetSupply {
  readonly #options: Options;
  constructor(options: Options) {
    check(options.endpoint && options.token && !/\s/.test(options.token) && /^[a-f0-9]{64}$/.test(options.publicKey), "CONFIG");
    const u = new URL(options.endpoint);
    check(!u.username && !u.password && !u.search && !u.hash && u.pathname === "/" &&
      (u.protocol === "https:" || (u.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(u.hostname))), "ENDPOINT");
    this.#options = { ...options, endpoint: u.origin };
  }

  async #call(path: string, body?: object, binary = false, timeoutMs = 12000) {
    const signal = AbortSignal.timeout(timeoutMs);
    const init: RequestInit = {
      method: body ? "POST" : "GET", redirect: "error", signal,
      headers: { authorization: "Bearer " + this.#options.token, "content-type": "application/json",
        // Refresh a short-lived decision without changing the use, action or order.
        "idempotency-key": "edit." + (path.endsWith("/authorize") || path==="resolve" || path==="search" ? randomUUID() : hash([path, body])) },
      body: body ? JSON.stringify(body) : undefined,
    };
    try {
      const response = await fetch(this.#options.endpoint + "/v1/" + path, init);
      return await bounded(response, binary ? limit : 4 * 1024 * 1024);
    } catch (error) {
      // A broken connection, including while reading a body, does not tell us
      // whether an order was accepted. Keep explicit HTTP and validation errors.
      if (error instanceof SupplyError) throw error;
      throw new SupplyError(signal.aborted || (error instanceof Error && error.name === "TimeoutError")
        ? "TIMEOUT" : "UNAVAILABLE");
    }
  }

  async #json(path: string, body?: object, ms?: number) {
    return JSON.parse((await this.#call(path, body, false, ms)).toString("utf8"));
  }

  async #identity() {
    const me = await this.#json("me", undefined, 3000);
    const {tenantId,workspaceId,consumer,actor,publicKey} = this.#options;
    check(me.role === "consumer" && me.tenant === value(tenantId) && me.workspace === value(workspaceId)
      && me.actor === value(actor) && me.consumer === value(consumer) && me.publicKey === publicKey, "AUDIENCE");
  }

  async #resolve(q: Remote) {
    check(this.#options.tenantId === q.tenantId && this.#options.workspaceId === q.workspaceId, "SCOPE");
    const fixed = target(q);
    const resolve = (item:object) => this.#json("resolve", { ...context(q), items: [item], capabilities: {
      kinds: [q.kind], maxInputs: 1, maxBytes: limit, mime: ["image/jpeg","image/png","image/webp"], multiSubject: false,
    } });
    // A top-level variant comparison alone does not establish permission to query its fields.
    // Ask the platform to enforce its fields+roles ACL first. A SKU can be catalog metadata
    // without also being a supported advertising claim. Never infer a claim from that metadata.
    const fields=Object.keys(q.fields??{}).sort();
    if (!fields.length) return resolve(fixed);
    const probe = await resolve({...fixed,fields});
    const scoped = probe.items?.[0];
    check(scoped?.revisionId===q.revisionId && scoped.assetId===q.assetId && Array.isArray(scoped.grantIds)
      && scoped.grantIds.length>0, "HTTP_403");
    const result = await resolve(fixed);
    check(result.items?.[0]?.grantIds?.some((grant:string)=>scoped.grantIds.includes(grant)), "HTTP_403");
    return result;
  }

  async preview(q:Remote) {
    await this.#identity();
    const result = await this.#resolve(q);
    const item=result.items?.[0], media=item?.candidates?.[0];
    check(result.status==="ready" && result.items.length===1 && !item.gaps.length && item.assetId===q.assetId
      && item.revisionId===q.revisionId && item.kind===q.kind && item.candidates.length===1 && media.role===q.view
      && /^[0-9a-f]{64}$/.test(media.sha256) && matchesSource(q,item.truth,media.origin),"UNRESOLVED");
    return {sha256:media.sha256 as string};
  }

  /** A bounded candidate window is never an assertion that no other version exists. */
  async search(q: Omit<Remote,"assetId"|"revisionId"> & {text?:string;assetId?:string;revisionId?:string;name?:string}) {
    await this.#identity();
    check(q.workspaceId === this.#options.workspaceId && q.tenantId === this.#options.tenantId, "SCOPE");
    check(Object.keys(q).every(k=>["assetId","revisionId","name","kind","truth","fields","view","purpose","projectId","tenantId","workspaceId","text"].includes(k)),"SEARCH");
    const result = await this.#json("search", { ...context(q), text: q.text ?? "",
      must: {kind:q.kind,role:value(q.view),...(q.assetId?{assetId:id(q.assetId)}:{})}, limit: 20 }, 3000);
    const seen = new Set<string>();
    const eligible: Array<{assetId:string; revisionId:string; name:string; sha256:string}> = [];
    check(Array.isArray(result.eligible) && result.eligible.length <= 20, "WINDOW");
    for (const row of result.eligible) {
      if (seen.has(row.revisionId) || row.role!==q.view || (q.assetId && q.assetId!==row.assetId)
        || (q.revisionId && q.revisionId!==row.revisionId) || (q.name && q.name!==row.name)) continue;
      // Some platform versions omit SKU/pack metadata from consumer rank inputs.
      // Resolve the exact visible revision before presenting any hit as a match.
      const resolution = await this.#resolve({...q,assetId:row.assetId,revisionId:row.revisionId}).catch(error=>{
        if (error instanceof Error && error.message==="ASSET_SUPPLY_HTTP_403") return null;
        throw error;
      });
      if (!resolution) continue;
      const item = resolution.items?.[0], media = item?.candidates?.[0];
      // Restricted search rows can omit metadata. If present, it must agree with
      // the exact resolved version. Never treat a row alone as factual evidence.
      if (resolution.status === "ready" && resolution.items?.length === 1 && item?.revisionId === row.revisionId
        && item.assetId === row.assetId && item.kind === q.kind && item.gaps?.length === 0
        && item.candidates?.length === 1 && media?.role === q.view && matchesSource(q,item.truth,media.origin)
        && (row.truth === undefined || row.truth === item.truth) && (row.origin === undefined || row.origin === media.origin)
        && row.renditionId === media.renditionId && /^[0-9a-f]{64}$/.test(media.sha256) && row.sha256 === media.sha256) {
        seen.add(row.revisionId);
        eligible.push({assetId:item.assetId,revisionId:item.revisionId,name:item.name,sha256:media.sha256});
      }
    }
    return {eligible, bounded: !!result.bounded || result.eligible.length === 20};
  }

  async fetch(q: Remote, action: string): Promise<WorkshopRemoteResult & {expiresAt:string;useId:string}> {
    await this.#identity();
    const resolution = await this.#resolve(q);
    check(resolution.status === "ready" && resolution.items.length === 1 && !resolution.items[0].gaps.length, "UNRESOLVED");
    const bundle = await this.#json("packages",{resolveId:id(resolution.resolveId)});
    const raw = Buffer.from(bundle.canonical, "base64");
    const {publicKey,actor,consumer} = this.#options;
    const key = createPublicKey({key: Buffer.from("302a300506032b6570032100"+publicKey,"hex"),format:"der",type:"spki"});
    check(bundle.keyId === hash(publicKey) && digest(raw) === bundle.manifestHash &&
      /^[a-f0-9]{128}$/.test(bundle.signature) && verify(null,raw,key,Buffer.from(bundle.signature,"hex")), "SIGNATURE");
    const m = JSON.parse(raw.toString("utf8"));
    const expected = {...context(q),actor,consumer,packageId:id(bundle.packageId)};
    check(m.schema === "asset.package/v1" && isDeepStrictEqual(m,bundle.manifest)
      && isDeepStrictEqual(m.items,resolution.items) && Object.entries(expected).every(([k,v])=>m[k]===v), "MANIFEST");
    const item = m.items[0], media = item.candidates[0];
    check(item.kind===q.kind && item.assetId===q.assetId && item.revisionId===q.revisionId &&
      matchesSource(q,item.truth,media.origin) && item.candidates.length===1 && media.role===q.view && media.ordinal===0, "SUBJECT");
    const actionHash = hash([value(action),expected,target(q),media.sha256]);
    const useId = "edit_" + actionHash;
    const decisionBody = {manifestHash:bundle.manifestHash,actionHash,useId};
    // A new decision may be required after expiry. The same use and action remain pinned.
    const path = "packages/"+expected.packageId+"/authorize";
    const d = await this.#json(path,decisionBody);
    check(d.useId === useId && d.actionHash===actionHash && Date.parse(d.expiresAt)>Date.now()
      && Object.entries(expected).every(([k,v])=>d[k]===v), "DECISION");
    const file = "decisions/"+id(d.decisionId)+"/files/"+id(media.renditionId);
    check(d.files.length===1 && d.files[0].renditionId===media.renditionId && d.files[0].path==="/v1/"+file, "ORDER");
    const data = await this.#call(file,undefined,true);
    check(data.length===media.bytes && digest(data)===media.sha256 && Date.parse(d.expiresAt)>Date.now(), "BYTES");
    return {data,useId,decisionId:d.decisionId,sha256:media.sha256,expiresAt:d.expiresAt};
  }

  async usage(decisionId:string,stage:string,resultHash:string) {
    check(["composited","received","reviewed","adopted"].includes(stage) && /^[a-f0-9]{64}$/.test(resultHash),"RESULT");
    await this.#identity();
    return this.#json("usages",{decisionId:id(decisionId),stage:"edit."+value(stage),resultHash});
  }

  async replies(q: Context & {cursor?:number}) {
    const {cursor=0} = q;
    check(Number.isSafeInteger(cursor) && cursor >= 0,"CURSOR");
    await this.#identity();
    const response = await this.#json("supplements?limit=50&cursor="+cursor);
    const scope = context(q);
    check(Array.isArray(response.items) && response.items.length<=50 && (response.nextCursor===null
      || response.nextCursor===cursor+50),"PAGE");
    return {nextCursor:response.nextCursor,items:response.items.filter((item:Record<string,unknown>) =>
      item.actor===this.#options.actor && item.consumer===this.#options.consumer &&
      Object.entries(scope).every(([key,val])=>item[key]===val))};
  }

  async supplement(q: Context & {assetId:string;role:string;note:string;revisionId?:string}) {
    await this.#identity();
    return this.#json("supplements",{...context(q),assetId:id(q.assetId),role:value(q.role),note:value(q.note),
      ...(q.revisionId ? {revisionId:id(q.revisionId)} : {})});
  }
}
