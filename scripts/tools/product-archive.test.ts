import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ProductArchive } from "../../packages/video-studio/src/product-archive.js";

const script = fileURLToPath(new URL("./product-archive.mts", import.meta.url));
const ffmpeg = process.env.WL_FFMPEG ?? "ffmpeg";
const id = "archive-demo";
const angles = ["front", "side", "detail", "action"] as const;
const scenes = ["接待区", "操作台", "验收现场"];
const queries = ["接待区实拍", "操作流程", "交付记录"];
const sandbox = mkdtempSync(join(tmpdir(), "wl-product-archive-"));
const files = Array.from({ length: 11 }, (_, i) => join(sandbox, "原件 " + i + ".png"));
const similar = join(sandbox, "相似照片.png");
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const readArchive = (file: string): ProductArchive => JSON.parse(readFileSync(file, "utf8"));
let root: string;

// 仅供解码测试。9×8 个灰度块按行变换明暗方向，任意两张常规图至少相差 8 位。
// 相似图只交换首行相邻的两个块，文件哈希不同，dHash 恰好差一位。
function makePng(file: string, index: number, swap = false): void {
  const pixels = Buffer.alloc(648 * 384);
  for (let y = 0; y < 384; y++) {
    const reverse = (index >> Math.floor(y / 48)) & 1;
    for (let x = 0; x < 9; x++) {
      const column = swap && y < 48 && x < 2 ? 1 - x : x;
      pixels.fill(24 + 24 * (reverse ? 8 - column : column), y * 648 + x * 72, y * 648 + (x + 1) * 72);
    }
  }
  execFileSync(ffmpeg, [
    "-v", "error", "-nostdin", "-n", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "648x384", "-i", "pipe:0",
    "-frames:v", "1", "-c:v", "png", "-compression_level", "0", "-threads", "1", "-update", "1", file,
  ], { input: pixels, timeout: 15_000, env: { PATH: process.env.PATH } });
}

beforeAll(() => {
  files.forEach((file, i) => makePng(file, i));
  makePng(similar, 0, true);
  expect(sha(similar)).not.toBe(sha(files[0]!));
}, 60_000);
beforeEach(() => { root = mkdtempSync(join(sandbox, "档案库 ")); });
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

// 两个搜索引擎、图集和原图均在子进程内响应。未知地址禁止回退到真实网络。
const offline = `
  import { readFileSync } from "node:fs";
  const paths = JSON.parse(process.env.FIXTURE_PHOTOS);
  globalThis.fetch = async input => {
    const url = new URL(input);
    if (url.hostname === "www.baidu.com") return new Response("");
    if (url.hostname === "search.example") {
      const names = ["first", "second", "third"];
      const hits = names.map(name => '<li class="b_algo"><h2><a href="https://' + name +
        '.example/album">archive-demo</a></h2></li>');
      return new Response(hits.join(""));
    }
    if (url.pathname === "/album") {
      const start = ["first.example", "second.example", "third.example"].indexOf(url.hostname) * 4;
      const images = paths.slice(start, start + 4).map((_, i) => '<img src="/' + (start + i) + '.png">');
      return new Response("<p>archive-demo</p>" + images.join(""));
    }
    if (url.pathname.endsWith(".png")) {
      const i = Number(url.pathname.slice(1, -4));
      return new Response(readFileSync(paths[i]), { headers: { "content-type": "image/png" } });
    }
    throw new Error("unexpected test URL " + url);
  };
`;

function cli(expected: number, ...args: string[]): string {
  const run = spawnSync(process.execPath, [
    "--import", "tsx", "--import", "data:text/javascript," + encodeURIComponent(offline), script, ...args, "--root", root,
  ], {
    encoding: "utf8", timeout: 45_000,
    env: { PATH: process.env.PATH, WL_FFMPEG: ffmpeg, PRODUCT_SEARCH_ENDPOINT: "https://search.example",
      FIXTURE_PHOTOS: JSON.stringify(files) },
  });
  expect(run.error).toBeUndefined();
  const output = run.stdout + run.stderr;
  expect(run.status, output).toBe(expected);
  return output;
}

function review(input: string[] = files.slice(0, 10)) {
  return input.map((file, i) => ({
    sha256: sha(file), angle: angles[i % angles.length]!, scene: scenes[Math.floor(i / angles.length)]!,
    role: i === 0 ? "hero" : "scene", realPhoto: true, subjectMatches: true,
    subjectEvidence: "archive-demo 核对记录第 " + (i + 1) + " 项",
  }));
}

function reviewArgs(photos = review(), extra = {}) {
  const file = join(root, "review.json");
  writeFileSync(file, JSON.stringify([{ id, photos, ...extra }]));
  return ["--review", file];
}

function build(input: string[]) {
  return ["build", "--name", id, "--brand", "离线测试", ...input.flatMap(file => ["--photo", file])];
}
function candidate(): string {
  const dir = join(root, ".candidates");
  const entries = readdirSync(dir);
  expect(entries).toHaveLength(1);
  const file = join(dir, entries[0]!, "candidate.json");
  expect(existsSync(file)).toBe(true);
  expect(existsSync(join(dirname(file), "profile.json"))).toBe(false);
  expect(existsSync(join(root, id))).toBe(false);
  return file;
}
const profile = () => join(root, id, "profile.json");
const search = ["search", "--name", id, "--queries", queries.join(","), "--max-images"];

describe("商品档案 CLI 实图核查", () => {
  it.each(["9", "10.5", "201", "NaN"])("检索上限 %s 不合规，在检索前拒绝", limit => {
    expect(cli(1, ...search, limit)).toContain("--max-images");
    expect(readdirSync(root)).toEqual([]);
  });

  it("下界 10 张保留在候选区，逐图核查后才能进入正式库，来源及审核状态不变", () => {
    expect(cli(1, ...search, "10")).toContain("finalize");
    const file = candidate();
    const pending = readArchive(file);
    expect(pending.photos).toHaveLength(10);
    expect(pending.source.searchedQueries).toEqual(queries);
    expect(pending.source.evidence).toHaveLength(3);
    expect(cli(0, "list")).toContain("档案库为空");
    expect(cli(1, "verify", "--id", id)).toContain(id);
    expect(cli(0, "finalize", "--candidate", file, ...reviewArgs())).toContain("sufficient");
    const saved = readArchive(profile());
    expect(saved.source).toEqual(pending.source);
    expect(saved.source).toMatchObject({ kind: "system-generated", priority: 1, reviewStatus: "pending-owner-review" });
    expect(saved.photos[0]).toMatchObject({
      imageUrl: "https://first.example/0.png", sourceUrl: "https://first.example/album", role: "hero",
    });
    expect(cli(0, "list")).toContain(id);
    expect(cli(0, "verify", "--id", id)).toContain("图片 10 张");
    const before = sha(profile());
    expect(cli(1, "finalize", "--candidate", file, ...reviewArgs())).toContain("已存在");
    expect(sha(profile())).toBe(before);
  }, 90_000);

  it("候选上限可取 200，缺口记录不能借用未检索页面或把入选图记为排除图", () => {
    cli(1, ...search, "200");
    const file = candidate();
    const pending = readArchive(file);
    expect(pending.photos).toHaveLength(11);
    const photos = review(files.slice(0, 9));
    const sources = pending.source.evidence!.map(e => e.url);
    const rejected = pending.photos.slice(9).map(p => ({ url: p.imageUrl!, reason: "图注指向另一款商品" }));
    const photoSearch = { queries, sources, rejected, shortfallReason: "三处图集中仅九张能与本型号对应" };
    for (const invalid of [
      { ...photoSearch, queries: [...queries, "未查询的栏目"] },
      { ...photoSearch, sources: [...sources, "https://absent.example/album"] },
      { ...photoSearch, rejected: [{ ...rejected[0], url: pending.photos[0]!.imageUrl }] },
      { ...photoSearch, rejected: rejected.slice(0, 1) },
      { ...photoSearch, rejected: [rejected[0], rejected[0]] },
    ]) {
      expect(cli(1, "finalize", "--candidate", file, ...reviewArgs(photos, { photoSearch: invalid }))).toContain("检索");
      expect(existsSync(profile())).toBe(false);
    }
    const result = cli(0, "finalize", "--candidate", file, ...reviewArgs(photos, { photoSearch }));
    expect(result).toMatch(/documented-shortfall.*9 张/);
    expect(readArchive(profile()).photoSearch).toEqual(photoSearch);
    expect(readdirSync(join(root, id, "photos"))).toHaveLength(9);
    expect(cli(0, "verify")).toContain("[photo-shortfall]");
  }, 90_000);

  it("上传原件不能自填检索缺口，即使表单具备三组词和三个站点", () => {
    const input = files.slice(0, 9);
    const photoSearch = {
      queries, sources: ["https://first.example/album", "https://second.example/album", "https://third.example/album"],
      rejected: [{ url: "https://third.example/9.png", reason: "图注为另一服务商" }],
      shortfallReason: "三处图集中仅九张能与本服务对应",
    };
    expect(cli(1, ...build(input), "--type", "service", ...reviewArgs(review(input), { photoSearch }))).toContain("检索缺口");
    candidate();
  }, 60_000);

  it("finalize 拒绝把检索图片冒充客户原件，也不接收缺少来源页的系统图", () => {
    cli(1, ...search, "10");
    const file = candidate();
    const pending = readArchive(file);
    const args = ["finalize", "--candidate", file, ...reviewArgs()];
    writeFileSync(file, JSON.stringify({ ...pending, source: {
      ...pending.source, kind: "user-upload", priority: 10, reviewStatus: "owner-confirmed",
    } }));
    expect(cli(1, ...args)).toContain("候选来源");
    pending.photos[0]!.sourceUrl = "https://absent.example/album";
    writeFileSync(file, JSON.stringify(pending));
    expect(cli(1, ...args)).toContain("来源");
    expect(existsSync(profile())).toBe(false);
  }, 60_000);

  it("仅有可读尺寸头的残缺图片必须在解码时拒绝", () => {
    const corrupt = join(root, "残缺图.png");
    writeFileSync(corrupt, readFileSync(files[0]!).subarray(0, 60_000));
    const input = [corrupt, ...files.slice(1, 10)];
    expect(cli(1, ...build(input), ...reviewArgs(review(input)))).toContain("解码失败");
    candidate();
  }, 60_000);

  it("服务档案只保留选中项，按 SHA 绑定核查表，回读复算原件和像素指纹", () => {
    const rows = review().reverse();
    const original = files.map(sha);
    const output = cli(0, ...build(files), "--type", "service", ...reviewArgs(rows));
    expect(output).toMatch(/sufficient.*10 张.*4 个角度.*3 个场景/);
    const saved = readArchive(profile());
    expect(saved).toMatchObject({ type: "service", source: { kind: "user-upload", priority: 10 } });
    expect(saved.photos.map(photo => photo.sha256)).toEqual(rows.map(row => row.sha256));
    expect(readdirSync(join(root, id, "photos"))).toHaveLength(10);
    const hero = saved.photos.find(photo => photo.role === "hero")!;
    expect(hero).toMatchObject({ sha256: original[0], angle: "front", scene: scenes[0], localSource: "原件 0.png",
      width: 648, height: 384, visualHash: "0000000000000000" });
    expect(cli(0, "verify", "--id", id)).toContain(id);
    const published = join(root, id, hero.file);
    copyFileSync(files[10]!, published);
    expect(cli(1, "verify")).toContain("[photo-hash]");
    copyFileSync(files[0]!, published);
    hero.visualHash = "8000000000000000";
    writeFileSync(profile(), JSON.stringify(saved));
    expect(cli(1, "verify")).toContain("[photo-dhash]");
    expect(files.map(sha)).toEqual(original);
  }, 90_000);

  it("build 缺核查表不发布，finalize 拒绝改动过或指向软链接的候选原件", () => {
    expect(cli(1, ...build(files))).toContain("finalize");
    const file = candidate();
    const staged = join(dirname(file), readArchive(file).photos[0]!.file);
    const args = ["finalize", "--candidate", file, ...reviewArgs()];
    copyFileSync(files[10]!, staged);
    expect(cli(1, ...args)).toContain("原图");
    unlinkSync(staged);
    symlinkSync(files[0]!, staged);
    expect(cli(1, ...args)).toContain("软链接");
    expect(existsSync(profile())).toBe(false);
  }, 60_000);

  it.each(["realPhoto", "subjectMatches"] as const)("核查项 %s 为假时不发布", key => {
    const rows = review();
    rows[0]![key] = false;
    expect(cli(1, ...build(files), ...reviewArgs(rows))).toContain("主体匹配");
    candidate();
  });

  it.each([
    ["缺少主体证据", { subjectEvidence: "" }, "subjectEvidence"],
    ["角度与场景复用", { angle: "side", scene: "接待区" }, "组合重复"],
    ["没有主图", { role: "detail" }, "hero-missing"],
  ] as const)("%s 时保留候选且不能入档", (_name, patch, reason) => {
    const rows = review();
    Object.assign(rows[0]!, patch);
    expect(cli(1, ...build(files), ...reviewArgs(rows))).toContain(reason);
    candidate();
  }, 60_000);

  it.each([
    ["少一张", files.slice(0, 9), "9/10"],
    ["同一原件重复", [...files.slice(0, 9), files[0]!], "sha256 重复"],
    ["不同字节但近重复", [...files.slice(0, 9), similar], "visualHash 近重复"],
  ] as const)("%s 且没有可验证的检索缺口时阻止入档", (_name, input, reason) => {
    const photos = [...input];
    expect(cli(1, ...build(photos), ...reviewArgs(review(photos)))).toContain(reason);
    candidate();
  }, 60_000);
});

describe("逐页商品资料归属", () => {
  const company = "松谷工坊";
  const brand = "松谷";
  function rules(second = false) {
    const path = join(root, "rules.json");
    writeFileSync(path, JSON.stringify([
      { id, name: "松谷杯", keywords: "玻璃杯" },
      ...(second ? [{ id: "plate", name: "松谷盘", keywords: "瓷盘" }] : []),
    ]));
    return ["--company", company, "--brand", brand, "--rules", path];
  }

  function pdfInput(pages: unknown[], second = false, legacy = false) {
    // The CLI consumes the parser's JSON. This minimal file is only a hash fixture.
    const file = join(root, "catalog.pdf");
    writeFileSync(file, "%PDF-1.4\n%%EOF\n");
    writeFileSync(join(root, "pages.json"), JSON.stringify({ source: "catalog.pdf", pages,
      ...(!legacy ? { sourceSha256: sha(file) } : {}) }));
    return ["import-pdf", "--file", file, "--work", root, ...rules(second)];
  }

  function embed(n = 10) {
    mkdirSync(join(root, "images"), { recursive: true });
    return files.slice(0, n).map((source, i) => {
      const file = "images/" + i + ".png";
      copyFileSync(source, join(root, file));
      return { file, width: 648, height: 384, bytes: readFileSync(source).length, sha256: sha(source) };
    });
  }

  it("PDF 的多页参数和内嵌图保留各自页码与原件摘要，同页多商品不推断归属", () => {
    const images = embed();
    const args = pdfInput([
      { page: 5, text: "玻璃杯\n尺寸：9 cm\n支持冷热饮品", images: images.slice(5) },
      { page: 2, text: "玻璃杯\n型号：T35\n尺寸：", images: images.slice(0, 5) },
      { page: 4, text: "玻璃杯、瓷盘\n型号：M99\n支持明火加热", images },
    ], true);
    expect(cli(1, ...args)).toContain("独立候选");
    const dir = join(root, ".candidates");
    const candidates = readdirSync(dir).map(name => readArchive(join(dir, name, "candidate.json")));
    const glass = candidates.find(item => item.id === id)!;
    const plate = candidates.find(item => item.id === "plate")!;
    expect(glass.specs?.parameters).toEqual([
      { name: "型号", value: "T35", source: "page 2" },
      { name: "尺寸", value: "9 cm", source: "page 5" },
    ]);
    expect(glass.specs?.features).toEqual(["支持冷热饮品"]);
    expect(glass.photos[5]?.localSource).toContain("第 5 页");
    expect(glass.source.evidence?.map(row => row.slide)).toEqual([2, 4, 5]);
    expect(glass.source.evidence?.every(row => row.deckSha256 === sha(join(root, "catalog.pdf")))).toBe(true);
    expect(plate.photos).toHaveLength(0);
    expect(plate.specs?.parameters).toEqual([]);
  });

  it("兼容旧 PDF 解析结果，明确标记摘要缺口", () => {
    const args = pdfInput([{ page: 2, text: "玻璃杯\n容量：250 ml", images: [] }], false, true);
    expect(cli(1, ...args)).toContain("缺原件摘要");
    expect(readArchive(candidate()).source.extraction?.note).toContain("缺原件摘要");
  });

  it("PDF 不接受摘要变化、重复页、越界图片或失效图片", () => {
    const images = embed(1);
    const page = { page: 1, text: "玻璃杯", images };
    expect(cli(1, ...pdfInput([page, page]))).toContain("页码重复");
    const args = pdfInput([page]);
    writeFileSync(join(root, "catalog.pdf"), "different");
    expect(cli(1, ...args)).toContain("原件不一致");
    const tampered = pdfInput([page]);
    copyFileSync(files[1]!, join(root, images[0]!.file));
    expect(cli(1, ...tampered)).toContain("图片与逐页结果不一致");
    images[0]!.file = "../escape.png";
    expect(cli(1, ...pdfInput([page]))).toContain("图片路径");
    expect(existsSync(profile())).toBe(false);
  }, 30_000);

  function deck() {
    const file = join(root, "catalog.pptx");
    const dir = mkdtempSync(join(root, "presentation-"));
    for (const part of ["_rels", "slides/_rels", "media"]) mkdirSync(join(dir, "ppt", part), { recursive: true });
    writeFileSync(join(dir, "ppt/presentation.xml"),
      '<p:presentation><p:sldIdLst><p:sldId id="7" r:id="b"/><p:sldId id="8" r:id="a"/></p:sldIdLst></p:presentation>');
    writeFileSync(join(dir, "ppt/_rels/presentation.xml.rels"),
      '<Relationships><Relationship Id="a" Type="fixture/slide" Target="slides/slide1.xml"/>' +
      '<Relationship Id="b" Type="fixture/slide" Target="slides/slide3.xml"/></Relationships>');
    const slide = (index: number, text: string, selected: string[]) => {
      const filename = "slide" + index + ".xml";
      writeFileSync(join(dir, "ppt/slides", filename), '<p:sld><a:p><a:t>玻璃杯</a:t></a:p><a:p><a:t>' + text + '</a:t></a:p></p:sld>');
      const rels = selected.map((input, i) => {
        const image = index + "-" + i + ".png";
        copyFileSync(input, join(dir, "ppt/media", image));
        return '<Relationship Id="i' + i + '" Type="fixture/image" Target="../media/' + image + '"/>';
      });
      writeFileSync(join(dir, "ppt/slides/_rels", filename + ".rels"), "<Relationships>" + rels.join("") + "</Relationships>");
    };
    slide(1, "型号：T36", files.slice(5, 10));
    slide(3, "型号：T35", files.slice(0, 5));
    execFileSync("zip", ["-q", "-r", file, "ppt"], { cwd: dir, timeout: 15_000 });
    return ["import-pptx", "--file", file, ...rules()];
  }

  it("PPTX 按实际页序记录图文，独立产品方案不携带行业名称，PDF 追加到同一方案", () => {
    const args = deck();
    expect(cli(1, ...args, "--solution-id", id)).toContain("不同的合法编号");
    cli(0, ...args, ...reviewArgs());
    const saved = readArchive(profile());
    expect(saved.specs?.parameters).toEqual([
      { name: "型号", value: "T35", source: "slide 1" },
      { name: "型号", value: "T36", source: "slide 2" },
    ]);
    expect(saved.photos[0]?.localSource).toContain("第 1 页");
    expect(saved.photos[5]?.localSource).toContain("第 2 页");
    const solution = join(root, "松谷-产品方案", "profile.json");
    expect(readArchive(solution).displayName).toEqual("松谷 产品方案");
    expect(readFileSync(solution, "utf8")).not.toContain("酒店");
    expect(cli(1, ...args)).toContain("方案目录已存在");
    const pdf = pdfInput([{ page: 1, text: "瓷盘\n型号：P85", images: embed() }], true);
    const form = join(root, "plate.json");
    writeFileSync(form, JSON.stringify([{ id: "plate", photos: review() }]));
    cli(0, ...pdf, "--review", form);
    expect(readArchive(solution).relations?.includes?.map(member => member.id)).toEqual([id, "plate"]);
    expect(readArchive(join(root, company, "profile.json")).relations?.products).toEqual([id, "plate"]);
  }, 60_000);

  it("允许指定方案名称与目录，拒绝将另一品牌的 PDF 归入该方案", () => {
    const args = [...deck(), "--solution-name", "夏日餐桌", "--solution-id", "summer"];
    cli(0, ...args, ...reviewArgs());
    const solution = join(root, "summer", "profile.json");
    expect(readArchive(solution).displayName).toBe("夏日餐桌");
    const before = sha(solution);
    const pdf = pdfInput([{ page: 1, text: "瓷盘", images: [] }], true);
    pdf[pdf.indexOf("--brand") + 1] = "另一个品牌";
    expect(cli(1, ...pdf, "--solution-id", "summer")).toContain("身份不匹配");
    expect(sha(solution)).toEqual(before);
  }, 60_000);
});
