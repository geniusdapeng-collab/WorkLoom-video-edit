# Edit 场景图片搜索

需要给同一地点、时段和机位补图时，先查看项目已有的可复用视图。缺图再用公开检索词查找，按照片原件核对来源、机位、可见人物和授权。搜到的图保留在本项目的私有目录，初始状态为待核。

## 查找候选图

在已安装依赖、curl 和 FFmpeg 的 Edit 仓库根目录操作。`ROOT` 是本次 G6 私有目录，已有 [项目请求和库存](scene-archive.md)。先运行 `needs`，把目标组的 `id` 设为 `DEMAND`。若使用新库存草稿，每步都带上同一份 `--inventory`。

```sh
node --import tsx scripts/tools/scene-ipe.mts needs --root "$ROOT"
node --import tsx scripts/tools/scene-ipe.mts run --root "$ROOT" --demand "$DEMAND" \
  --query "滕王阁" --source commons --source openverse --limit 3 --search-only
```

- 用公开的建筑或地名搜图。中文地点建议先用常用名称。夜景、逆向机位等要求要逐图核对。没有合适的图时，可改用另一组明确的公开词再查。
- 只把可以公开的短词放入 `--query`，最长 200 个字符。不要粘贴客户资料、未公开项目名、内部地址、原始分镜或密钥。检索词会发往所选的公共服务，并可能出现在本机进程参数中。
- `--source` 可重复指定，省略时查三路。`--limit` 控制最多保存几张，默认 3 张，可取 1 至 10。为应对重复和失效图片，搜索时会多取少量备选。`--search-only` 确保无结果时不会转入生图。若已有可复用库存，优先按当前镜头重新核验并复用。
- 默认直连。若在当前网络无法访问，可在命令末尾加 `--proxy http://127.0.0.1:7890`，端口替换为已授权的本机 HTTP 代理端口。代理只用于本次搜索和下载。无需为搜索加载任何生图或视频凭据。

## 根据题材选择图库

| 来源 | 搜索方式 | 适用场景和局限 |
| --- | --- | --- |
| `commons` | 用中英文维基百科的[条目图片](https://www.mediawiki.org/wiki/API:Images)和[语言链接](https://www.mediawiki.org/wiki/API:Langlinks)查找文件。可用时按英文名补充[同名分类](https://www.mediawiki.org/wiki/API:Categorymembers)，并检索 [Commons 文件全文](https://www.mediawiki.org/wiki/API:Search)，按[图像信息](https://www.mediawiki.org/wiki/API:Imageinfo)取作者和许可 | 中文地标、建筑和山川。词条可能包含旧照片、绘画和地图。全文索引忙时仍可使用词条与分类的有效结果。 |
| `openverse` | [Openverse 图片 API](https://api.openverse.org/v1/) 使用 `by`、`by-sa`、`cc0`、`pdm` 过滤，排除来源标记的敏感内容。只取一页 | 城市、街景和自然风光。匿名请求受[来源限额](https://api.openverse.org/v1/schema/)约束。只下载支持的图床。 |
| `nasa` | 按 [NASA 图片 API](https://images.nasa.gov/docs/images.nasa.gov_api_docs.pdf) 限定图片，从相同条目的可用版本里优先取像素数最高的文件 | 航天、行星和地球观测。许可字段缺失时保留空值。 |

包含 `commons` 时，若查到了中文词条的对应英文名，其余已选来源用该英文名检索。单独选用 Openverse 或 NASA 时只向该来源发送原词，建议直接使用英文。

## 看懂回执

1. `reports` 按来源列出检索结果。每路 `count` 按本次返回的可选记录计数，不代表已下载张数。`ok` 表示有候选。`empty` 表示这次查询没有候选。若还带 `filteredOnly: true`，说明图库返回了记录，但格式、来源或其他限制排除了所有结果。`failed` 表示来源访问、限流或响应异常。其他来源的有效结果仍然保留。
2. `candidates` 提供已下载和解码的图片、实际宽高、字节摘要及来源。按标题匹配、来源顺序、像素尺寸和许可线索排序，按规范图片地址去重，保存前再按字节摘要去重。分数只用于这次检索的排序。
3. `evidence.hit` 保留页面、图像地址、标题、作者、许可和许可页等可获得的线索。标题、描述或分类中出现绘画、对联、手稿、地图、标志、示意图或 [PD-Art 艺术品翻拍](https://commons.wikimedia.org/wiki/Template:PD-Art) 等明示线索时，`nonPhotoHint` 为真，默认降低排序。实景任务在下载前跳过这类候选，记为 `IPE_UNSUITABLE_FOR_LOCATION`。没有标记也可能是绘画、合成图、过时照片或相邻地点的照片。必须看原图和来源页面。
4. `rightsStatus` 固定为 `unverified`。查到的许可信息不能自动放行裁切、模型输入、生成结果使用或对外发布。选择待核图时以 `candidates[].id` 为准，勿用 `evidence.hit.id` 代替。按 [IPE 候选入库](ipe-intake.md) 核对项目授权和实景证据。

| 结果 | 处理 |
| --- | --- |
| `review-required` | 逐图核对地点、时段、方向、构图、人物、水印与许可。 |
| `search-unavailable` | 查看各来源错误码。网络超时可检查本机代理。HTTP 429 需等来源限额恢复，切勿循环重试。 |
| `no-usable-image` | 查 `reports` 中的 `filteredOnly` 和 `rejected` 中的拒绝原因。换检索词或补充其他已授权的原图。 |
| `real-photo-required` | 真实地点缺少照片。继续找经核实的实景照片，禁止生成替代。 |
| `no-results` | 仅搜索的虚构场景未找到图片。按本次制作要求决定是否另行生图。 |

## 请求边界和复核

[搜索模块](../scripts/tools/lib/ipe-search.mts) 以独立的 [curl](https://curl.se/docs/manpage.html) 子进程请求固定 HTTPS 服务。环境只传递 PATH，关闭本机默认 curl 配置和地址展开，不跟随重定向。图片仅从 upload.wikimedia.org 的 Commons 目录、live.staticflickr.com 和 images-assets.nasa.gov 的图片目录获取。拒绝带凭据、非标准端口和签名参数的地址。

搜索默认共享 20 秒期限，每张下载单独限时 20 秒。单次 API 响应最多 2 MiB，单张图片最多 25 MiB。只收 JPEG 或 PNG，检查响应类型、文件结构及像素上限。[采集流程](../scripts/tools/lib/ipe-acquire.mts) 还会按项目画幅和留白要求检查实际解码结果。网络错误和取消不会被当作正常无命中。

[离线测试](../scripts/tools/ipe-search.test.ts) 可通过 `pnpm exec vitest run scripts/tools/ipe-search.test.ts` 执行。实网验收按上面的搜图命令执行，并核对返回的来源页、原图尺寸、摘要和待核状态。公开图库会变化，请勿把固定排名或历史命中数量作为生产保证。
