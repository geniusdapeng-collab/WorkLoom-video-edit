# 真实商品档案库（products/）

> 一句话：**涉及具体公司名或品牌名的片子，必须用这家公司/品牌的真实产品**；
> 客户上传的商品档案优先（`priority=10`），系统检索生成的档案次之（`priority=1`，带检索证据且标记"未经客户确认"）。

## 目录结构

```
bundles/ai-video/library/products/
  <archive-id>/
    profile.json          # 档案本体（schema: workloom.product-archive/v1）
    photos/               # 真实产品图（hero + 细节；禁止占位图）
    sources.json          # 逐图来源记录（部分档案使用 research-import.json）
```

## 沂蒙山山羊 · Goats of the Yimeng Mountains

| 中英图文档案 | Edit 商品 ID | 入档实拍 | 视角 | 场景 |
|---|---|---:|---:|---:|
| [沂蒙黑山羊 · Yimeng Black Goat](yimeng-black-goat/README.md) | `yimeng-black-goat` | 11 | 7 | 11 |
| [蒙山全羊 · Mengshan goat soup](mengshan-quanyang/README.md) | `mengshan-quanyang` | 13 | 6 | 13 |

[补充图册](mengshan-quanyang/research/README.md)另存 10 张地域饮食和现场照片，不参与两档计数。
两份档案取自公开资料，均为 `system-generated`、优先级 1、`pending-owner-review`。
请分别核实在售批次、供货关系与图片授权。菜品资料不能证明实际使用的原料品种。

## 商品和服务的实拍要求

每个商品或服务单独建档。每档至少 10 张不同实拍，覆盖至少 3 类视角和 3 个场景，视角与场景组合不重复，主图恰好一张。
公开检索确有缺口时，按[建档规则](../../../../docs/product-archive.md)提交检索过程与排除依据，保留 `documented-shortfall` 标记。
旧档案可带缺口提醒读取，显式验档执行新规则。

## 机动车 / 大件商品：多角度 + 真实尺寸（T-2026-1011-0001 硬要求）

真机事故（2026-10-11，张雪机车 820RR-RC 30s 品牌片）：只登记**一张侧前 45° 图**、且**没有任何真实尺寸**，
成片把重型机车渲染成"到人物腰部的玩具比例"，且全片缺少机车最标志性的**骑手与全盔**——
根因就是档案没给比例锚与使用规则。因此：

- `profile.json` 顶层必须写 `"category": "vehicle"`（机动车/大件载具）；
- `photos[]` 逐张登记 `angle`，可取 `front | three-quarter | side | rear | detail | action | top`。即使已记录检索缺口，机动车仍须至少 2 个不同角度。
  收集口径：**优先官网与主流媒体（含厂商新闻稿/官图）的多角度高清大图**，逐张记录来源页；
- `specs.dimensions` 至少登记 2 项真实尺寸：`lengthMm / widthMm / heightMm / seatHeightMm / wheelbaseMm / curbWeightKg`；
- 校验器对 `category=vehicle` **硬拦**缺角度或缺尺寸的档案（fail-closed，进不了出片链路）；
- 提示词侧自动带出：真实尺寸（比例锚）+ 已登记角度 + "行驶镜必须有骑手与全盔、禁止无人自行行驶"的使用规则。

## 两种来源

| 来源 | 生成方式 | priority | 必备字段 | 语义 |
|---|---|---|---|---|
| `user-upload` | 客户提供照片/资料后 `product-archive.mts build` | **10** | 逐图核查表、真实原件和唯一主图 | 客户提供，按授权范围使用 |
| `system-generated` | 公开页面检索与逐图核查 | **1** | 逐图证据与唯一主图 + `searchedQueries` + `evidence[].url` + `disclaimer` + `reviewStatus=pending-owner-review` | **未经客户确认**：外观、参数与素材授权都必须在投放前由客户核对 |

同名/同商品两份档案同时存在时，**客户上传优先**；同优先级命中多档会判歧义并列出候选（要求显式 id）。

## 出片时怎么用

镜头卡声明商品（id / 商品名 / 别名 / 公司 / 品牌任一即可）：

```jsonc
{ "shotId": "SC-02", "duration": 5, "product": "示例品牌 酒店自助入住机", "materialUsage": "generation-reference", "focus": { "x": 0.5, "y": 0.5 } }
```

- 该镜没有 `photo` 时，管线**自动绑定档案主图**（`role=hero`）并把它当**生成输入**（素材镜，G-MAT1 把关）；
- 管线按商品类型写入可见外观、颜色、质感、视角和场景等约束；
- 公司/品牌/商品在档案库中**查不到**时，管线 **fail-closed**，提示先建档——**不允许用 AI 编产品外观**。

## 常用命令

在仓库根目录执行。显式验档需要 FFmpeg 解码并重新计算视觉指纹。

```bash
node_modules/.bin/tsx scripts/tools/product-archive.mts list
node_modules/.bin/tsx scripts/tools/product-archive.mts verify --id yimeng-black-goat
node_modules/.bin/tsx scripts/tools/product-archive.mts verify --id mengshan-quanyang
```

新档案可用 `search` 检索公开照片，客户原件用 `build`。找到有效素材后，缺少逐图核查表时会保存候选文件并返回非零状态。
按[核查表格式](../../../../docs/product-archive.md)核实候选后，使用 `finalize --candidate <candidate.json> --review <review.json>` 写入新档，避免覆盖同名商品。

规则细节见 [`docs/product-archive.md`](../../../../docs/product-archive.md)；
出片链路绑定逻辑见 `scripts/tools/full-chain-film.mts`（`g-product-ref` 门）与
`packages/video-studio/src/product-archive.ts`（唯一事实源）。


## 张雪机车标杆档案（2026-10-24）

| 档案 | 内容 | 专业入库方式 |
|---|---|---|
| [820RR-RC 赛道版](zxmoto-820rr-rc/README.md) | 8 张正式配对图、33 项逐项来源事实、26 张研究附图；白底图原始 750×562 | 情报五站 → 逐主张/完整来源独立审核 → Jenny 装订 → `from-research` |
| [张雪机车与创始人张雪](zxmoto/README.md) | 3 张公开采访/发布会照片、11 项公司与人物事实，关联 RC 商品 | 同一正式专业研究链，独立公司档案 |

这些历史档案早于多场景实拍要求。它们由 `scripts/tools/product-archive.mts from-research` 生成，保持 `system-generated/priority=1/pending-owner-review`，不将公开检索图登记成客户上传。每个档案附研究回执和来源 SHA，原始新闻全文不入仓。命令和输入合同见[正式研究入库说明](../../../../docs/product-archive.md#6-受控专业研究入库from-research)。

Studio 会自动运行营销情报采集与五站装订；本次新增的文件入库桥是显式命令。现有 full-chain 出片若缺档案，仍会报错并提示先建档，不能把此入口描述成已实现缺档案自动补齐。
