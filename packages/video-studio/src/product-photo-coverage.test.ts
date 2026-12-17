import { describe, expect, it } from "vitest";
import {
  assessProductPhotoCoverage, computeProductPhotoDHash,
  type ProductPhotoCoverageProfile, type ProductPhotoSearch
} from "./product-photo-coverage.js";

type Photo = NonNullable<ProductPhotoCoverageProfile["photos"]>[number];
const angles = ["front", "side", "rear", "action", "detail", "three-quarter", "top"] as const;
const scenes = ["高山牧场", "室内圈舍", "溪边饮水", "林下采食", "田间转场"];

function photos(count = 10, angleCount = 4): Photo[] {
  return Array.from({ length: count }, (_, index) => ({
    angle: angles[index % angleCount],
    scene: scenes[Math.floor(index / angleCount)],
    sha256: (index + 10).toString(16).padStart(64, "0"),
    subjectEvidence: "养殖场图集中标明沂蒙山山羊的耳标与产地",
    sourceUrl: "https://farm.example/album"
  }));
}

function search(overrides: Partial<ProductPhotoSearch> = {}): ProductPhotoSearch {
  return {
    queries: ["沂蒙山山羊 养殖", "沂蒙山山羊 放牧", "Yimeng goat"],
    sources: ["https://farm.example/album", "https://cooperative.example/field", "https://news.example/article"],
    rejected: [{ url: "https://news.example/a.jpg", reason: "图注没有说明山羊的产地" }],
    shortfallReason: "尚缺圈舍侧面和正面的可核实照片",
    ...overrides
  };
}

describe("商品照片 9×8 灰度 dHash", () => {
  it("相邻像素按行比较，左侧严格更亮时写入 1，最高位在首行最左侧", () => {
    const gray = new Uint8Array(72);
    expect(computeProductPhotoDHash(gray)).toBe("0000000000000000");
    gray[0] = 255;
    gray[70] = 1;
    expect(computeProductPhotoDHash(gray)).toBe("8000000000000001");
    gray[8] = 255;
    expect(computeProductPhotoDHash(gray)).toBe("8000000000000001");
    const descending = Uint8Array.from(gray, (_, index) => 8 - (index % 9));
    expect(computeProductPhotoDHash(descending)).toBe("ffffffffffffffff");
  });

  it.each([0, 71, 73, 216])("拒绝灰度数据长度 %d", length => {
    expect(() => computeProductPhotoDHash(new Uint8Array(length))).toThrow(RangeError);
  });
});

describe("商品与服务档案的实图覆盖", () => {
  it.each([undefined, "product", "service"] as const)("按去重后的图片、角度和场景判定 %s", type => {
    const input = photos();
    const result = assessProductPhotoCoverage({ type, photos: input });
    expect(result).toEqual({
      status: "sufficient", count: 10, angles: angles.slice(0, 4), scenes: scenes.slice(0, 3), issues: []
    });
    expect(input).toEqual(photos());
  });

  it.each(["company", "solution"] as const)("不对 %s 的索引档案应用配图规则", type => {
    expect(assessProductPhotoCoverage({ type })).toEqual({
      status: "not-applicable", count: 0, angles: [], scenes: [], issues: []
    });
  });

  it("10 张图仍须分别覆盖三个角度及三个场景", () => {
    const tooFewAngles = assessProductPhotoCoverage({ type: "service", photos: photos(10, 2) });
    expect(tooFewAngles).toMatchObject({ status: "insufficient", count: 10, angles: ["front", "side"] });
    expect(tooFewAngles.issues.join()).toContain("角度 2/3");
    const tooFewScenes = assessProductPhotoCoverage({ photos: photos(10, 7) });
    expect(tooFewScenes).toMatchObject({ status: "insufficient", count: 10, angles, scenes: scenes.slice(0, 2) });
    expect(tooFewScenes.issues.join()).toContain("场景 2/3");
    expect(assessProductPhotoCoverage({ photos: photos(10, 3) }).status).toBe("sufficient");
    expect(assessProductPhotoCoverage({ photos: photos(9, 3) })).toMatchObject({ status: "insufficient", count: 9 });
  });

  it("用来源页面或图片地址登记，允许同一页面提供多张图", () => {
    const input = photos(15);
    input[0]!.sourceUrl = undefined;
    input[0]!.imageUrl = "https://farm.example/real-photo.jpg";
    expect(assessProductPhotoCoverage({ photos: input })).toMatchObject({ status: "sufficient", count: 15 });
  });

  it("只有客户上传的原件可用 localSource 代替公共网址", () => {
    const input = photos().map((photo, index) => ({
      ...photo, sourceUrl: undefined, localSource: `客户提供的养殖图册.pdf，第 ${index + 1} 页`
    }));
    expect(assessProductPhotoCoverage({ photos: input, source: { kind: "user-upload" } }))
      .toMatchObject({ status: "sufficient", count: 10 });
    for (const source of [undefined, { kind: "system-generated" }] as const) {
      expect(assessProductPhotoCoverage({ photos: input, source })).toMatchObject({ status: "insufficient", count: 0 });
    }
    input[9]!.localSource = " ";
    const missing = assessProductPhotoCoverage({ photos: input, source: { kind: "user-upload" } });
    expect(missing).toMatchObject({ status: "insufficient", count: 9 });
    expect(missing.issues.join()).toContain("localSource");
  });

  it.each([
    [{ angle: "top-left" }, "angle"], [{ angle: undefined }, "angle"],
    [{ scene: "\u200b " }, "scene"], [{ scene: "场景-1" }, "scene"], [{ scene: 12 }, "scene"],
    [{ subjectEvidence: "N/A" }, "subjectEvidence"], [{ subjectEvidence: "" }, "subjectEvidence"],
    [{ subjectEvidence: {} }, "subjectEvidence"], [{ sourceUrl: "/album" }, "sourceUrl"],
    [{ sourceUrl: "https://username@example.org/file" }, "sourceUrl"],
    [{ sourceUrl: "file:///private/a.jpg" }, "sourceUrl"], [{ sourceUrl: "https://[" }, "sourceUrl"],
    [{ sha256: "a".repeat(63) }, "sha256"], [{ sha256: "g".repeat(64) }, "sha256"],
    [{ visualHash: "F".repeat(15) }, "visualHash"], [{ visualHash: "Z".repeat(16) }, "visualHash"],
    [{ visualHash: 1234567890123456 }, "visualHash"], [{ visualHash: null }, "visualHash"]
  ] as const)("忽略字段错误的图 %j", (overrides, field) => {
    const input = photos();
    Object.assign(input[0]!, overrides);
    const result = assessProductPhotoCoverage({ photos: input });
    expect(result).toMatchObject({ status: "insufficient", count: 9 });
    expect(result.issues[0]).toContain(field);
  });

  it("旧档案、缺失图片和无效类型不会抛错或跳过规则", () => {
    for (const input of [null, {}, { type: "misc", photos: photos() }, { photos: {} }, { photos: [null, { id: "hero" }] }]) {
      expect(assessProductPhotoCoverage(input as ProductPhotoCoverageProfile)).toMatchObject({
        status: "insufficient", count: 0
      });
    }
  });

  it("相同字节、同一图片地址和同角度同场景均只计一次，排除项不增加角度或场景", () => {
    const [first, second, third, fourth] = photos(4);
    const imageUrl = "https://farm.example/photo.jpg";
    const result = assessProductPhotoCoverage({ photos: [
      { ...first, imageUrl, scene: "Hill Pasture" },
      { ...second, sha256: first!.sha256!.toUpperCase(), scene: "溪边饮水" },
      { ...third, imageUrl: imageUrl + "#repeat" },
      { ...fourth, angle: first!.angle, scene: " ＨＩＬＬ-Pasture  " }
    ] });
    expect(result).toMatchObject({ count: 1, angles: ["front"], scenes: ["Hill Pasture"] });
    expect(result.issues.join()).toMatch(/sha256 重复.*imageUrl 重复.*组合重复/u);
  });

  it("64 位 dHash 包括高位和前导零，差 0 到 5 位不重复计数，差 6 位计入", () => {
    const input = photos();
    input[0]!.visualHash = "0000000000000000";
    for (const near of ["0000000000000000", "8000000000000000", "F800000000000000", "000000000000001f"]) {
      input[9]!.visualHash = near;
      const result = assessProductPhotoCoverage({ photos: input });
      expect(result).toMatchObject({ status: "insufficient", count: 9 });
      expect(result.issues.join()).toContain("visualHash 近重复");
    }
    input[9]!.visualHash = "F800000000000001";
    expect(assessProductPhotoCoverage({ photos: input })).toMatchObject({ status: "sufficient", count: 10 });
  });

  it("无效证据不能占用后续有效图的位置，达标后仍报告重复图", () => {
    const input = photos();
    const result = assessProductPhotoCoverage({
      photos: [{ ...input[0], subjectEvidence: "" }, ...input, { ...input[9] }]
    });
    expect(result).toMatchObject({ status: "sufficient", count: 10 });
    expect(result.issues).toHaveLength(2);
  });
});

describe("photoSearch 检索缺口证据", () => {
  it("检索记录不能豁免重复图、未登记场景或无效来源，只有剔除问题图后才可记录缺口", () => {
    const input = photos();
    const photoSearch = search();
    const copies = Array.from({ length: 10 }, () => ({ ...input[0] }));
    const duplicates = assessProductPhotoCoverage({ photos: copies, photoSearch });
    expect(duplicates).toMatchObject({ status: "insufficient", count: 1 });
    expect(duplicates.issues.join()).toContain("sha256 重复");
    input[9]!.scene = undefined;
    input[8]!.sourceUrl = "not-an-url";
    const malformed = assessProductPhotoCoverage({ photos: input, photoSearch });
    expect(malformed).toMatchObject({ status: "insufficient", count: 8 });
    expect(malformed.issues.join()).toContain("移除未计入");
    expect(assessProductPhotoCoverage({ photos: input.slice(0, 8), photoSearch }))
      .toMatchObject({ status: "documented-shortfall", count: 8 });
  });

  it("检索记录不能将缺少 photos 字段的输入标记为已有证据的缺口", () => {
    expect(assessProductPhotoCoverage({ photoSearch: search() })).toMatchObject({ status: "insufficient", count: 0 });
  });

  it("单列有证据的短缺，保留实际数量、角度、场景和缺口，不能伪装达标", () => {
    const result = assessProductPhotoCoverage({ type: "service", photos: photos(2), photoSearch: search() });
    expect(result).toMatchObject({ status: "documented-shortfall", count: 2, angles: ["front", "side"], scenes: ["高山牧场"] });
    expect(result.issues).toEqual(["有效配图 2/10 张", "有效角度 2/3 个", "真实场景 1/3 个"]);
    expect(assessProductPhotoCoverage({ photos: photos(), photoSearch: search() }).status).toBe("sufficient");
  });

  it.each([
    [{ queries: ["GOAT farm", "  ｇｏａｔ Farm ", "side view"] }, "queries"],
    [{ queries: ["GOAT farm", "farm goat", "side view"] }, "queries"],
    [{ queries: ["GOAT-farm", "farm goat", "side view"] }, "queries"],
    [{ queries: ["GOAT farm", "", "side view"] }, "queries"],
    [{ sources: ["https://example.org/a", "http://www.example.org.:81/b", "https://other.example/p"] }, "sources"],
    [{ sources: ["https://farm.example", "file:///private/photo", "https://news.example"] }, "sources"],
    [{ rejected: [] }, "rejected"],
    [{ rejected: [{ url: "https://farm.example/b.jpg", reason: " " }] }, "rejected"],
    [{ rejected: [{ url: "relative.png", reason: "产地未注明" }] }, "rejected"],
    [{ rejected: [...search().rejected, null] }, "rejected"],
    [{ shortfallReason: "未找到更多" }, "shortfallReason"],
    [{ shortfallReason: "\u200b " }, "shortfallReason"]
  ] as const)("证据不充分时保留不足状态 %j", (overrides, field) => {
    const photoSearch = Object.assign(search(), overrides);
    const result = assessProductPhotoCoverage({ photos: photos(2), photoSearch });
    expect(result).toMatchObject({ status: "insufficient", count: 2 });
    expect(result.issues.join()).toContain("photoSearch." + field);
  });
});
