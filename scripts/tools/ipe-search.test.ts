import { beforeEach, describe, expect, it, vi } from "vitest";
import { sceneHash } from "../../packages/video-studio/src/scene-image.js";
import { downloadCandidate, isLikelyNonPhoto, searchImages, type IpeCandidate } from "./lib/ipe-search.mjs";

const transport = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: transport, spawnSync: vi.fn() }));
beforeEach(() => { transport.mockReset(); });
type Done = (err: {code: number | string; message: string} | null, body: Buffer, meta: Buffer) => void;
type Response = { data?: unknown; status?: number; mime?: string; code?: number | string; reason?: string };
function respond(handler: (url: URL) => Response) {
  transport.mockImplementation((bin, args, opts, done: Done) => {
    expect(bin).toBe("curl");
    expect(args[0]).toBe("-q");
    expect(args).toContain("=https");
    expect(args).toContain("--globoff");
    expect(args).not.toContain("--location");
    expect(args).not.toContain("-L");
    expect(opts.env).toEqual({ PATH: process.env.PATH });
    expect(opts.shell).toBeFalsy();
    const { code, data = {}, status = 200, mime = "application/json", reason = "" } = handler(new URL(args.at(-1)));
    done(code ? {code, message:"private diagnostic"} : null,
      Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data)), Buffer.from(status + "\n" + mime + "\n" + reason));
  });
}
const proxy = "http://127.0.0.1:7890";
const commonsUrl = "https://upload.wikimedia.org/wikipedia/commons/a/aa/test.jpg";
const commonsPage = "https://commons.wikimedia.org/wiki/File:test.jpg";
const licenseUrl = "https://creativecommons.org/licenses/by/4.0/";
const common = {title:"File:滕王阁 2024.jpg", imageinfo:[{mime:"image/jpeg", url:commonsUrl+"?utm_campaign=info",
  descriptionurl:commonsPage, width:2560, height:1707, extmetadata:{ Artist:{value:'<bdi><a href="example">A &amp; B</a></bdi>'},
    LicenseShortName:{value:"CC BY 4.0"}, LicenseUrl:{value:licenseUrl} }}]};
const flickr = {title:"Lake", url:"https://live.staticflickr.com/100/567_ab_b.jpg", width:800, height:620,
  foreign_landing_url:"https://www.flickr.com/photos/name/567", license:"by", license_version:"4.0", license_url:licenseUrl};
const nasaItem = {data:[{title:"Earth", nasa_id:"123", media_type:"image", secondary_creator:"JPL"}],
  links:[{render:"image",href:"https://images-assets.nasa.gov/image/123/123~small.jpg",width:600,height:600},
    {render:"image",href:"https://images-assets.nasa.gov/image/123/123~orig.jpg",width:1600,height:1600},
    {render:"image",href:"https://images-assets.nasa.gov/image/123/123~oversize.jpg",width:10000,height:10000}]};
const candidate: IpeCandidate = {id:sceneHash(commonsUrl),source:"commons",imageUrl:commonsUrl,pageUrl:commonsPage,
  rightsStatus:"unverified",author:null,license:null,licenseUrl:null,title:"Tower",width:null,height:null,score:12};
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

describe("IPE 公网图片搜索", () => {
  it("优先中文地名，补充英文分类，跨源去重并保留作者与许可线索", async () => {
    respond(url => {
      if (url.hostname === "zh.wikipedia.org") {
        expect(url.searchParams.get("titles")).toBe("滕王阁");
        return {data:{query:{pages:[{ns:0,langlinks:[{title:"Pavilion of Prince Teng"}],
          images:[{title:common.title},{title:"File:Map.svg"}]}]}}};
      }
      if (url.hostname === "commons.wikimedia.org") {
        if (url.searchParams.has("gsrsearch")) return {data:{error:{code:"busy"}}};
        if (url.searchParams.has("list")) {
          expect(url.searchParams.get("cmtitle")).toBe("Category:Pavilion of Prince Teng");
          return {data:{query:{categorymembers:[{title:"File:Pavilion of Prince Teng night.jpg"}]}}};
        }
        expect(url.searchParams.get("titles")).toBe(common.title + "|File:Pavilion of Prince Teng night.jpg");
        return {data:{query:{pages:[common]}}};
      }
      expect(url.searchParams.get("q")).toBe("Pavilion of Prince Teng");
      if (url.hostname === "api.openverse.org") return {data:{results:[flickr,
        {...flickr,url:commonsUrl,foreign_landing_url:commonsPage}]}};
      return {data:{collection:{items:[]}}};
    });
    const result = await searchImages(" 滕王阁 ", {proxy});
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates[0]).toMatchObject({source:"commons",title:"滕王阁 2024.jpg",author:"A & B",
      license:"CC BY 4.0",licenseUrl,imageUrl:commonsUrl,pageUrl:commonsPage,rightsStatus:"unverified"});
    expect(result.candidates[1]?.rightsStatus).toBe("unverified");
    expect(result.reports.map(r=>r.status)).toEqual(["ok","ok","empty"]);
    expect(transport.mock.calls.every(([,args])=>args.includes(proxy))).toBe(true);
  });
  it("条目插图与图库全文同时命中时，保留照片，按标题与来源元数据标出非照片", async()=>{
    respond(url=>{
      if (url.hostname === "zh.wikipedia.org") return {data:{query:{pages:[{ns:0,images:[{title:common.title}]}]}}};
      if (url.searchParams.has("titles")) return {data:{query:{pages:[{...common,title:"File:Yong Xia Tengwangge.jpg",
        imageinfo:[{...common.imageinfo[0],extmetadata:{Categories:{value:"Xia Yong|PD-Art (PD-old-70)"}}}]}]}}};
      expect(url.searchParams.get("gsrsearch")).toBe("滕王阁");
      return {data:{query:{pages:[{...common,imageinfo:[{...common.imageinfo[0],url:commonsUrl.replace("test","real")}]}]}}};
    });
    const result=await searchImages("滕王阁",{sources:["commons"]});
    expect(result.candidates.map(c=>c.title)).toEqual(["滕王阁 2024.jpg","Yong Xia Tengwangge.jpg"]);
    expect(result.candidates.map(isLikelyNonPhoto)).toEqual([false,true]);
    for(const title of ["重建草图","手书对联","手稿","地图","标志","示意图","绘画","墨水插画",
      "location_map.jpg","ink on silk","Calligraphy","Artist’s impression","AI-generated","logo","Paintings of pavilions"]){
      expect(isLikelyNonPhoto({title}),title).toBe(true);
    }
    expect(isLikelyNonPhoto({title:"Maple tree at Flagstaff"})).toBe(false);
  });
  it("文件说明服务异常，图库全文有命中则保留，否则返回失败",async()=>{
    for(const matches of [[common],[]]){
      respond(url=>{
        if(url.hostname==="zh.wikipedia.org") return {data:{query:{pages:[{ns:0,images:[{title:common.title}]}]}}};
        if(url.searchParams.has("titles")) return {status:503};
        return {data:{query:{pages:matches}}};
      });
      const result=await searchImages("滕王阁",{sources:["commons"]});
      expect(result.reports[0]?.status).toBe(matches.length ? "ok" : "failed");
      expect(result.candidates).toHaveLength(matches.length);
    }
  });
  it("词条查询失败仍用原词检索，手稿和设计图排在同名照片之后", async () => {
    const query="南昌滕王阁";
    respond(url => {
      if (url.hostname === "zh.wikipedia.org") return {code:28};
      expect(url.searchParams.get("gsrsearch")).toBe(query);
      expect(url.searchParams.get("gsrnamespace")).toBe("6");
      return {data:{query:{pages:[{...common,title:"File:重建南昌滕王阁计划草图.jpg"},
        {...common,title:"File:南昌滕王阁.jpg",imageinfo:[{...common.imageinfo[0],url:commonsUrl.replace("test","real")}]}]}}};
    });
    const result=await searchImages(query,{sources:["commons","commons"],limit:1});
    expect(result.candidates.map(c=>c.title)).toEqual(["南昌滕王阁.jpg"]);
    expect(result.reports).toEqual([{source:"commons",status:"ok",count:2}]);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("同一 NASA 结果只取像素限制内最大版本，缺许可时保留空值",async()=>{
    respond(url=>{
      expect(url.hostname).toBe("images-api.nasa.gov");
      expect(url.searchParams.get("q")).toBe("earth & moon + #1");
      return {data:{collection:{items:[nasaItem]}}};
    });
    const result=await searchImages("earth & moon + #1",{sources:["nasa"],limit:20});
    expect(result.candidates).toMatchObject([{source:"nasa",author:"JPL",license:null,licenseUrl:null,
      rightsStatus:"unverified",width:1600,height:1600,imageUrl:nasaItem.links[1]!.href}]);
    expect(transport.mock.calls[0]![1]).toContain("--noproxy");
  });
  it("过滤 Openverse 限制素材、敏感结果、非法链接、签名链接和过小或超限图",async()=>{
    respond(()=>({data:{results:[flickr,{...flickr,license:"by-nc"},{...flickr,mature:true},
      {...flickr,unstable__sensitivity:["sensitive"]},{...flickr,url:"https://localhost/private.jpg"},
      {...flickr,url:flickr.url+"?signature=x"},{...flickr,width:200},{...flickr,filesize:30_000_000},
      {...flickr,foreign_landing_url:"javascript:alert(1)"}]}}));
    const result=await searchImages("Lake",{sources:["openverse"]});
    expect(result.reports[0]?.count).toBe(1);
    expect(result.candidates[0]).toMatchObject({imageUrl:flickr.url,license:"by 4.0",rightsStatus:"unverified"});
  });
  it("来源独立返回失败、空结果和命中，错误不泄漏响应原文",async()=>{
    respond(url=>{
      if (url.hostname === "en.wikipedia.org") return {data:{query:{pages:[{missing:true}]}}};
      if (url.hostname === "commons.wikimedia.org") return {data:{error:{code:"busy",info:"private"}}};
      if (url.hostname === "api.openverse.org") return {data:{results:[]}};
      return {data:{collection:{items:[nasaItem]}}};
    });
    const result=await searchImages("earth");
    expect(result.reports).toEqual([{source:"commons",status:"failed",count:0,error:"IPE_SEARCH_API_ERROR"},
      {source:"openverse",status:"empty",count:0},{source:"nasa",status:"ok",count:1}]);
    expect(result.candidates).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  it("三路都有图但原件均不可用，和确实没有记录分开", async()=>{
    for (const hasImages of [true,false]) {
      respond(url=>{
        if (url.hostname==="zh.wikipedia.org") return {data:{query:{pages:[{missing:true}]}}};
        if (url.hostname==="commons.wikimedia.org") return {data:{query:{pages:hasImages
          ? [{imageinfo:[{mime:"image/svg+xml"}]}] : [{missing:true}]}}};
        if (url.hostname==="api.openverse.org") return {data:{results:hasImages ? [{...flickr,mature:true}] : []}};
        return {data:{collection:{items:hasImages ? [{...nasaItem,links:[]}] : []}}};
      });
      const result=await searchImages("江");
      expect(result.candidates).toEqual([]);
      expect(result.reports.map(r=>r.status)).toEqual(["empty","empty","empty"]);
      for(const report of result.reports) expect(report.filteredOnly).toBe(hasImages ? true : undefined);
    }
  });
  it("辅助词条只含无关图标时不计入图库原图命中",async()=>{
    respond(url=>url.hostname==="zh.wikipedia.org"
      ? {data:{query:{pages:[{ns:0,images:[{title:"File:Commons-logo.svg"}]}]}}}
      : {data:{batchcomplete:true}});
    const result=await searchImages("西湖",{sources:["commons"]});
    expect(result.reports).toEqual([{source:"commons",status:"empty",count:0}]);
  });
  it.each([
    [{status:429},"IPE_SEARCH_HTTP_429"],[{data:Buffer.from("bad")},"IPE_SEARCH_BAD_RESPONSE"],
    [{data:{}},"IPE_SEARCH_BAD_RESPONSE"],[{code:28},"IPE_SEARCH_TIMEOUT"],
    [{code:"ENOENT"},"IPE_CURL_UNAVAILABLE"],[{code:35},"IPE_SEARCH_NETWORK"],
    [{code:63},"IPE_SEARCH_TOO_LARGE"],
    [{code:56,reason:"Maximum file size exceeded"},"IPE_SEARCH_TOO_LARGE"],
    [{code:56,reason:"Connection reset by peer"},"IPE_SEARCH_NETWORK"],
  ] as const)("搜索错误 %j 不伪装成正常无命中",async(response,code)=>{
    respond(()=>response);
    const result=await searchImages("lake",{sources:["openverse"]});
    expect(result.reports).toEqual([{source:"openverse",count:0,status:"failed",error:code}]);
  });
  it("空白、超长、控制符、凭证、错误来源和高风险代理拒绝出网",async()=>{
    for(const q of ["","  ","a".repeat(201),"lake\nhome","lake|extra","https://host","a@b.c","12345678901"]){
      await expect(searchImages(q)).rejects.toThrow("IPE_SEARCH_QUERY_INVALID");
    }
    for(const options of [{limit:0},{limit:21},{limit:1.5},{sources:[]},{timeoutMs:0},{timeoutMs:Infinity},
      {userAgent:"foo\r\nInjected: yes"},{proxy:"http://remote:8080"},{proxy:"http://127.0.0.1:65536"},
      {proxy:"http://user@127.0.0.1:7890"},{proxy:"http://127.0.0.1:7890/path"}]){
      await expect(searchImages("lake",options)).rejects.toThrow("IPE_SEARCH_");
    }
    await expect(searchImages("lake",{sources:["fake" as "nasa"]})).rejects.toThrow("IPE_SEARCH_SOURCE_INVALID");
    await expect(searchImages("lake",{signal:AbortSignal.abort()})).rejects.toThrow("IPE_SEARCH_ABORTED");
    expect(transport).not.toHaveBeenCalled();
  });
  it("请求中途取消直接中断，不返回空数组引发生图", async()=>{
    const controller = new AbortController();
    respond(()=>{controller.abort(); return {code:"ABORT_ERR"};});
    await expect(searchImages("earth",{sources:["nasa"],signal:controller.signal})).rejects.toThrow("IPE_SEARCH_ABORTED");
  });
});

describe("IPE 候选下载",()=>{
  it("按摘要和可信主机下载原始 PNG 字节", async()=>{
    const imageUrl=commonsUrl.replace(".jpg",".png");
    respond(()=>({data:png,mime:"image/png; charset=binary"}));
    const data=await downloadCandidate({...candidate,imageUrl,id:sceneHash(imageUrl)},{proxy,maxBytes:png.length});
    expect(data).toEqual(png);
    expect(transport.mock.calls[0]![1]).toContain(String(png.length));
  });
  it("禁用域名冒充、跨来源、地址替换、路径穿越、非标准端口和凭据",async()=>{
    for(const imageUrl of ["http://upload.wikimedia.org/wikipedia/commons/a.jpg","https://127.0.0.1/x.jpg",
      "https://upload.wikimedia.org.evil.invalid/wikipedia/commons/a.jpg","https://upload.wikimedia.org/wikipedia/commons/../a.jpg",
      "https://user:pass@upload.wikimedia.org/wikipedia/commons/a.jpg","https://upload.wikimedia.org:8080/wikipedia/commons/a.jpg",
      flickr.url,commonsUrl+"?credential=a",commonsUrl+"#fragment","file:///tmp/test.png"]){
      await expect(downloadCandidate({...candidate,imageUrl,id:sceneHash(imageUrl)})).rejects.toThrow("IPE_SEARCH_URL_INVALID");
    }
    await expect(downloadCandidate({...candidate,id:"changed"})).rejects.toThrow("IPE_SEARCH_URL_INVALID");
    await expect(downloadCandidate(candidate,{maxBytes:0})).rejects.toThrow("IPE_SEARCH_SIZE_INVALID");
    await expect(downloadCandidate(candidate,{signal:AbortSignal.abort()})).rejects.toThrow("IPE_SEARCH_ABORTED");
    expect(transport).not.toHaveBeenCalled();
  });
  it("拒绝跳转、超大、伪造媒体类型与无效文件",async()=>{
    for(const [response,code] of [[{status:302},"IPE_SEARCH_HTTP_302"],[{data:png,mime:"image/jpeg"},"IPE_SEARCH_MIME_INVALID"],
      [{data:png,mime:"text/html"},"IPE_SEARCH_MIME_INVALID"],[{data:Buffer.from("html"),mime:"image/jpeg"},"SCENE_IMAGE_INVALID"],
      [{code:"ERR_CHILD_PROCESS_STDIO_MAXBUFFER"},"IPE_SEARCH_TOO_LARGE"],[{data:Buffer.alloc(99)},"IPE_SEARCH_TOO_LARGE"]] as const){
      respond(()=>response);
      await expect(downloadCandidate(candidate,{maxBytes:98})).rejects.toThrow(code);
    }
    expect(transport).toHaveBeenCalledTimes(6);
  });
});
