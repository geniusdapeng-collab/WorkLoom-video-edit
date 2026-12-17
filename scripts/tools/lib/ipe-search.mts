/** Public image discovery only. A provider's license label never grants project rights. */
import { execFile } from "node:child_process";
import {
  SCENE_IMAGE_MAX_BYTES, SceneArchiveError, sceneCheck, sceneDimensions, sceneHash,
} from "../../../packages/video-studio/src/scene-image.js";

const sources = ["commons", "openverse", "nasa"] as const;
export type IpeSource = typeof sources[number];
export interface IpeCandidate {
  id: string; source: IpeSource; title: string; pageUrl: string; imageUrl: string;
  author: string | null; license: string | null; licenseUrl: string | null;
  width: number | null; height: number | null; score: number; rightsStatus: "unverified";
  nonPhotoHint?: boolean;
}
export interface IpeSearchReport {
  source: IpeSource; status: "ok" | "empty" | "failed"; count: number; error?: string;
  filteredOnly?: true;
}
type Network = { timeoutMs?: number; proxy?: string; userAgent?: string; signal?: AbortSignal };
export type IpeSearchOptions = Network & { sources?: readonly IpeSource[]; limit?: number };
type Request = Network & { deadline: number; userAgent: string };
const agent = "WorkLoomEdit-ImageSearch/1.0 (https://github.com/geniusdapeng-collab/WorkLoom-video-edit)";
const api = {
  commons: "https://commons.wikimedia.org/w/api.php",
  zh: "https://zh.wikipedia.org/w/api.php",
  en: "https://en.wikipedia.org/w/api.php",
  openverse: "https://api.openverse.org/v1/images/",
  nasa: "https://images-api.nasa.gov/search",
};

function checkAbort(signal?: AbortSignal) {
  sceneCheck(!signal?.aborted, "IPE_SEARCH_ABORTED");
}
function request({ timeoutMs = 20000, proxy, userAgent = agent, signal }: Network): Request {
  checkAbort(signal);
  sceneCheck(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120000, "IPE_SEARCH_TIMEOUT_INVALID");
  sceneCheck(typeof userAgent === "string" && /^[!-~][ -~]{2,255}$/.test(userAgent), "IPE_SEARCH_AGENT_INVALID");
  if (proxy !== undefined) {
    sceneCheck(typeof proxy === "string" && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(proxy)
      && Number(proxy.split(":")[2]!.replace("/", "")) <= 65535, "IPE_SEARCH_PROXY_INVALID");
  }
  return { proxy, userAgent, signal, deadline: Date.now() + timeoutMs };
}

// No shell, inherited secrets, cookies, curlrc, redirect following or implicit proxy.
// Keep the HTTP status and MIME type separate from the binary body. Never echo curl errors.
function get(url: string, ctx: Request, maxBytes: number): Promise<{ bytes: Buffer; mime: string }> {
  checkAbort(ctx.signal);
  const ms = ctx.deadline - Date.now();
  sceneCheck(ms > 0, "IPE_SEARCH_TIMEOUT");
  const args = ["-q", "--silent", "--globoff", "--proto", "=https",
    "--max-time", (ms / 1000).toFixed(3), "--max-filesize", String(maxBytes),
    "--user-agent", ctx.userAgent, "--write-out", "%{stderr}%{response_code}\n%{content_type}\n%{errormsg}",
    ...(ctx.proxy ? ["--proxy", ctx.proxy] : ["--noproxy", "*"]), "--url", url];
  return new Promise((resolve, reject) => {
    execFile("curl", args, {
      env: { PATH: process.env.PATH }, timeout: ms, signal: ctx.signal, windowsHide: true,
      encoding: "buffer", maxBuffer: Math.max(maxBytes, 1024),
    }, (err, bytes, meta) => {
      const fail = (code: string) => reject(new SceneArchiveError(code));
      if (ctx.signal?.aborted) return fail("IPE_SEARCH_ABORTED");
      const [status, mime, reason] = meta.toString("ascii").split("\n");
      // Some macOS curl builds wrap size-limit failures in a generic receive error.
      const overLimit = err?.code === 56 && /^(Maximum file size exceeded|Exceeded the maximum allowed file size)/i.test(reason ?? "");
      if (overLimit || err?.code === 63 || err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || bytes.length > maxBytes)
        return fail("IPE_SEARCH_TOO_LARGE");
      if (err?.killed || err?.code === 28) return fail("IPE_SEARCH_TIMEOUT");
      if (err) return fail(err.code === "ENOENT" ? "IPE_CURL_UNAVAILABLE" : "IPE_SEARCH_NETWORK");
      if (!status || !/^[1-5]\d\d$/.test(status)) return fail("IPE_SEARCH_BAD_RESPONSE");
      if (status !== "200") return fail("IPE_SEARCH_HTTP_" + status);
      resolve({ bytes, mime: (mime ?? "").split(";")[0]!.trim().toLowerCase() });
    });
  });
}

type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(object) : [];
}
function text(value: unknown) {
  if (typeof value !== "string") return null;
  return value.slice(0, 4096).replace(/<[^>]*>/g, " ").replace(/&amp;/gi, "&")
    .replace(/&(?:nbsp|#160);/gi, " ").replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/[\p{C}<>]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 300) || null;
}
function number(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}
async function json(provider: keyof typeof api, params: Record<string, string>, ctx: Request) {
  const url = api[provider] + "?" + new URLSearchParams(params);
  const { bytes } = await get(url, ctx, 2 * 1024 * 1024);
  let result: Row;
  try { result = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { throw new SceneArchiveError("IPE_SEARCH_BAD_RESPONSE"); }
  sceneCheck(!result.error && !result.errors, "IPE_SEARCH_API_ERROR");
  return result;
}

const upload = "upload.wikimedia.org";
const flickr = "live.staticflickr.com";
const nasa = "images-assets.nasa.gov";
function safeUrl(value: unknown, domains: readonly string[]): URL | null {
  if (typeof value !== "string" || value.length > 2048 || /[\\\p{C}]/u.test(value)) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash
    || !domains.includes(url.hostname) || [...url.searchParams.keys()].some(key => !/^utm_[a-z]+$/.test(key))) return null;
  url.search = "";
  return url;
}
function imageUrl(source: IpeSource, raw: unknown) {
  const url = safeUrl(raw, source === "commons" ? [upload] : source === "nasa" ? [nasa] : [flickr, upload, nasa]);
  if (!url || !/\.(jpe?g|png)$/i.test(url.pathname)) return null;
  if (url.hostname === upload && !url.pathname.startsWith("/wikipedia/commons/")) return null;
  if (url.hostname === nasa && !url.pathname.startsWith("/image/")) return null;
  return url.href;
}
const nonPhoto = [
  /(?:草|示意|地|[复復]原|效果|[设設][计計]|平面)[图圖]|[图圖][纸紙]|手[书書稿]|[书書]法|[对對][联聯]|[标標][志誌识識]|[线線]稿|徽[章标標]/,
  /[画畫]作|(?:[绘繪插油版壁国國漫]|水[墨彩])[画畫]/,
  /\b(?:PD-Art|sketch(?:es)?|maps?|drawings?|diagrams?|logos?|illustrations?|paintings?|artwork|manuscripts?|couplets?|calligraphy)\b/i,
  /\b(?:coats? of arms|flags?|emblems?|posters?|ink on (?:silk|paper)|rendering|artist.s (?:concept|impression)|ai.generated)\b/i,
];
/** Negative metadata signal only. Absence of a hint says nothing about authenticity. */
export function isLikelyNonPhoto(item: Pick<IpeCandidate, "title" | "nonPhotoHint">) {
  return !!item.nonPhotoHint || nonPhoto.some(pattern => pattern.test(item.title.replaceAll("_", " ")));
}
type Fields = { title: unknown; url: unknown; page: unknown; author?: unknown; description?: unknown; category?: unknown;
  license?: unknown; licenseUrl?: unknown; size?: unknown; width?: unknown; height?: unknown };
function candidate(source: IpeSource, f: Fields): IpeCandidate[] {
  const image = imageUrl(source, f.url), title = text(f.title);
  const page = safeUrl(f.page, ["commons.wikimedia.org", "www.flickr.com", "flickr.com", "images.nasa.gov"]);
  const width = number(f.width), height = number(f.height);
  if (!image || !title || !page || (number(f.size) ?? 0) > SCENE_IMAGE_MAX_BYTES
    || (width && (width > 16000 || width < 240)) || (height && (height > 16000 || height < 240))
    || (width && height && width * height > 40_000_000)) return [];
  const license = safeUrl(f.licenseUrl, ["creativecommons.org", "www.gnu.org", "www.nasa.gov"]);
  const nonPhotoHint = [title, text(f.description), text(f.category)].some(v => v && isLikelyNonPhoto({title:v}));
  return [{ source, id: sceneHash(image), title, imageUrl: image, pageUrl: page.href,
    width, height, author: text(f.author), license: text(f.license), licenseUrl: license?.href ?? null,
    rightsStatus: "unverified", score: 0, ...(nonPhotoHint && { nonPhotoHint }) }];
}

const wikiBase = { action: "query", format: "json", formatversion: "2" };
type Article = { alias?: string; files: string[] };
function validQuery(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && /[\p{L}\p{N}]/u.test(value)
    && !/[\p{C}|@]|(?:https?|file|data):|(?:sk-|gh[pousr]_|github_pat_|bearer\s)|(?:\d[ -]?){11}/iu.test(value);
}
function rasterNames(value: unknown) {
  return rows(value).map(row => row.title).filter((title): title is string =>
    typeof title === "string" && /^File:[^|]{1,240}\.(jpe?g|png)$/i.test(title));
}
async function article(query: string, ctx: Request): Promise<Article> {
  const zh = /\p{Script=Han}/u.test(query);
  const data = await json(zh ? "zh" : "en", { ...wikiBase, titles: query, prop: "langlinks|images",
    lllang: "en", redirects: "1", converttitles: "1", imlimit: "50" }, ctx);
  const page = rows(object(data.query).pages)[0];
  if (!page || page.missing || page.invalid || page.ns !== 0) return { files: [] };
  const alias = text(rows(page.langlinks)[0]?.title);
  return { alias: validQuery(alias) ? alias : undefined, files: rasterNames(page.images) };
}
function batch(hits: IpeCandidate[], hadImages: boolean) {
  return { hits, filteredOnly: !hits.length && hadImages };
}
async function commons(params: Record<string, string>, ctx: Request) {
  const data = await json("commons", { ...wikiBase, ...params, prop: "imageinfo",
    iiprop: "url|size|mime|extmetadata",
    iiextmetadatafilter: "Artist|LicenseShortName|LicenseUrl|ImageDescription|Categories" }, ctx);
  const pages = object(data.query).pages;
  if (data.batchcomplete && !data.query) return batch([], false);
  sceneCheck(Array.isArray(pages), "IPE_SEARCH_BAD_RESPONSE");
  let hadImages = false;
  const hits = rows(pages).sort((a,b) => (number(a.index) ?? 0) - (number(b.index) ?? 0)).flatMap(page => {
    const info = rows(page.imageinfo)[0];
    if (!page.missing && typeof info?.mime === "string" && info.mime.startsWith("image/")) hadImages = true;
    if (!info || (info.mime !== "image/jpeg" && info.mime !== "image/png")) return [];
    const meta = object(info.extmetadata);
    return candidate("commons", { ...info, url: info.url, title: text(page.title)?.replace(/^File:/, ""),
      page: info.descriptionurl, author: object(meta.Artist).value,
      description: object(meta.ImageDescription).value, category: object(meta.Categories).value,
      license: object(meta.LicenseShortName).value, licenseUrl: object(meta.LicenseUrl).value });
  });
  return batch(hits, hadImages);
}
async function fromCommons(query: string, page: Article, limit: number, ctx: Request) {
  // File descriptions on Commons remain useful when its full-text index is busy.
  const priority = (title: string) => title.toLowerCase().includes(query.toLowerCase()) ? 2
    : page.alias && title.toLowerCase().includes(page.alias.toLowerCase()) ? 1 : 0;
  const names = new Set(page.files);
  if (page.alias && page.files.filter(priority).length < limit) {
    // Get names only, then request costly license metadata for a short list.
    try {
      const data = await json("commons", { ...wikiBase, list: "categorymembers",
        cmtitle: "Category:" + page.alias, cmtype: "file", cmlimit: "50" }, firstThird(ctx));
      for (const title of rasterNames(object(data.query).categorymembers)) {
        if (priority(title)) names.add(title);
      }
    } catch (err) {
      checkAbort(ctx.signal);
      if (!(err instanceof SceneArchiveError) || err.code === "IPE_SEARCH_HTTP_429") throw err;
      // Optional name expansion failed. Keep the original article and primary search.
    }
  }
  const files = [...names].sort((a,b) => priority(b) - priority(a)).slice(0, Math.min(10, limit + 3));
  // The article can contain unrelated illustrations. Always query the file index as well.
  const results = new Map<string, IpeCandidate>();
  let failure: SceneArchiveError | undefined;
  let filteredOnly = false;
  if (files.length) {
    try {
      const linked = await commons({ titles: files.join("|") }, firstThird(ctx));
      filteredOnly = linked.filteredOnly;
      for (const hit of linked.hits.sort((a,b) => priority(b.title) - priority(a.title))) results.set(hit.id, hit);
    } catch (err) {
      checkAbort(ctx.signal);
      if (!(err instanceof SceneArchiveError) || err.code === "IPE_SEARCH_HTTP_429") throw err;
      failure = err;
    }
  }
  try {
    const more = await commons({ generator: "search", gsrnamespace: "6", gsrsearch: query,
      gsrlimit: String(Math.min(10, limit + 3)) }, ctx);
    filteredOnly ||= more.filteredOnly;
    for (const hit of more.hits) results.set(hit.id,hit);
  } catch (err) {
    checkAbort(ctx.signal);
    if (!(err instanceof SceneArchiveError)) throw err;
    failure = err;
  }
  if (!results.size && failure) throw failure;
  return batch([...results.values()], filteredOnly);
}
async function openverse(query: string, limit: number, ctx: Request) {
  const data = await json("openverse", { q: query, page_size: String(Math.min(20, limit + 5)),
    license: "by,by-sa,cc0,pdm", mature: "false" }, ctx);
  sceneCheck(Array.isArray(data.results), "IPE_SEARCH_BAD_RESPONSE");
  const hits = rows(data.results).flatMap(row => {
    if (row.mature || rows(row.unstable__sensitivity).length ||
      !["by", "by-sa", "cc0", "pdm"].includes(String(row.license))) return [];
    const license = [text(row.license), text(row.license_version)].filter(Boolean).join(" ");
    return candidate("openverse", { ...row, title: row.title, url: row.url, page: row.foreign_landing_url,
      size: row.filesize, author: row.creator, license, licenseUrl: row.license_url });
  });
  return batch(hits, data.results.length > 0);
}
async function fromNasa(query: string, limit: number, ctx: Request) {
  const data = await json("nasa", { q: query, media_type: "image", page_size: String(limit + 5) }, ctx);
  const items = object(data.collection).items;
  sceneCheck(Array.isArray(items), "IPE_SEARCH_BAD_RESPONSE");
  const hits = rows(items).flatMap(row => {
    const item = rows(row.data)[0];
    if (!item || item.media_type !== "image" || typeof item.nasa_id !== "string" || !/^[\w.-]+$/.test(item.nasa_id)) return [];
    const options = rows(row.links).filter(link => link.render === "image").flatMap(link =>
      candidate("nasa", { ...link, url: link.href, title: item.title,
        author: item.photographer ?? item.secondary_creator, description: item.description,
        page: "https://images.nasa.gov/details/" + item.nasa_id }));
    return options.sort((a,b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0)).slice(0,1);
  });
  return batch(hits, items.length > 0);
}

function score(item: IpeCandidate, queries: string[], rank: number) {
  const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const title = normalize(item.title);
  const relevance = Math.max(...queries.map(q => {
    const phrase = normalize(q);
    if (title.includes(phrase)) return 60;
    const words = phrase.split(" ");
    return 42 * words.filter(word => title.includes(word)).length / words.length;
  }));
  const size = Math.min(1, Math.min(item.width ?? 0, item.height ?? 0) / 1080);
  const penalty = isLikelyNonPhoto(item) && !queries.some(title => isLikelyNonPhoto({title})) ? 85 : 0;
  return Math.max(0, Math.round(relevance + 18 * size + 14 / (1 + rank / 4) + (item.license ? 8 : 0) - penalty));
}

function firstThird(ctx: Request) {
  const now = Date.now();
  return { ...ctx, deadline: now + Math.ceil((ctx.deadline - now) / 3) };
}
export async function searchImages(input: string, options: IpeSearchOptions = {}) {
  const ctx = request(options), limit = options.limit ?? 8;
  sceneCheck(validQuery(input), "IPE_SEARCH_QUERY_INVALID");
  const query = input.trim().replace(/\s+/g, " ");
  sceneCheck(Number.isInteger(limit) && limit >= 1 && limit <= 20, "IPE_SEARCH_LIMIT_INVALID");
  const selected = options.sources ?? sources;
  sceneCheck(Array.isArray(selected) && selected.length && selected.every(s => sources.includes(s)), "IPE_SEARCH_SOURCE_INVALID");
  const active = [...new Set<IpeSource>(selected)];
  let page: Article = { files: [] };
  if (active.includes("commons")) {
    try { page = await article(query, firstThird(ctx)); }
    catch (err) {
      checkAbort(ctx.signal);
      if (!(err instanceof SceneArchiveError)) throw err;
      // A missing translation or article service outage must not block primary search.
    }
  }
  const term = page.alias ?? query;
  const results = await Promise.all(active.map(async source => {
    try {
      const { hits, filteredOnly } = source === "commons" ? await fromCommons(query, page, limit, ctx)
        : source === "openverse" ? await openverse(term, limit, ctx) : await fromNasa(term, limit, ctx);
      hits.forEach((hit, i) => { hit.score = score(hit, [query, term], i); });
      const report: IpeSearchReport = { source, count: hits.length, status: hits.length ? "ok" : "empty" };
      if (filteredOnly) report.filteredOnly = true;
      return { hits, report };
    } catch (err) {
      checkAbort(ctx.signal);
      if (!(err instanceof SceneArchiveError)) throw err;
      const report: IpeSearchReport = { source, count: 0, status: "failed", error: err.code };
      return { hits: [], report };
    }
  }));
  checkAbort(ctx.signal);
  const unique = new Map<string, IpeCandidate>();
  for (const item of results.flatMap(result => result.hits).sort((a,b) => b.score - a.score)) {
    const existing = unique.get(item.id);
    if (!existing) unique.set(item.id, item);
    else if (isLikelyNonPhoto(item)) existing.nonPhotoHint = true;
  }
  return { query, candidates: [...unique.values()].slice(0,limit), reports: results.map(result => result.report) };
}

export async function downloadCandidate(item: IpeCandidate, opts: Network & { maxBytes?: number } = {}): Promise<Buffer> {
  const ctx = request(opts), max = opts.maxBytes ?? SCENE_IMAGE_MAX_BYTES;
  sceneCheck(Number.isInteger(max) && max > 0 && max <= SCENE_IMAGE_MAX_BYTES, "IPE_SEARCH_SIZE_INVALID");
  sceneCheck(item && sources.includes(item.source) && item.rightsStatus === "unverified", "IPE_SEARCH_CANDIDATE_INVALID");
  const url = imageUrl(item.source, item.imageUrl);
  sceneCheck(url && url === item.imageUrl && item.id === sceneHash(url), "IPE_SEARCH_URL_INVALID");
  const { bytes, mime } = await get(url, ctx, max);
  sceneCheck(mime === "image/jpeg" || mime === "image/png", "IPE_SEARCH_MIME_INVALID");
  const { codec } = sceneDimensions(bytes);
  sceneCheck((codec === "png") === (mime === "image/png"), "IPE_SEARCH_MIME_INVALID");
  return bytes;
}
