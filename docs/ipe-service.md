# G6 等待期自动补图

适用于由本地操作者管理的 HappyWan 制作服务。已有清单锁版、未设置场景档案收件目录或未开启自动补图时，沿用原有流程。没有额外的 HTTP 开关或客户端路径字段。

## 开启一个任务

1. 在运行服务的账户下准备一个全新、仅本人可访问的真实绝对目录，权限设为 `0700`。一轮制作独占一个目录。在启动服务前设置 `HR_SCENE_ARCHIVE_INBOX` 指向它，并设置 `HR_SCENE_IPE_AUTO=1`。不要同时传入固定清单和摘要。服务需要同一份检出中的 `scripts/tools/scene-ipe.mts`、Node、tsx、curl 和 FFmpeg。后台子进程按 [Node 独立进程组](https://nodejs.org/download/release/latest-v24.x/docs/api/child_process.html#optionsdetached) 管理，支持 macOS 和 Linux。Windows 使用人工补图。
2. 等待审定的镜头在 G6 写出 `request.json`，按[场景供图](scene-supply.md)准备 `inventory.json`，明确必需镜头的空间、状态、机位和真实性。执行下列只读命令，记录本次请求、库存摘要和每组缺图编号。没有缺图时直接预览。
3. 只将可公开发送的检索词和允许处理的组写入批次。先在同一目录写入权限 `0600` 的临时文件，写完再一次性发布为 `ipe-batch.json`。不要直接打开该文件慢慢填写。服务在 G6 等待期间约每秒检查一次，最多接收一个批次。不要同时手动运行 `batch`。
4. 看到 `ipe-batch-result.json` 后运行 `status` 核对摘要和各条记录。按返回的 `inventory` 继续操作，自动复用时库存版本可能已更新。批次执行结束仍需按[场景图片制作](scene-ipe.md)核对候选、完成需要的生图调用、审查授权和预览锁版。只接受原 G6 请求对应的正式 `approved.json`。

在仓库根目录执行，`ROOT` 使用同一私有目录。

```sh
ROOT="$HR_SCENE_ARCHIVE_INBOX"
node --import tsx scripts/tools/scene-ipe.mts needs --root "$ROOT"
# 批次完成后
node --import tsx scripts/tools/scene-ipe.mts status --root "$ROOT"
```

## 批次示例

把示例中四段占位文本替换为本次 `needs` 的实际摘要或需求编号。示例第一组只找实景，第二组为虚构场景准备图像生成请求。若无需代理，移除 `proxy` 字段。

```json
{
  "schemaVersion": "workloom.scene-ipe-batch/v1",
  "requestSha256": "本次 requestSha256",
  "inventorySha256": "本次 inventorySha256",
  "inventory": "inventory.json",
  "proxy": "http://127.0.0.1:7890",
  "items": [
    {
      "demandId": "实景组 id",
      "mode": "search-only",
      "query": "滕王阁",
      "sources": ["commons"],
      "limit": 2
    },
    {
      "demandId": "虚构组 id",
      "mode": "generate",
      "instruction": "清晨窗边的茶室，保留右侧空白"
    }
  ]
}
```

- 每批 1 至 20 个不同的组。默认 `auto` 先尝试复用已审机位，随后可按明示的检索词联网。实景只能使用核准的真实照片，网络异常不能当作无命中。检索范围见[搜图说明](ipe-search.md)。
- `generate` 仅用于虚构空间。需要编辑原图时按[场景图片制作](scene-ipe.md)提供获准的 `references`，例如 `["ipe-ref-base.json"]`。批次不会传入付费模型参数。只有当 `ipe-item-<demandId>.json` 返回 `invoke-imagegen` 且 `invoke=true`，才由当前 Codex 会话按技能调用并回填。已领取的任务查原输出，不能重复调用。
- 服务从模块路径定位同一仓库的固定脚本，子进程环境仅保留 `PATH` 和可选 `WL_FFMPEG`。不继承服务密钥、系统代理或 Node 注入参数。需要代理时只允许批次内显式指定本机 HTTP 代理。公开检索词、生成描述和参考图必须先经操作者核对。

## 运行回执与退出

| 私有记录 | 含义与处理 |
| --- | --- |
| `ipe-service-start.json` | 记录请求、批次原始字节的 SHA-256，独占创建，不代表有图。 |
| `ipe-batch-claim.json` | 批次已被领取。已有启动、领取、失败或结果记录时服务不再发起。 |
| `ipe-batch-result.json` | 每个需求的结果指向独立文件。查各组状态，未通过的组仍保留缺口。 |
| `ipe-service-failed.json` | 只保存固定错误码。检查本地脚本与运行环境、请求和批次是否被改动、子进程退出或缺失回执。保留原记录，人工处理缺口，禁止删除领取记录后重发。 |

等待期沿用原服务心跳和截止时间。人工审批到达、原任务撤销、等待超时、请求或批次变化时，服务会终止运行中的子进程组。已发出的网络请求无法撤回，已经写下的候选和回执继续保留。自动补图失败不会替操作者批准场景，也不会取消人工交接的机会。下次制作不设置 `HR_SCENE_IPE_AUTO` 即关闭此功能。

若 G6 在批次回执写完后、子进程退出前结束，服务仍终止进程组，并核对启动记录、领取记录、请求、批次、逐项摘要及首末库存。完整回执保留原状态，未写完时记录 `IPE_SERVICE_STOPPED`，已发布但核验失败时记录 `IPE_SERVICE_RESULT_INVALID`。G6 的取消、超时及人工审批结果独立生效。
