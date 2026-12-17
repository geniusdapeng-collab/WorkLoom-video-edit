# 用阿里云百炼为虚构场景补图

这条路径适用于有制作授权、需要补充**虚构空景**的 Edit 操作员。目标是给一组共用空间、时段和机位的镜头提供一张待核候选图。真实地点须另找有地点依据的照片。生成、入库和发布分别核验。

在 [IPE 命令行](../scripts/tools/scene-ipe.mts)中显式选择 `--provider aliyun`。先取得本机报价，核对任务和预占，再用同一组参数提交一次。不要在业务代码中单独调用付费传输函数。

## 1. 准备工作区和预算

1. 按[场景档案](scene-archive.md)准备本次 G6 私有目录和库存。在仓库根目录运行以下示例。设置 `ROOT` 为仓外私有目录的规范绝对路径，`DRAFT` 初次为 `inventory.json`。后续使用最新草稿。安装仓库既有依赖和本机 FFmpeg。
2. 运行 `needs`，记录 `requestSha256`。从 `demands` 中选取 `truth` 为 `fictional` 的一组，将其 `id` 作为 `DEMAND`。先检查可复用的现有视图。正式请求、空间、机位或镜头要求变化后，重新核对该组。
3. 从[北京业务空间](https://help.aliyun.com/zh/model-studio/obtain-the-app-id-and-workspace-id)取得真实 Workspace ID。使用同一北京业务空间的百炼 API Key。在受信制作子进程中注入 `IPE_ALIYUN_WORKSPACE_ID` 和 `IPE_ALIYUN_API_KEY`。未设置时对应读取 `DASHSCOPE_WORKSPACE_ID` 和 `DASHSCOPE_API_KEY`。确保两者属于同一空间。不要将密钥写到命令、预算文件、参考图许可、仓库或日志。报价只需要空间 ID。
4. 由制作宿主根据真实授权和任务总账在 `ROOT` 内准备 `ipe-budget.json`。已有任务继续使用原目录、预算和账本。该文件本身不能授予消费权限。

```sh
node --import tsx scripts/tools/scene-ipe.mts needs --root "$ROOT" --inventory "$DRAFT"
node --import tsx scripts/tools/scene-ipe.mts ledger --root "$ROOT"
```

| 预算字段 | 如何核对 |
|---|---|
| `requestSha256` | 本次 `needs` 的正式 G6 请求摘要，与单图报价中的请求摘要用途不同 |
| `taskTotalFen` | 任务总限额，单位为人民币分。宿主上限 3000 分，实际授权更低时从低 |
| `otherReservedFen` | 其他环节已用、预占、结果未明以及为后续制作保留的总额 |
| `maxFen` | 给本任务阿里云生图划出的金额上限。与其他环节合计不得超过任务总限额 |
| `maxImages` | 正整数，最多 100 张，同时受金额限制 |
| `expiresAt`、`evidenceId` | 有时区的有效截止时间与可追溯的授权记录编号 |

金额均使用非负整数。已预占后禁止另建目录、改预算或删除占款记录来追加次数。其他收费项目由任务总账同步约束，确保不会重复使用已划出的额度。

## 2. 选择模型和输入

按[阿里云百炼模型价格](https://help.aliyun.com/zh/model-studio/model-pricing)华北 2（北京）千问图像 2.1 的输出单价，适配器按下表预占。核对日期为 2026-12-18。每次固定一张输出，不提前扣减可能的免费额度。正式启用前核对实时价格，若价格变化，先更新并验证报价及账本校验。

| 模型 | 每次预占 | 示例 |
|---|---:|---|
| `qwen-image-2.1-turbo`，阿里云路径默认 | 10 分 | 4 张共预占 40 分 |
| `qwen-image-2.1-pro` | 25 分 | 4 张共预占 100 分 |

这是本地限额核算。供应商最终扣费以[百炼账单与用量](https://help.aliyun.com/zh/model-studio/bill-query-and-cost-management)为准。

### 文生图

以下命令仅报价。在虚构空间已有描述上补充不含私人信息的绘制要求。可选 `--seed` 的整数范围为 0 至 2147483647。固定种子仍需检查实际结果。

```sh
node --import tsx scripts/tools/scene-ipe.mts generate --root "$ROOT" --inventory "$DRAFT" \
  --provider aliyun --demand "$DEMAND" --instruction "晨雾从江心散开，保留左侧石桥" --seed 42
```

### 单图编辑和多图参考

每张原图须具备派生及发送给该供应商的授权。将获准原图与对应的许可文件放在同一私有目录内。许可文件逐张命名，例如 `ipe-ref-base.json` 和 `ipe-ref-light.json`。下面的占位值不能用于发单。

```json
{
  "requestSha256": "本次G6请求摘要",
  "demandId": "本次缺图组编号",
  "provider": "aliyun",
  "file": "base.png",
  "sha256": "本张原图的SHA-256",
  "permission": "derive-and-send",
  "evidenceId": "真实授权记录编号",
  "expiresAt": "真实授权截止时间，含时区"
}
```

用 `scene-archive.mts fingerprint` 获取文件摘要。单图编辑只传第一个 `--ref`。多图编辑按输入顺序重复传入，首张是底图，后续图用于风格、材质等参考。每张图都将发送到北京百炼，发送前需确认图片、内嵌元数据和提示词可以对外提供。

```sh
node --import tsx scripts/tools/scene-archive.mts fingerprint --root "$ROOT" --file base.png

node --import tsx scripts/tools/scene-ipe.mts generate --root "$ROOT" --inventory "$DRAFT" \
  --provider aliyun --demand "$DEMAND" --ref ipe-ref-base.json \
  --instruction "保持石桥位置，将晴午改成晨雾"

node --import tsx scripts/tools/scene-ipe.mts generate --root "$ROOT" --inventory "$DRAFT" \
  --provider aliyun --demand "$DEMAND" --model qwen-image-2.1-pro \
  --ref ipe-ref-base.json --ref ipe-ref-light.json \
  --instruction "保留图一机位和桥身结构，只参考图二的晨光色调"
```

- [千问图像生成与编辑 API](https://help.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference)支持文生图和 1 至 10 图编辑。Edit 只接收本地静态 PNG 或 JPEG，不接收外部图片地址。每张最多 10,000,000 字节、4000 万像素、单边 8000 像素，长短边比最多 10。宿主拒绝重复原图和过期许可。
- 默认输出横版 16:9 为 1536 × 864，竖版 9:16 为 864 × 1536，方形为 1024 × 1024。4:3 与 3:4 分别为 1280 × 960 和 960 × 1280。工具按精确画幅计算尺寸，可为标题留白增加请求尺寸。输出面积在 512² 到 2048² 像素间，长短边比最多 8。为满足档案裁切要求，短边至少 240 像素。若无法容纳全部指定矩形，停止报价。留白区域是否真的干净须在原图上检查。
- 报价核验输入图的摘要、格式、单帧解码和顺序。修改图片、排序、文字、种子、模型或工作区会改变请求，不能沿用旧报价。

## 3. 核对并提交一次

查看 `status` 是否为 `quote`，核对 `jobId`、`quote.model`、`quote.width`、`quote.height`、`quote.costFen`、`quote.referenceSha256` 和剩余额度。将其 `confirmation` 作为 `CONFIRM`。若已完成则直接回读候选。

**下一条命令会尝试付费提交。** 仅在已有授权且完成本次预算核验后执行。此处对应上面的文生图报价。单图与多图沿用各自报价命令的原参数和参考图顺序，只追加 `--confirm "$CONFIRM"`。确认摘要用于验证请求未变，不能扩大授权范围。

```sh
node --import tsx scripts/tools/scene-ipe.mts generate --root "$ROOT" --inventory "$DRAFT" \
  --provider aliyun --demand "$DEMAND" --instruction "晨雾从江心散开，保留左侧石桥" --seed 42 \
  --confirm "$CONFIRM"
```

成功后取返回的候选 `id`，按[候选核查与入库](ipe-intake.md)执行 `review` 和 `admit`。检查图片内容、机位、地标位置、留白、人物、水印和使用权。保留 `origin=generated` 和 `locationVerified=false`。不能把编辑结果当作真实地点证据。

## 4. 查账和异常恢复

[生图宿主](../scripts/tools/lib/ipe-generate.mts)先独占写入预占记录，再调用[阿里云适配器](../scripts/tools/lib/ipe-aliyun.mts)。适配器只向北京业务空间的 HTTPS 兼容接口发送一次 POST，网络等待上限 180 秒，禁用跳转和自动重发。根据[官方请求和响应参数](https://help.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference)，请求指定 `n=1`、`response_format=b64_json`、`prompt_extend=false`、`watermark=false`。返回图片随 JSON 传输，不另取临时链接。

成功回执核对 HTTP 头 `x-request-id`、时间、`usage.image_count`、宽高、PNG 字节、各数据块的校验和以及实际解码结果。图片上限为 25 MiB。交给后续流程的记录仅含模型、报价、尺寸、请求号、摘要等信息，不包含工作空间明文、API Key、完整提示词或图片数据。

HTTP 拒绝响应最多读 32 KiB，只显示状态码和预设类别。例如 `IPE_ALIYUN_HTTP_403_ACCESS_DENIED` 提示核查模型权限，`IPE_ALIYUN_HTTP_429_RATE_LIMIT` 提示核查速率限制。未识别或无法读取的正文标为 `UNKNOWN` 或 `UNREADABLE`。工具不会转发拒绝原文。参见[百炼错误码](https://help.aliyun.com/zh/model-studio/error-code)。状态码不能代替供应商账单或无扣费证明。

| 提示或状态 | 处理 |
|---|---|
| `IPE_ALIYUN_REFERENCE`、`IPE_ALIYUN_DECODER` | 核查本地原图、尺寸和 FFmpeg 解码环境。先查账本再判断是否已提交 |
| `IPE_ALIYUN_SIZE`、`IPE_ALIYUN_SAFE_RECT` | 核查精确画幅、各镜留白坐标及面积限制 |
| `IPE_UNRESOLVED_CHARGE`、`IPE_ALIYUN_TIMEOUT`、`IPE_ALIYUN_NETWORK`、`IPE_ALIYUN_HTTP` | 保留预占和所有原件，用原工作区、请求号及时间查供应商记录，不重发 |
| `IPE_ALIYUN_CAPTURE`、`IPE_ALIYUN_RECEIPT`、`IPE_ALIYUN_DIMENSIONS`、`IPE_ALIYUN_OUTPUT` | 查私有回执、文件摘要、尺寸和实际原图。保持占款，禁止用手改回执放行 |
| `review-required` | 已取得候选，进入内容与授权核查 |

收到同源 HTTP 200 且响应完整、未超限时，宿主可在解析前把原响应与元数据留在私有目录的 `ipe-wire-<jobId>.bin` 与同名 JSON。原响应可能包含图片及敏感字段，不得上传仓库或复制进日志。原始响应完整时用 `pnpm scene:ipe recover --root "$ROOT" --inventory "$DRAFT" --demand "$DEMAND" --provider aliyun --job "$JOB"`，附上原模型、种子、说明和参考图参数，只提供原工作空间标识。该命令按原预占核对请求与响应摘要，无需 API Key，不触发新订单。网络超时、断电后缺少响应、回执不完整时冻结新提交。明确 HTTP 拒绝也保留原组的全额预占及次数，禁止重投同组。独立获准的其他组仍须核对同一账本与剩余额度。只有可信原件、元数据和预占记录一致时，维护人员才可用 `replayAliyunResponse(input, capture)` 离线重新解析。函数核对请求摘要并执行相同的回执校验，不联网，不自行核销。原始回执缺失或证据冲突时回到供应商对账。

运行[离线适配器测试](../scripts/tools/ipe-aliyun.test.ts)可核验模拟返回、限额、并发、异常回执和本机图像解码，无需凭据。

```sh
pnpm exec vitest run scripts/tools/ipe-aliyun.test.ts
```
