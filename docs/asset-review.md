# 将本地成果送交团队审核

受信操作员可以把[数字资产中心](asset-workshop.md)的指定视图提交为团队 Assets 的一份待核草稿。此功能默认关闭。它使用独立终端和专用编辑账号，只能显式执行。建档、制作、预览、平台查询、取图和补件都不会触发上传。工作台、模型、客户输入和普通取件进程均不得持有送审密钥。

## 一、选图并离线预览

须已有本地审核版本。设置 EDIT_ASSET_WORKSHOP_ROOT、EDIT_ASSET_TENANT_ID、EDIT_ASSET_WORKSPACE_ID 和 EDIT_ASSET_PROJECT_ID，使用当前租户、工作区和项目。准备好以下受信配置，预览无需任何令牌。

- ASSETS_REVIEW_URL 为团队服务根地址，仅允许 HTTPS 或本机回环 HTTP。禁止重定向。
- ASSETS_REVIEW_PUBLIC_KEY 为独立核实的平台公钥，32 字节小写十六进制。
- ASSETS_REVIEW_ACTOR 和 ASSETS_REVIEW_CONSUMER 为专用操作员和应用名。与取件端分离。平台身份必须恰好是 editor，租户和工作区相同，用途列表仅含 edit.reference。请由平台管理员独立配置。该角色在平台可能另有编辑权限，必须隔离保管。

将以下示例中的编号换成本次版本。请求只接受这六个字段。

```json
{
  "source": "local",
  "kind": "product",
  "assetId": "kettle",
  "revisionId": "50eb6df83affbf0ca7fb09ab264211a5ea40eb65f61091bcf9e52fab47e46630",
  "purpose": "edit.reference",
  "views": ["front", "back"]
}
```

执行 `pnpm asset:review preview --input selection.json`。本地生成 previewHash 与相对于私库根目录的 localDirectory。请打开其中的 preview.json 和按 copies 顺序编号的 01.png、02.png 等文件，逐张核对画面、用途、服务地址、身份、版本与摘要。预览只写入本地受限目录，不联系团队。不同的选图和目的地址须分别预览、授权。

- 可选人物 character、商品 product 和场景 scene，每次一个当前有效版本。只取本项目可用的指定视图。版本被替换、过期、停用或所选视图暂停都会阻断。支持 front、side、back、threeQuarter、closeup、label、detail、wide、reverse、rear、top、action、left、right、packaging、interior、exterior、day、night。至少一项，去重前发现重复即拒绝，按角色名排序。合计上限为 8000 万像素，原件与副本各限 96 MiB，单图限 1200 万像素、25 MiB。
- 每张图重编码为静态 PNG，去除原文件元数据并清零完全透明处的 RGB。该步骤不会遮挡可见的人脸、铭牌、文字或其他私密内容。必须先核实肖像、作品及共享权限，并检查背景。无法授权时停止。禁止将平台临时取件、个人私库、生产文件或缺少共享许可的任何内容送出。程序拒绝平台来源，也会检查本工作区既有平台绑定与原图、副本、直接父图的摘要重合。该检查无法识别所有改图或其他库的来源。
- 平台只收到所选 PNG、视图代号及必要的上传信息。实拍使用 photo，其余来源保守标为 illustration，团队核实前不得作为实拍证据。草稿名为 Edit、档案类型与摘要前 16 位的组合，正文只有 pending、用途及视图引用。原本地名称、档案号、项目号、证言、说明、脚本和审批记录不会写进平台草稿。

## 二、独立授权并提交

共享权限由外部授权人核实后签发，工具不持有签名私钥。工作区本地发版、本人出镜、平台读取和生产授权均不代替此许可。未建立授权流程时仅可离线预览。

签发规范为 JSON 封套，且只含 payload、signature。payload 精确包含下表字段。签发人应核实预览中的目标地址、受众及每份 PNG 摘要，独立复算 previewHash。复算对象为 preview.json 去掉 previewHash、draftName 和 localDirectory 后的对象。摘要函数为 [digest](../packages/video-studio/src/asset-workshop-store.ts)，递归按键名排序，保留数组顺序，经紧凑 JSON 的 UTF-8 编码计算 SHA-256。签名消息为 payload 的同算法摘要的小写十六进制文本，使用 Ed25519，signature 写成 128 位小写十六进制。

| 字段 | 内容 |
| --- | --- |
| schemaVersion | workloom.asset-share-permit/v1 |
| grantId、issuer | 许可编号和签发人，签发人不得为本次编辑身份 |
| action、purpose | 固定为 create-review-draft 和 edit.reference |
| previewHash | 核验后的完整预览摘要 |
| editorTokenSha256 | 本次专用编辑令牌原文的 SHA-256 小写十六进制。令牌仅由受信密钥保管端提供 |
| issuedAt、expiresAt | UTC 时间，以 Z 结束，可带 1 至 6 位小数秒。生效后、到期前有效 |

通过专用进程注入 EDIT_ASSET_SHARE_PUBLIC_KEY（独立签发公钥，32 字节小写十六进制）、EDIT_ASSET_SHARE_PERMIT（私有许可文件的绝对路径，权限 0600）和 ASSETS_REVIEW_TOKEN（专用编辑令牌）。禁止写入请求、仓库、命令行或日志。确认这一次外发后执行以下命令，将 HASH 替换为完整摘要。

```sh
pnpm asset:review submit --input selection.json --confirm HASH
```

每个请求前复核本地状态与签名许可，每次写入前核对平台身份。成功后读回媒体与平台草稿，核对原件摘要、归属、内容、缺项和未发布状态。私有目录中的 receipt.json 记录本地版本、目标、上传、媒体、草稿、内容摘要及许可摘要的对应关系。平台人员仍须独立补证、审核、发布和授权。任何后续团队版本都要另行解析和选择。送审不会自动换版、改镜头、启动渲染或收费工序。

## 三、断线与撤回

- submission.json 在首个请求前独占写入。出现 REVIEW_PENDING、连接中断或响应不明时，先查原请求。可能已有部分图片或草稿到达，不能当作未发送。授权仍有效且需要继续原操作时，执行 `pnpm asset:review resume --input selection.json --confirm HASH`。未有回执时会沿用原许可和各步骤原幂等键继续，可能完成先前未送达的上传。已有回执时只读回核验。禁止删除记录、换工作区、换许可或改选图以重试原请求。
- 遇到 REVIEW_AUDIENCE_DENIED、REVIEW_PERMIT_EXPIRED、REVIEW_PREVIEW_CHANGED、REVIEW_DRAFT_MISMATCH 或平台拒绝时停止写入，联系权限方或平台审核人员按原摘要与请求号查证。平台幂等键采用 edit.review.HASH 加 .open.序号、.complete.序号 或 .draft，序号从零起。先前的有效回执不会被覆盖。
- 已送达的副本不会因本地暂停、令牌撤销或退出接入自动消失。需要撤回时在团队平台另行处理并核实。关闭入口可移除专用进程配置并停用编辑身份，保留原始许可、预览、回执与待查记录。
