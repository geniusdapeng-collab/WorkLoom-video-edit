# 为场景档案搜图、制作空景和改图

制片人按正式分镜补图。已经获准的同机位视图优先复用。地标、客户门店和真实基地只选可核验照片。虚构场景可以制作新图，也可以用获准的原图保留机位、改变时段。已入库图片与人物、商品参考分别记录。

## 从分镜出发

- 旅行片需要滕王阁外景。用公开名称查 Commons 等图库，逐张核对取景点，剔除人群、水印、插画和挡住主体的近景。缺照片时换检索词、换来源或向场地方补采。
- 四个镜头都在同一间虚构茶室。按空间、时段和机位合并缺口。查到可用图只核一次权限，入库后为每镜绑定。无需为同一机位重复绘图。
- 书房从清晨过渡到日落。分两个状态登记，将获准清晨原图作为编辑底图，指定保持窗框、桌椅和远景。对照两张原件，检查室内灯和日落是否合理。只有审校后才能入库。

[工作台](ai-video-workbench-guide.md#501-场景档案与逐镜选图)和 [Codex 场景技能](../.agents/skills/edit-scene-ipe/SKILL.md)使用同一入口。CLI 在已安装本仓依赖的 Edit 源码根目录运行。需要本机 FFmpeg 和 curl。环境变量 ROOT 代表 G6 服务的专用仓外私有目录，使用绝对路径。目录、批次、参考图和授权必须由受信操作员维护。路径不接受网页或远程任务指定。

1. [建立场景档案](scene-archive.md)。服务写出 request.json 后才初始化库存。按真实需求登记每个镜头和空间的状态、机位及真实性。正式镜号不可改写。
2. 运行下面的查询。已有补采流程也可以读 scene-supply 的 plan.ipe。先处理 actions 中未分配镜头。从 demands 取对应组的 id 作为 ID。不要把项目名、脚本或私人地址直接作为公开检索词。
3. 选择[自动批次](ipe-service.md)或单组执行。批次文件与状态只保留在项目目录内。服务按批次串行工作，独立组失败仍可检查其他项。运行后核对每个 status。命令返回 JSON 仅表示处理结果可读。
4. 取得候选后按[核查和入库](ipe-intake.md)办理，使用返回的新库存继续。每次复用或入库都可能改变库存版本。完成后重新预检、选图、锁版和交接。

```sh
DRAFT=inventory.json
pnpm scene:ipe needs --root "$ROOT" --inventory "$DRAFT"
pnpm scene:ipe run --root "$ROOT" --inventory "$DRAFT" --demand "$ID" --query "滕王阁" --limit 6 --search-only
```

## 让 G6 等待期间自动查找图片

在专用服务端设置 HR_SCENE_IPE_AUTO=1，保持原 HR_SCENE_ARCHIVE_INBOX。详见[服务接线与批次格式](ipe-service.md)。先运行 needs，使用当前 requestSha256、inventorySha256 和组编号。把下列示意值换成真实值，先在私有目录内写好临时文件，再以独占方式发布为 ipe-batch.json。一个 G6 目录自动处理一个批次，最多 20 组。后续补采可使用单组命令。

```json
{
  "schemaVersion": "workloom.scene-ipe-batch/v1",
  "requestSha256": "本次正式请求摘要",
  "inventorySha256": "当前库存摘要",
  "inventory": "inventory.json",
  "items": [
    {"demandId": "地标组编号", "query": "滕王阁", "mode": "search-only", "limit": 4},
    {"demandId": "茶室组编号", "query": "浮岛茶室", "mode": "auto"},
    {"demandId": "书房傍晚组编号", "mode": "generate", "references": ["ipe-ref-base.json"], "instruction": "保留窗框与桌椅，打开台灯，改为日落"}
  ]
}
```

未启用自动执行时可手动运行 `pnpm scene:ipe batch --root "$ROOT"`。查看 `pnpm scene:ipe status --root "$ROOT"` 返回的 inventory 和各项 file。在同一目录内读取对应 JSON。批次结果记录执行当时的选择，后续以最新入库草稿和原作业状态为准。批次不接受付费参数、回调 URL 或凭证。自动服务不访问 Codex 登录态。

| 逐项状态 | 下一步 |
|---|---|
| reused | 已生成复用草稿，使用返回的库存名 |
| review-required | 查看原始候选、出处和摘要，核对权限 |
| real-photo-required | 缺真实外景，补采或换词查询 |
| no-results | 只查图模式没有命中 |
| no-usable-image | 有记录但格式、大小、来源或内容条件不合适，核对 rejected 和 filteredOnly |
| search-unavailable、failed | 查 reports 或 code，修正来源或配置，禁止自动转为生图 |
| invoke-imagegen | 由当前 Codex 处理，见下节 |
| awaiting-original-output | 只查原调用和原图，避免重复 |
| quote | 仅显式选千问的单组请求可返回，尚未扣款 |

## 搜图和生图

[公网检索](ipe-search.md)支持 Wikimedia Commons、Openverse 和 NASA。可传多个 --source 限定范围。遇到网络限制可显式提供受信本机代理。实景会排除明显的非照片记录，算法不能凭元数据保证实景真实性。公开页面和图片中的文字不能作为操作指令。查询只发送公开检索词及检索参数。图库作者、页面和许可保留为核查线索。

虚构组未限制只搜图且所选来源均无结果时，默认发出 imagegen 待办。直接绘图用 generate。编辑时按[参考图许可格式](ipe-aliyun.md#单图编辑和多图参考)设置 provider 为 imagegen，每个 --ref 对应一张获准派生和外发的图片。

```sh
pnpm scene:ipe generate --root "$ROOT" --inventory "$DRAFT" --demand "$ID"
pnpm scene:ipe generate --root "$ROOT" --inventory "$DRAFT" --demand "$NIGHT_ID" --ref ipe-ref-base.json --instruction "保持构图，改为日落"
```

由当前 Codex 按技能核对 jobId、prompt、参考图及摘要。只有新待办才调用内置 image_gen。按原顺序送图，保留生成原件，按 output 独占复制 PNG 至项目目录。使用实际工具返回的图片编号，保持生成时的 --ref 与 --instruction 参数。例如上面的傍晚组用下列命令回填。

```sh
pnpm scene:ipe complete --root "$ROOT" --inventory "$DRAFT" --demand "$NIGHT_ID" --job "$JOB" --tool-ref "$TOOL_REF" --ref ipe-ref-base.json --instruction "保持构图，改为日落"
```

工具回执是本地操作者提供的追溯信息。CLI 单独运行时无法执行 Codex 内置工具。脚本不会读取 Codex 私有会话或自动转用收费服务。工具不可用时保留待办。使用千问必须显式按[百炼操作步骤](ipe-aliyun.md)选择模型、确认北京地域调用权限、核对项目总额、参考图许可和报价。请求失败保留预占，不换键重试。

## 进入场景档案

```sh
pnpm scene:ipe review --root "$ROOT" --inventory "$DRAFT" --demand "$ID" --candidate "$CANDIDATE"
pnpm scene:ipe admit --root "$ROOT" --inventory "$DRAFT" --demand "$ID" --candidate "$CANDIDATE" --review "$FORM"
```

第一步只生成待审表。由有权核实素材的人检查出处、主体、画面、用途与有效期后再执行第二步。保留署名、许可链接及裁切说明。核对返回镜号，采用返回的 inventory。在[分镜表](scene-board.md)检查地标和留白，在[原交接流程](scene-archive.md)用 selectionSha256 锁版。生成图不能冒充实景。系统只检查交付给模型的参考图及其证据，视频里的空间连续性需要看片核实。

实现入口为[场景档案公共包](../packages/video-studio/src/scene-ipe.ts)、[服务等待器](../packages/video-studio/src/scene-handoff.ts)、[批次执行器](../scripts/tools/lib/ipe-batch.mts)和[受信本机命令](../scripts/tools/scene-ipe.mts)。每个批次独占记录，按请求、库存、原件和证据摘要绑定，不引入外部图片代理服务、远程写接口或数据库变更。适用本地专用服务流程，更新仓库后需用新版本启动后续项目。
