# 把 IPE 候选图交给场景档案

适用于有权核查本项目素材的制片人和操作员。先按[场景档案](scene-archive.md)建立 G6 专用私有目录，再使用[搜图与生图入口](scene-ipe.md)。搜索结果、作者署名、网站许可标签和生图成功回执都只提供来源线索。入库还需要按当前项目核实图片内容与使用权。

## 在场景档案中接入

Edit 的受信本机服务可直接从 `@hyperreality/video-studio` 使用公开接口。仅由宿主传入本项目 G6 专用目录及草稿名，勿从外部请求接收绝对路径。只读调用不会访问公网、创建候选或发起生成。

| 包入口 | 输入与结果 |
|---|---|
| `inspectIpeInventory({ root, inventory })` | 在同一库存快照上返回场景预检 `report` 和缺图计划 `ipe`，供[场景补采计划](scene-supply.md)及宿主展示。 |
| `listIpeDemands({ root, inventory })` | 只返回上述 `ipe`，包括正式请求、库存、选择摘要及缺图组。省略 `inventory` 时读取 `inventory.json`。 |
| `ingestIpeCandidate(input)` | 宿主先核对候选来源和实际许可。用 `IpeIntakeInput` 传入原图字节 `source`、来源证据 `evidence`、`evidenceId`、`origin`、`rights`、`review`、目标 `demandId` 与目录和库存，按需限制 `shotIds`。 |
| `reuseIpeCandidate({ root, inventory, demandId, viewId })` | 从本组 `reusableViewIds` 选择获准视图并重新校验。不指定 `viewId` 时采用首个可复用视图。 |

两个写入接口都返回 `IpeIntakeReceipt`。将其中的 `inventory` 用于下一步，核对 `inventorySha256` 和 `selectionSha256`，仍需独立锁版交接。下面的命令行流程使用同一套接口。

## 先核对缺哪几镜

在 Edit 仓库根目录执行。下文的 `ROOT` 是私有目录的规范绝对路径，`DRAFT` 初次为 `inventory.json`。每次入库后将 `DRAFT` 更新为操作返回的 `inventory`，继续处理下一组。

```sh
node --import tsx scripts/tools/scene-ipe.mts needs --root "$ROOT" --inventory "$DRAFT"
```

- `unassigned` 和 `actions` 列出尚未声明用途的镜头。先在库存草稿中为其指定用途，需要图片时补齐空间、状态和机位。遵守 `request.json` 已指定的空间。不能用剧本场次推测地点，也不能为解决缺图自行改成无需。
- `demands` 只含仍缺图的必需镜头，按空间、状态、机位分组。`requirements` 保留各镜原有的指定视图、标题留白和缺口代码。地点状态缺失时先补齐状态和真实性。明确 `verified-location` 时仅可用经核验的实景照片，明确 `fictional` 时才可使用生图提示。
- 当前项目已匹配的旧图会先被原档案选中。已入库的 IPE 视图仅按明确指派参与选择，以免新图挤掉既有选择。`reusableViewIds` 列出已复核本组机位、许可和留白的同项目 IPE 视图。若有候选未通过复核，可从 `reuseRejected` 查看视图编号与拒绝原因。还可以在[本机分镜表](scene-board.md)核对后选用。原需求已指定某一视图时，不会自动替换。
- 记录要处理的组 `id` 作为 `DEMAND`。它关联本次正式请求、项目范围、空间状态、该组视图和逐镜要求。其他组可以并行找图。入库按最新版草稿顺序进行，不会自动合并两个分支。

## 检查原图和许可

以候选回执的 `id` 作为 `CANDIDATE`，生成待核草稿。下方 `FORM` 取返回的 `form`，使用相对文件名。通过返回的 `file` 在私有目录打开实际原图。核对地点、机位、人物、水印和素材权利后，据实填写草稿。

```sh
node --import tsx scripts/tools/scene-ipe.mts review --root "$ROOT" --inventory "$DRAFT" --demand "$DEMAND" --candidate "$CANDIDATE"
```

| 表单位置 | 要核对的内容 |
|---|---|
| `candidateId`、`review.demandId`、`review.sourceSha256` | 保留候选、需求和原件绑定，原图或需求变化需重新核查。 |
| `evidenceId`、`origin` | 来源及地点核验记录编号。按实际来源登记 `photo`、`illustration` 或 `generated`。生图结果及其派生编辑不能改报实拍。 |
| `review.description` | 写出画面中可见的空间和机位特征。用一行，最多 119 字符，不含斜杠、反斜杠、@ 或方头括号。 |
| `review.people`、`review.watermark`、`review.locationVerified` | 亲自核查原图，仅两项均为 `none` 时可入库。真实地点需有实拍及地点依据，核实后将最后一项设为 `true`。生成图和插画必须为 `false`。 |
| `review.protectedAreas`、`review.clearAreas`、`review.crop` | 可选。前两项是原图上的地标保护矩形列表与可留白矩形列表。后一项是指定裁切的单个矩形。目标镜头声明了 `safeRect` 时须实际标出可用的 `clearAreas`。 |
| `rights` | 对照[单图许可](scene-archive.md#单图许可)，保留作用域和原图摘要，填写独立授权凭证编号、有效期、状态与用途。须同时允许裁切派生、指定模型输入和生成结果使用。署名、转载、发布等义务另行落实。 |
| `shotIds` | 可选。默认分配给当前组列出的必需缺口。只适合部分镜头时，在表单顶层列出这些镜号，不得加入其他组、已配图、可选或无需图的镜头。 |

矩形用左上角起算的整数像素 `[x,y,宽,高]`。仅接受单张静态 PNG 或 JPEG。按原始光栅核对，不自动旋转。未指定裁切时工具寻找能保留地标、符合各镜留白的最大等比例裁切，同尺寸优先靠近中心。不会放大原图。留白验证使用裁切后的像素坐标，只检查标注的几何关系，不能保证生成视频里的动态安全区。

## 写入新草稿

```sh
node --import tsx scripts/tools/scene-ipe.mts admit --root "$ROOT" --inventory "$DRAFT" --demand "$DEMAND" --candidate "$CANDIDATE" --review "$FORM"
```

- 返回的 `inventory` 是下一修订的私有草稿，形如 `inventory-ipe-v2.json`。工具在所有目标镜实际预检通过、其他镜选择不变后独占发布，不覆盖原库存。仍有别组缺口时 `ready` 为假。
- 原件、可撤销的单图授权和来源证据分别以 `ipe-source-`、`ipe-rights-`、`ipe-evidence-` 开头保存。来源证据含审校结果和候选来源，不能对外发布。许可撤销时应及时更新对应的本机授权记录。同一项目、原件和授权凭证编号只对应一份许可，续期或变更需登记新的有效依据和编号。后续预检、锁版及新模型提交会重读证据、许可和原件。已成功入库的原片按原回执处理。
- 用同一个新草稿重开分镜表，检查裁切、选用范围和必须保留的地标。完成[预检、锁版与交接](scene-board.md#导出草稿并交接)。入库不会自动交接或发起视频订单，已交接的项目不能再次入库。

| 提示 | 处理 |
|---|---|
| `IPE_DEMAND_CHANGED`、`IPE_REVIEW_MISMATCH` | 核对当前正式请求、缺口组与候选。不修改旧摘要强行继续。 |
| `IPE_ORIGIN_MISMATCH`、`SCENE_LOCATION_UNVERIFIED` | 核查实际来源和地点证据。实景缺少依据时补采。 |
| `SCENE_SAFE_AREA_MISSING`、`IPE_CROP_IMPOSSIBLE`、`IPE_CROP_REVIEW_REQUIRED` | 核查实际像素和留白标注，必要时指定合规裁切或按镜头分开补采。 |
| `IPE_STILL_REQUIRED` | 换用单张静态 PNG 或 JPEG 原件。拒绝动画、拼接的多幅图片或损坏的图像文件。 |
| `IPE_INVENTORY_CONFLICT`、`SCENE_REVISION_CONFLICT` | 另一操作可能已发布该修订。读取已保存草稿、复查 `needs`，保留原记录。 |
| `SCENE_IPE_EVIDENCE_CHANGED`、`SCENE_IPE_EVIDENCE_INVALID` | 停止使用该视图，回查来源、原图、许可与审校记录。 |

实现见[公共包导出](../packages/video-studio/src/index.ts)、[候选入库](../packages/video-studio/src/scene-ipe.ts)、[场景档案](../packages/video-studio/src/scene-archive.ts)和[离线回归](../scripts/tools/ipe-intake.test.ts)。
