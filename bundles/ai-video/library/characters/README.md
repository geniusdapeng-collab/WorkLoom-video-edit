# 内置角色档案库

**Edit 系统默认人物为 1 号李大鹏（Genius，`li-dapeng`）。** 本人授权人设和定妆照用于任何主题的短片。需要人物且未指定人选时，系统读取 [`registry.json`](registry.json) 的 `defaultModel`。

| 当前编号 | 人物与身份 | 档案路径 | 定妆照 |
|---|---|---|---|
| 1（默认） | 李大鹏 `li-dapeng`，Genius，本人提供的定妆图 | [`model-04-li-dapeng/profile.json`](model-04-li-dapeng/profile.json) | [科技 CEO 风十四张](model-04-li-dapeng/portraits/v2) |
| 2 | 陈卓 `chen-zhuo`；原旗袍人物，授权真人历史档案 | [`model-01-chen-zhuo/profile.json`](model-01-chen-zhuo/profile.json) | `model-01-chen-zhuo/portraits/v3/*.png`，8角度 |
| 3 | 林予安 `lin-yu-an`；原2号原创虚构AI | [`model-02-lin-yu-an/profile.json`](model-02-lin-yu-an/profile.json) | `model-02-lin-yu-an/portraits/v1/*.jpg`，8角度 |
| 4 | 李英子 `young-rider-01`，原创虚构 AI | [`model-01-young-rider/profile.json`](model-01-young-rider/profile.json) | `model-01-young-rider/portraits/v2/*.png`（唯一版本），8 角度 |

编号以 `registry.json#models[].ordinal` 和档案的 `ordinal` 为准。四个目录均保留历史前缀。已有项目继续按原 ID、版本和路径绑定。

## 李大鹏的定妆图

可用李大鹏、Genius、`li-dapeng` 或「1号模特」点名。本人指定仅保留科技 CEO 风 v2，绑定 w2 深炭灰圆领针织衫、黑色牛仔裤和白色低帮鞋。表演可参考[人物小传](../../../../docs/li-dapeng.md)，按当前主题选择细节。提交真人参考图仍须遵守[任务授权流程](../../../../docs/video-task-authorization.md)，本人声音与对外发布另需授权。

| 用途 | [角度及顺序](model-04-li-dapeng/portrait-sets/v2.json) |
|---|---|
| 身形与面部 | `front`、`threeQuarter`、`closeup`、`side` |
| 补充斜侧面和左右侧脸 | `threeQuarterLeft`、`sideLeft`、`sideRight` |
| 微笑、说话、大笑 | `smile`、`speaking`、`laughing` |
| 专用动作，通用出镜不选用 | `thinking`、`seated`、`presenting`、`laptop` |

前三行构成 HappyWan 出镜的有序十图，空镜不传图。[来源清单](model-04-li-dapeng/provenance/v2.json)记录源 PNG 与入库 JPEG 摘要，保留原始尺寸。显式选择 v1 或 w1 会失败。

## 李英子的生成证据

本轮实际共11次纯文字POST，最终选用8张，另3张背面候选因服装/姿态不合要求未选；未选原图与原始来源在任务私有staging原样保留，输出SHA与排除记录见v2来源，不能把选中8张说成总共只生成8次。

李英子当前逻辑v2选用真实Seedream八次独立纯文字请求的原始输出，无真人照片、旧角色图、正面主图或其它图片输入。八张2K PNG原字节保留，当前供应商model、created、实际返回的安全trace、请求及输出SHA见`model-01-young-rider/provenance/v2.json`；原始dispatch/来源收据位于其`provenance/v2/`。具体模型ID取实际响应，不把本地ID当provider task_id；未返回的task_id/seed不填造。

`profile.json`的身份、persona、成年虚构设定和w1造型不变；`portrait-sets/v2.json`为精确相对文件路径。旧imagegen V1的八张PNG、版本文件、provenance、审批记录与profile条目已按产品所有者要求彻底删除，显式pin V1不再可读取，也不会回落到旧图。V2是唯一保留版本。

八角度为front / threeQuarter / closeup / side / back / actionPose / emotionCloseup / handDetail。所有图片没有重编码、缩放、裁切、修脸或换背景。采用可移植旧兼容结构，runtime scope仍是`legacy-current-bytes-only`；SHA完整性由bundle索引保护。视觉连续性审阅不等于生物识别或人工门审批；watermark=true仅为真实请求事实，隐式水印未验证。

## 选角与使用

1. 显式写 `character` / `characters` / `cast` 或角色引用时，先解析指定身份。
2. 姓名和别名按角色清单解析。需要人物且未指定人选时选用李大鹏。
3. 明确无人、产品或环境空镜不应从库中补入人物；指定但未建档的身份不得用默认模特顶替。

```json
{ "shotId": "S01", "character": "li-dapeng", "portraitVersion": 2, "wardrobeId": "w2" }
```

指定其他角色时，将 `character` 设为 `chen-zhuo`、`lin-yu-an` 或 `young-rider-01`，并改用相应档案的版本和服装。

## 完整性与维护

`registry.json`、四名在册角色的档案与定妆照、李大鹏的来源清单以及 AI 角色的生成证据均登记在 `bundles/ai-video/bundle.json#workloom.provides.library`。李英子只登记V2版本与V2逐请求来源。修改在册文件须在同一提交重算相应资产SHA和清单摘要；稳定包另需合法签名。新增运行期 `gates.jsonl` / `reviews/*.json` 不自动进入索引；已明确纳入 `provides.library` 的账本和审阅记录仍按对应资产SHA保护。README不入索引。

新增角色时新增独立目录、档案与不可变版本，在registry追加唯一编号；换默认时显式改 `defaultModel`，并将默认角色编号设为1，同步其它当前编号与文档。不得覆盖旧身份或旧图片。

验证：`node scripts/verify-builtin-character-assets.mjs`；`pnpm vitest run packages/video-studio/src/builtin-character-library.test.ts`。正式装载还会经过 `loadVerifiedBundleManifest` 的逐资产SHA校验。

真人肖像仍按平台授权通道使用。陈卓历史档案不代表李英子是真人数字化身，虚构AI授权状态也不能替代真人授权。

入口：[`docs/character-registry.md`](../../../../docs/character-registry.md) · [`character-archive.ts`](../../../../packages/video-studio/src/character-archive.ts) · [`portrait-binding.ts`](../../../../packages/video-studio/src/portrait-binding.ts)。
