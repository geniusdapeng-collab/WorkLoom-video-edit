# Edit 场景档案与逐镜选图

当片子需要同一处江岸、门店或虚构空间连续出镜时，先按地点、时段和机位登记照片，再逐镜选用。服务收到的是指定版本的环境参考图。它只约束空间布局和可见特征，不能保证像素固定或证明成片为实拍。

正式视频使用本地锁定的图片和 HappyWan 的通用参考模式。人物身份继续走原有定妆照流程。无需场景图的项目保持原配置。本文的档案命令只操作本地文件，不购图、不发单、不授予生产或发布权限。库存有缺口时可单独使用 [IPE 搜图与生图](scene-ipe.md)。该入口可联网，调用收费服务时需核对本任务授权与剩余额度。

## 运行中的项目

在独立的 Edit 制作进程开启正式档案和 HappyWan 提示词合同（`PROMPT_CONTRACT_V2=enforce`）。服务和任务授权工具须使用同一组场景档案变量。不要把不同项目挂到同一进程。没有场景需求时不设置这些变量，仍可按原流程制作。

有场景设定文件时，可在下面的 `init` 命令末尾加 `--bible "$ROOT/scene-bible.json"`。工具会分别导入主、次空间的建筑、材质和灯光，并记录源文件摘要。初始状态为 `initial`，默认要求已核实的实景照片。虚构空间由制片人明确标记 `fictional`。剧本场次只提供线索，不能用场次编号代替空间编号。

1. 在仓外为本次运行创建专用私有目录，目录由运行用户持有，在 macOS 和 Linux 上权限设为 `0700`。将其规范绝对路径作为服务启动环境的 `HR_SCENE_ARCHIVE_INBOX`。不能同时配置下文的固定版本变量。
2. G6 将项目作用域、画幅、模型、镜号及构图等提示写入该目录的 `request.json`。不要编辑此文件。运行以下命令时，`ROOT` 指向这个目录。在 Edit 仓库根目录执行，使用已安装的项目依赖和本地 FFmpeg。
3. 先初始化。新建的 `inventory.json` 为所有镜头标记 `unassigned`，不得直接用于生产。按下节补齐图像、许可与镜头需求。原件及授权记录也应只对当前操作员可见。
4. 预检后按报告处理缺口，拿到 `ready: true` 时复制报告里的 `selectionSha256` 作为变量 `SELECTION`。核对本次镜号、机位和所选图片，再显式使用 `--handoff`。

```sh
node --import tsx scripts/tools/scene-archive.mts init --root "$ROOT" --project "$ROOT/request.json"
node --import tsx scripts/tools/scene-archive.mts fingerprint --root "$ROOT" --file river.jpg
node --import tsx scripts/tools/scene-archive.mts preview --root "$ROOT" --project "$ROOT/request.json"
node --import tsx scripts/tools/scene-archive.mts lock --root "$ROOT" --project "$ROOT/request.json" --expect "$SELECTION" --handoff
```

`lock` 把当前选中图实际裁成 JPEG，按文件摘要保存到私有目录，并生成 `scene-v1.json`（首版）。工具重新核验项目文件和锁版后，独占写入 `approved.json`，其中只有修订号、锁版摘要和项目文件摘要。服务依此继续核验。已有回执不能覆盖。只有 `lock` 成功且缺少交接回执时才需要补发，`REVISION` 和 `SHA` 取锁定结果。

```sh
node --import tsx scripts/tools/scene-archive.mts verify --root "$ROOT" --project "$ROOT/request.json" --revision "$REVISION" --sha256 "$SHA" --handoff
```

提前备好候选图和授权依据。G6 的等待时间取审批超时与整轮剩余时间中的较短者。[制作服务](../apps/server/src/video/studio-worker.ts)默认整轮时限为 1 小时，包含抵达 G6 前的阶段。若 G6 已超时或取消，应检查本次任务的运行记录。离线写入回执不会恢复任务。不要修改或删除已交接的回执、已成功片段或费用账本。

在私有目录内查看各镜与裁切结果，可使用[场景图预览工具](scene-board.md)。面板导出新草稿后，预览和锁定两条命令均加上同一个 `--inventory inventory-draft-v2.json`。只接受本目录下以 `inventory-` 开头、由字母数字或连字符、下划线组成文件名主体的 JSON 草稿。原库存保留。

[补采工具](scene-supply.md)可以按空间、状态和机位检索获准图片，合并多镜缺口，比较两个版本影响的镜号。实景缺口只能补充经核实的照片。虚构场景缺图时可导出静态图创作要求。该操作本身不会生成图像。

若从互联网查找或制作新图，先在库存中填好每镜的用途、空间、状态和机位。按 [IPE 候选入库](ipe-intake.md)核对原图、来源及用途许可。用返回的最新版草稿继续操作，例如预览和锁版都加上 `--inventory inventory-ipe-v2.json`。具体文件名以入库回执为准。旧版和待核候选不能代替本次新草稿。

## 如何填库存

初始化产生的 `scope`、`requestSha256` 和镜号顺序均保留。下面示例只展现需要编辑的三个数组。它假定项目有三镜，并使用 9:16 竖幅。占位摘要需用 `fingerprint` 输出替换，证据编号需指向实际核查记录。

```json
{
  "spaces": [
    {"spaceId":"river","stateId":"dawn","revision":1,"truth":"verified-location","description":"江岸晨光从画左照入，远处低矮天际线"}
  ],
  "views": [
    {
      "viewId":"east-wide","revision":1,"spaceId":"river","stateId":"dawn","stateRevision":1,
      "cameraId":"east","description":"沿岸向东平视，左下可见石阶",
      "sourceRef":"river.jpg","sourceSha256":"替换为原图摘要","rightsRef":"river-rights.json",
      "origin":"photo","evidenceId":"location-record-01","locationVerified":true,
      "people":"none","watermark":"none",
      "crop":[1312,0,1215,2160],"protectedAreas":[[1350,1700,200,160]],
      "clearAreas":[[2160,220,300,1500]]
    }
  ],
  "shots": [
    {"shotId":"S01","need":"required","spaceId":"river","stateId":"dawn","cameraId":"east","safeRect":[860,250,260,1300]},
    {"shotId":"S02","need":"required","spaceId":"river","stateId":"dawn","cameraId":"east","viewId":"east-wide"},
    {"shotId":"S03","need":"none","reason":"抽象墨滴，无空间要求"}
  ]
}
```

- `spaceId` 表示地点，`stateId` 区分清晨、雨夜等状态。同一空间状态保留一个当前修订，视图的 `stateRevision` 必须对应。地点改为室内或逆向机位时需另配视图。编号允许中英文、数字、下划线，后续可用点、冒号、连字符，最长 128 字符。空间和视图说明分别最多 180、119 字符，禁止换行、斜杠、反斜杠、@ 标记或方头括号。
- 真实地点指定 `verified-location`，要求原件类型 `photo` 且核验地点。虚构空间用 `fictional`，也接受已获准的 `generated` 与 `illustration`。视图的 `evidenceId` 指向来源及地点依据。图中人物与水印标为 `present` 或 `unknown` 时阻断。以上均依赖档案负责人据实登记，工具核对记录和文件，不做图像语义识别。
- 常规库存默认按同空间、同状态、同机位筛选，优先沿用此前该组的图，再按库存顺序尝试。`viewId` 在同一版库存中唯一。镜头指定它时只核这一张。必需图使用 `required`，未找到可用图会返回缺口。明确接受无图时可用 `optional`，缺图原因记入锁版，不会在运行中丢弃曾经选中的图。明确无需图时使用 `none` 并注明原因。
- IPE 视图只按具体 `viewId` 指派。新候选不会自动填入其他未指定视图的镜头，也不会改变常规库存的连续选图顺序。同项目复用要重验机位、授权与留白，再把指派写入新草稿。不得把待核候选文件或工具返回的图片直接登记为已审视图。
- `sourceRef` 与 `rightsRef` 都是目录内相对文件名，可带子目录，禁止链接、外部地址和路径穿越。原图为 PNG 或 JPEG，最多 25 MiB、4,000 万像素，单边最多 16,000 像素。坐标以解码原始光栅为准，含旋转信息时先在获准范围内归一化方向，再登记原件摘要。
- 所有矩形均为左上角起算的整数像素 `[x,y,宽,高]`。`crop`、必须保留的 `protectedAreas`、可留白的 `clearAreas` 使用原图坐标，`safeRect` 使用裁切图坐标。示例标题区域回到原图为 `[2172,250,260,1300]`，在标注留白范围内。缺少 `crop` 时检查整图，成图必须精确匹配项目比例，短边至少 240、长边至多 8,000、长短边比至多 8。工具不会放大补像素。留白检查只证明区域几何关系，视频动作是否遮挡需另验。

## 复用本项目的媒资

已有获准的项目导出包时，可以离线精确筛选其中的图片。目录变量 `EXPORT` 指向本次受信导出，`CATALOG_SHA` 取自可信导出回执。必须先初始化项目库存。按标签或资产编号找图，标签可重复传入，要求逐个精确匹配。

```sh
node --import tsx scripts/tools/scene-media.mts list --root "$ROOT" --export "$EXPORT" --sha256 "$CATALOG_SHA" --tag 江岸
node --import tsx scripts/tools/scene-media.mts import --root "$ROOT" --export "$EXPORT" --sha256 "$CATALOG_SHA" --tag 江岸 --asset "$ASSET_ID"
```

把返回的 `candidate` 三个字段 `sourceRef`、`sourceSha256`、`mediaReceiptSha256` 填入对应视图，继续补齐机位、来源依据与单图许可。原图、资产版本及导出摘要保存在项目私有目录。已标为生成的素材不得改报实景照片。媒资风险标记不会赋予使用许可。服务重读导入凭据与原件，快照无法反映导出后媒资库的变化。许可失效时应同步撤销本地授权记录。

导出由持有项目授权的宿主调用[服务端适配器](../apps/server/src/video/media/scene-export.ts)的 `exportAuthorizedSceneMedia(ctx, input)`。使用已核验的成员会话，输入仅含经宿主授权的 `authorizedScope`（租户、工作区、项目）、`assetIds`（最多 200 个）、`requiredTags` 和专用空私有目录 `outputDir`。既有 `video.media.list` 与 `video.media.get` 校验工作区和媒资导航权限。其项目条件只做过滤，宿主须先具备对应项目的导出权限，不能直接接受客户端自报的项目授权。未新增网络接口，命令行工具仅读取已落盘的受信导出。

[导出模块](../packages/video-studio/src/scene-media.ts)只选择已关联本项目、未归档、有本地副本且版本可核对的参考图、上传图片或镜头底图，拒绝冲突、跨项目及未绑定记录。它核对媒体仓工作区路径、版本、字节和摘要，输出 `media.json` 与按摘要命名的图片，不保留签名 URL、提示词或媒体仓路径。工作区级上传件有可能没有项目标识，此时不会自动纳入。

## 单图许可

授权文件独立于图片。下例为**待核记录**，默认阻断。记录的作用域须与初始化的 `scope` 相同。由持有实际授权依据的操作员按真实证据登记状态、期限和获准用途。切勿把示例或检索结果当成授权证明。

```json
{
  "schemaVersion":"workloom.scene-rights/v1",
  "scope":{"tenantId":"T","workspaceId":"W","projectId":"P","modelId":"happywan","aspectRatio":"9:16"},
  "sourceSha256":"替换为原图摘要","evidenceId":"rights-record-01",
  "status":"pending","validFrom":"2026-01-01T00:00:00Z","expiresAt":"2027-01-01T00:00:00Z",
  "permissions":[]
}
```

使用前要求 `approved` 且同时具备 `derive`（裁切和转码）、`model-input`（送给指定外部模型）和 `generated-output`（使用生成结果）。起始时间包含，截止时间不包含。撤销时将授权状态更新为 `revoked`，原记录和撤销依据在授权台账中留档。服务会重读该授权文件，状态、期限或摘要变化均禁止继续使用旧绑定。发布授权单独处理。

## 已知镜号、固定档案和修订

已知正式镜号时也可离线准备。项目 JSON 可直接提供五个作用域字段与 `shotIds`，或者使用 Edit 导出的 `shots`、`result.shots` 和 `shotId`（兼容 `shot_id`）。缺少作用域时向各条命令提供 `--scope` 和独立的作用域 JSON。两方都有同一字段时应一致。用项目文件替换上文的 `request.json`，去掉 `--handoff`。启动受信服务时设置 `HR_SCENE_ARCHIVE_MANIFEST` 为锁版文件的规范绝对路径，`HR_SCENE_ARCHIVE_SHA256` 为锁版摘要。不要把档案路径、授权文件、图片字节写入对外日志或客户端。

更换图时保留旧原件、旧授权及派生文件，更新视图修订与库存 `revision` 后重新预检。空间状态变化还应同步其修订。更改过的请求、权利、图片或视图会使预检摘要失效。同一个版本同时锁定仅可成功一次。服务核对租户、工作区、项目、模型、画幅、镜号顺序、许可、原件和 JPEG 字节。新绑定需按本任务重新核验，既有成功片不重投。

## 如何读回结果

- `video.production.shots` 返回镜头合同记录的场景摘要与图像顺序。该列表只描述历史选择。签发、接续授权及新提交另行重读现行许可、锁版和实际图片。场景图放在人物照之后，空镜时就是第一张。
- `render.submit` 中的场景绑定摘要、请求摘要和供应商任务号用于核对实际提交。未获受理回执的请求仍按原任务对账，不换键重投。场景档案不改变本次任务已有的费用和授权上限。
- 原片成功入库后，`video.production.serviceFilm` 对照任务、原片、已发请求和图片字节核验，签名回执逐镜保留 `sceneReference`，含空间、状态、视图、图序与摘要。只做后期时不会重新使用原场景图发单。已入库的素材按原证据读取，输入授权后来失效会阻止新的模型调用。成片还须查看交付状态。画面是否真的呈现指定地点仍标为 `visualReview: unverified`。
- 真人叙事项目同轮 G6 续做须保留原来的场景配置，档案摘要、图像或授权不一致会停止。已批准的交接目录不能直接拿来开启一轮新制作。

`preview` 返回每镜 `selected`、`none`、`gap` 或 `optional-skipped`，包含选中视图、派生图摘要、字节数和拒绝原因。退出码 0 表示命令成功，2 表示仍有必需缺口，1 表示参数、权限、文件或锁定出错。摘要可核对实际输入，锁版与交接均不能代替供应商受理或成片证据。

| 原因 | 处理 |
|---|---|
| `SCENE_SHOT_UNASSIGNED` / `SCENE_SHOTS_MISMATCH` | 核对正式镜号、顺序与逐镜声明 |
| `SCENE_REAL_VIEW_MISSING` / `SCENE_LOCATION_UNVERIFIED` | 补充该机位的获准实景与地点依据 |
| `SCENE_CROP_INVALID` / `SCENE_LANDMARK_CUT` / `SCENE_SAFE_AREA_MISSING` | 核对成图尺寸、保留区域及标题留白 |
| `SCENE_RIGHTS_DENIED` / `SCENE_RIGHTS_CHANGED` / `SCENE_RIGHTS_EXPIRED` | 查验许可的证据、期限、项目和用途 |
| `SCENE_REQUEST_CHANGED` / `SCENE_SELECTION_CHANGED` | 回读当前正式请求与库存，重新预检 |
| `SCENE_REVISION_CONFLICT` | 回读已有锁版或交接记录，禁止覆盖 |
| `SCENE_IPE_EVIDENCE_INVALID` / `SCENE_IPE_EVIDENCE_CHANGED` | 查验 IPE 来源、原件、审校记录及授权，保留原回执 |
| `SCENE_SOURCE_CHANGED` / `SCENE_IMAGE_CHANGED` | 停止使用该绑定，回查原件和派生图 |

实现见 [场景模块](../packages/video-studio/src/scene-archive.ts)、[图像校验](../packages/video-studio/src/scene-image.ts)、[命令行工具](../scripts/tools/scene-archive.mts) 和 [离线回归](../packages/video-studio/src/scene-archive.test.ts)。
