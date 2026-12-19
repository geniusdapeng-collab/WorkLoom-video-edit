# 数字资产中心

适用于制作人员和本机受信运营者。Edit 在工作区内独立管理人物、商品和场景。只使用本地资料时，无需安装 Assets 服务、开通账号、连接其数据库或初始化团队缓存。公开检索、真人出镜及收费模型仍分别按原流程执行。本文中的命令均从 Edit 仓库根运行。

## 从空库开始

1. 按[本机接入指南](AGENT-CLIENTS.md)安装项目依赖并准备 FFmpeg。选定仓外、本人独占的绝对路径作为 `EDIT_ASSET_WORKSHOP_ROOT`，目录权限 0700，不得经过符号链接。设置 `EDIT_ASSET_TENANT_ID`、`EDIT_ASSET_WORKSPACE_ID` 和 `EDIT_ASSET_PROJECT_ID` 指向本次有权操作的租户、工作区和项目。执行命令的操作员对整个工作区负责，不向模型或外部用户开放这个终端。
2. 运行 `pnpm asset:board`，打开终端显示的回环地址并输入当次访问码。非交互启动需从受信环境提供 32–128 位的 `EDIT_ASSET_BOARD_KEY`，仅用字母、数字、下划线和短横线。关闭服务即结束访问。不要在 URL、命令历史或文档中写入访问码。
3. 新建档案时填入可核验的来源。按缺项补图，错图可在候选阶段替换。审核通过后产生不可覆盖的版本。按图查找的分数只用于筛选，仍需核实身份、型号和镜位。当前项目可见工作区正式档案和本项目资料，页面只创建本项目档案，只显示本项目的镜头引用。
4. 需要跨项目复用、目录图、版本有效期、批量处理、接入 Assets 或核对服务签名时，用下文 CLI。原有人物私库、商品资料和项目场景仍是原业务的事实来源。取用获准原图时在新档中记录原编号、版本和证据，原审批与真人授权均不随转存迁移。

### 命令行

`pnpm asset:workshop <操作> --input request.json [--out 新路径]`。请求是单个 UTF-8 JSON 对象。媒体路径相对操作者指定的 `EDIT_ASSET_INBOX`，拒绝绝对路径、符号链接及越界读取。普通输入单份不超过 25 MiB，批量不超过 128 MiB。输出不覆盖已有路径。命令失败返回非零及错误码。存储以租户、工作区隔离，备份须在停止写入后保留整个私有目录。不要把原件和数据库放进 Git。

新建商品候选的 `draft` 示例，省略 projectId 表示本工作区可复用。限定项目或有效期时同时给出 projectId 或带时区的 expiresAt。

```json
{
  "kind":"product","assetId":"kettle","name":"手冲壶 K35",
  "purpose":"edit.reference","truth":"factual","fields":{"skuId":"K35","packId":"B"},
  "requiredViews":["front","back"],
  "views":[{"view":"front","origin":"photo","file":"front.jpg","evidence":"本批实拍第 1 张"}]
}
```

| 操作 | 使用方法 |
| --- | --- |
| draft、candidate、candidates | 接收候选，按 draftId 查详情，或按 projectId、purpose 查待处理项。人物必须有 lookId 和 front、threeQuarter、closeup、side。商品必须有 skuId、packId。场景必须有 spaceId、stateId。three-quarter 会归一为 threeQuarter |
| supplement、replace-view | 输入 draftId 和 views，前者只补实际缺件，后者每次更换一张已存在的候选图。后续使用返回的新 draftId。原始草稿和历史版本保留 |
| publish、suspend | 发版传 draftId、reviewer、note。缺图、空图、过期、并发旧版被阻断。修订用 previousRevisionId 指向原版本。不同服装、包装或场景状态可并存。暂停传 revisionId、reviewer、reason，可加 view。暂停不自动恢复前版 |
| search、similar | 按 projectId、purpose、kind 加可选 assetId、revisionId、name、fields、truth 查版本。以图查询额外传 file 和可选 limit。历史精确版本仍需检查授权和暂停 |
| rank-search | 本地可用正式版本的排序检索：`text`/`q`、`must`、`prefer`、`limit` 与可选 `reference.file`+`regionNormalized`；`kind` 可省略。只用工作区当前可用版本，不访问团队服务或外网。结果带 `score`、`signals`、`ranks` 和 `nearDuplicateOf`；候选必须再走 review/publish/bind |
| inspect、audit、derive | 单图传 file，套图传 views 和 requiredViews，单项含 id、view、file 和可选 time。加工传 files 和 recipe，输出单个新 PNG。像素坐标从左上起，顺序为左、上、宽、高，支持 crop、cutout、composite 与 protect。配方见 [asset-media-derive.ts](../packages/video-studio/src/asset-media-derive.ts) |
| coordinate、plan、bind | 用分镜生成建议、预查缺项、明确选择后锁定。两个项目不能共用一个绑定。相同项目和轮次的绑定不可替换。正式服务会单独执行自己的选档，避免预占服务生产轮次 |
| binding、read、impacts | 前两者用 projectId、bindingId。取件另给 shotId 和从零起的 ordinal，输出到私有新文件。反查传 revisionId，可加 source 和 view |
| impact-report | 一次核对多个版本或视图的镜头影响。传 targets 和可选 projectId，见下文 |
| usage、history、feedback | 以取件的四字段定位。使用事件另传 stage、sha256、evidence。反馈另传 text 及可证实的 archiveCorrect、expectedRevisionId、inputSha256、sourceCorrect、finalCorrect。按证据区分档案、选版、提交、生成、剪辑及待核。纯投诉不自动换版或下单 |

原件 photo、厂商商品目录 catalog、生成图 generated 和加工图 derived 分别登记。目录图须有公开 HTTPS 证据和原图 parentSha256，转换时填写 recipe。只支持商品外观。不能据此推断拍摄事实、效果和广告参数。衍生图要有父摘要、配方，生成与派生图使用 creative。声明 claims 分别保存 field、value 和 evidence，不同来源有冲突时先处理冲突。工作区审核不会授予真人出镜权。

### 文本与参考图排序（rank-search）

`search` 保留原来的精确条件查找。需要按中文描述、`must` 硬条件、偏好或参考图找候选时，用 `rank-search`。它把固定的 Assets `discovery/retrieval.py + language.py` 内核（上游 `15cdeda`）跑在本地可用正式版本上；不联网、不读平台、不修改档案。

```json
{
  "purpose": "edit.reference",
  "projectId": "short-01",
  "kind": "product",
  "text": "红色包装 新版本 350mL",
  "must": {"skuId": "ivory-350", "packId": "B", "view": "front", "origin": "photo"},
  "prefer": {"clearArea": "right"},
  "limit": 5
}
```

```sh
pnpm asset:workshop rank-search --input request.json
```

`must` 按 Assets 的精确匹配规则先过滤（字段值、`view`、`origin`、`truth`、`minWidth`/`minHeight`/`aspect` 等），再做文字/概念/颜色/构图/参考图排序；`signals`、`ranks` 说明每个分数来自哪里，`nearDuplicateOf` 提示重复视角。文字还会检索本地名称、字段和 `claims` 的证据文字。搜索候选仍然只是线索：取用前走原来的 review/publish/bind，原图摘要、版本和用途不变。

带参考图时，`reference.file` 是相对 `EDIT_ASSET_INBOX` 的图片路径，`regionNormalized` 可传 `[左,上,宽,高]` 的 0–1 局部框；同时仍可传 `text` 和 `must`。**带参考图时为了把图片字节交给隔离 Python 引擎，候选窗口最多 23 张**（`bounded:true` 表示只重排了窗口，不是全库召回）；需要更大窗口时先加 `must` 或文字条件，或等本地向量索引。只有文字时不需要图片、候选数不受 23 限制。没有参考图的 `similar` 继续保留原来的 dHash/缩略图近似比较。

### 批量核对版本影响

准备换版或排查返修时，用 `pnpm asset:workshop impact-report --input request.json`。下例同时查一个本地版本及一个平台版本的正面图。请替换为实际镜头所用的版本号。

```json
{
  "projectId": "short-01",
  "targets": [
    {"source": "local", "revisionId": "50eb6df83affbf0ca7fb09ab264211a5ea40eb65f61091bcf9e52fab47e46630"},
    {"source": "assets", "revisionId": "rev_example", "view": "front"}
  ]
}
```

- 一次传 1–128 项。每项必须有 source 和 revisionId，不传 view 时覆盖该版所有已引用视图。来源及版号精确匹配。three-quarter 统一记为 threeQuarter，归一后重复的同一查询报 WORKSHOP_DUPLICATE_TARGET。整版和该版单个视图可并列对照。
- 设置了 EDIT_ASSET_PROJECT_ID 的进程只能查该项目，输入其他项目报 WORKSHOP_PROJECT_MISMATCH。受信工作区操作员在未限定项目的环境中可用 projectId 缩小范围，省略时查询当前租户的当前工作区。请求不能指定或切换租户、工作区和库路径。
- items 按请求顺序返回。每项 counts 和整批 totals 都按“项目、镜号”去重。referenced 表示绑定过，received 表示已有结果回执，reviewed 表示已有复核记录，adopted 表示已有采用记录。任一匹配视图在任一轮次达到该阶段，该镜在该阶段就计一次。没有命中的目标保留零计数及空 shots。
- shots 中每个镜号的 views 保留匹配的各轮绑定、序号、档案类型、资产编号、视图及各阶段状态。feedback 统计有反馈的镜头数。feedbackCauses 按原因给出受影响的镜头数，视图明细中列出原因。一个镜头可有多种原因，同一原因只计一次。原因有 archive 档案、selection 选版、submission 实发输入、generation 生成、edit 剪辑及 unresolved 待核。
- 报告在本地同一只读事务内核对历史记录。已失效、停用或撤回的版本仍可查到历史绑定。报告不判断当前可用性，不下载图像，不授予素材访问权，也不返回反馈原文、媒体数据或平台取件凭据。

## 离线制作和资料提取

[固定版本清单](../vendor/workloom-asset-core/upstream.json)指向 [WorkLoom Assets 制作源码](https://github.com/geniusdapeng-collab/workloom-assets/tree/15cdeda1fcb2606ac21176f415abe5974acb2d75/assets)。只分发相应制作、资料解析模块及其原始测试，附原许可。Edit 入口只调白名单内的本地操作，使用隔离 Python 和标准输入传递字节。更新时重新对比原文件摘要、依赖锁、兼容性和两边样例，不加载远程代码。

安装一次可选工具包，按 [uv 同步说明](https://docs.astral.sh/uv/concepts/projects/sync/)在 vendor/workloom-asset-core 执行 `uv sync --locked`，再运行 `.venv/bin/python -m pytest -q`。回到根目录运行 engine，输入 `{"operation":"self-check"}` 可查安装。未安装只影响该组扩展工序。工作台、版本库及上表的本机图片工序仍能用。

`engine` 的请求含 operation、params 和可选 files。输出媒体时 --out 是一个尚不存在的目录，内含编号文件和 receipt.json。不要把不带成功回执的目录当成成功结果。制作回执含原图摘要、参数、上游版本和各输出摘要。文件仍需按来源建候选及审核。

| 工序 | 用途与输入 |
| --- | --- |
| extract、frames | 单文件，用 mime 指定 PDF、PPTX、XLSX、CSV、纯文本、HTML、图片或 MP4。图像识字显式给 ocr 为 true，依赖本机 Vision 或 Tesseract。证据包含页、行或位置和摘录摘要，默认为未核验。frames 传 count 1–8，保留时间码 |
| catalog-jpeg | 无其他参数。校正方向、白底处理透明区域、按原尺寸输出 JPEG 并记录父摘要。仅做格式转换 |
| character、pose、turntable | 原创角色、动作和固定几何样例。单独生成标准 front 时附该帧的近景裁切，可再单独补斜侧、侧面。turntable 的 kettle 为虚构商品，不能充当真实商品 |
| scene | 精确设置 views、times、theme、seed。未输出深度时比较同一批几何、锚点与机位投影。主题可选 sci-fi、rural、mountain、city、festival。不能把程序化地标当成实景 |
| derive、composite、inspect | 共享引擎的坐标按 0–1 归一化。工序参数和范例见 [制作工具](../vendor/workloom-asset-core/assets/studio/__init__.py)。此入口不启用模型、外部检索或其他上游工序 |

### 从分镜到锁定

`coordinate` 接收可见内容，不传客户对话、密钥或媒体路径。可按下例先生成建议。名字按字面匹配，负面表述、代词和复合场景必须检查。明确指定某镜时给 select 数组，每项为从零开始的 index 和可选 views，空数组表示该镜不引用。必选主体无一镜命中会阻断。

```json
{
  "projectId":"short-01","purpose":"edit.reference",
  "subjects":[{"kind":"product","assetId":"kettle","names":["K35"],"fields":{"skuId":"K35","packId":"B"},"truth":"factual","views":["front","back"]}],
  "shots":[{"shotId":"S1","visual":"手指沿 K35 的壶柄划向包装背面"}]
}
```

返回的 request 可直接用于 plan。reviews 列出领域和题材所需的核对项，work 合并相同缺件并列出镜号。真实缺件走补采或授权，创意缺件可以在现有[角色档案](character-registry.md)、[场景流程](scene-archive.md)或素材工序中补齐，原有费用与任务账本独立执行。建议不会自行发起模型请求。人工核对 request 后，用 ready 为真的最新 planHash 和正整数 round 扩展 request，传给 bind。若内容发生变化须重新预查，不能覆盖旧轮次。

**用于正式人物商品片**时，按[商品图流程](product-reference.md)设置专用服务。现有 G5 人物及场景清单继续由原入口验权，正式 HappyWan 通道为单个本地审核商品的一张指定 JPEG。绑定层可混用平台和本地多件素材，不代表能将任意平台图送给外部供应商。

签名原片到达后，可将原始服务签名文件放在 inbox，使用 receive-film，传 projectId 和 file，公钥由受信进程向 WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY 注入。签名、作用域、每镜产品引用与图序检查通过后，整批登记 submitted 和 received。此时 visualReview 仍为 unverified。看过画面且通过后，用原片摘要登记 reviewed，核对实际时间线后再用成片摘要登记 adopted。画面错误用 feedback 追查。原片成功、下载或成片通过技术检查均不能代替画面验收。

## 可选团队资产

只给受信 CLI 设置 ASSETS_URL、ASSETS_TOKEN、ASSETS_PUBLIC_KEY、ASSETS_ACTOR、ASSETS_CONSUMER，分别提供服务根地址、受限应用身份、独立固定的 Ed25519 公钥十六进制、操作者和应用名。只允许 HTTPS 或回环 HTTP，无重定向。工作区必须匹配。接入权限限 edit.reference、实际项目和内部本地分层制作。不得向渲染供应商外发、转存为本地自有永久素材或上传个人私库。

- team-search 用 projectId、purpose、kind、view、fields、可选 truth 和 text。view 指平台媒体 role。限定可见结果窗口，每一项过滤授权字段再按版本解析，核对实际图片编号与摘要。bounded 表示可能还有其他结果。
- plan 的指定项给 source 为 assets、assetId、revisionId、kind、views 和可选 fields、truth。预查只读摘要，不领图。无法验证时保留缺项。bind 和每次 read 均重新核签与授权，不复用失效授权。授权内在本机私有目录使用，保留期限按来源约定。需要生成新镜头时，重新核授权。
- team-supplement 传 projectId、purpose、assetId、role、note 和可选 revisionId。team-replies 按同项目用途和可选 cursor 查答复。答复不会替换镜头。
- team-report 传上述四个取件定位字段和真实 usage 的 eventId，按该镜实际取件决定上报。仅限内部合成及后续验收，不上送原片。失败后用同一事件重试。解绑时移除专用进程的配置，保留本地历史引用，不重发在途订单。

### 团队取件与本地原件

团队提供的图片只能按当次授权使用。新建、补图、换图和发布本地档案时，工坊会在同一写入事务内核对本工作区历次团队绑定。图片本身或所声明的直接父图与受限输入摘要相同，就不能据此新建本地来源。改名、改项目、断线、撤回或解除连接都不取消检查。若收件之后才绑定了相同的团队图，发版时仍会拦截。遇到 WORKSHOP_USE_DENIED 请核实原件与使用范围，改用独立获准的来源或按原版授权取件。报错不列出其他项目、团队素材或授权信息。

已独立审核发布的本地档案继续按原用途、项目、有效期及暂停状态使用。修订时通过 previousRevisionId 指明当前前版，可保留同一主体、同一变体及真实性下已获准的原视图。要保留的图片、角度、来源、证据、父图及配方须不变，不能借修订扩大范围或延长期限。仅有未发布的候选不构成此项依据。

此检查可识别本工作区已绑定的原始字节和申报的直接父图。未记录的外部加工、隐瞒血缘的改图和其他库的授权仍需受信操作员核实。不能将平台取件转作本地原件或据此取得外发许可。

遇到 WORKSHOP_AMBIGUOUS 时补充版号或变体。WORKSHOP_VERSION_CONFLICT 提示核对前版，WORKSHOP_LOCKED 提示检查现有轮次。WORKSHOP_SUSPENDED 需查看受影响镜头。ASSET_SUPPLY 或 REMOTE 错误时先核对授权、地址及版本。未选团队素材的本地项目仍可独立继续。

团队服务连接失败或读响应时中断会返回 ASSET_SUPPLY_UNAVAILABLE，等待超时返回 ASSET_SUPPLY_TIMEOUT。二者均无法说明服务端是否收到请求。核对原绑定和事件，恢复连接后以原事件补报。明确拒绝的 HTTP 状态仍单独返回，例如 ASSET_SUPPLY_HTTP_403。计划预查无法核验时保留 WORKSHOP_REMOTE_UNVERIFIED 缺口，不换用同名素材。
