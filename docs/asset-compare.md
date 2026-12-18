# 一次查本地档案和团队素材

适用于有权操作工作区的本机制作人员。比如同一款手冲壶刚换了包装，需要对照本地已审版和团队可见版的正面图。对照结果只列出处、名称、版本和图片摘要。即使两边同名、摘要相同，也分开显示。此操作不会选版、绑定镜头、领取图片或登记采用。

## 先查本地

按照[数字资产中心](asset-workshop.md)设置本机私有目录 `EDIT_ASSET_WORKSHOP_ROOT`、租户 `EDIT_ASSET_TENANT_ID` 和工作区 `EDIT_ASSET_WORKSPACE_ID`。用 `EDIT_ASSET_PROJECT_ID` 固定本次项目。若受信终端未固定项目，则按请求中的项目查询。已固定时，空值或项目不匹配都会阻断查询。

将以下内容存为 UTF-8 普通文件 `request.json`，不超过 64 KiB，文件本身不能是符号链接。在 Edit 根目录执行 `pnpm asset:compare --input request.json`。

```json
{
  "projectId": "film",
  "purpose": "edit.reference",
  "kind": "product",
  "truth": "factual",
  "view": "front",
  "fields": { "skuId": "K35", "packId": "蓝盒" },
  "includeTeam": false
}
```

省略 `includeTeam` 或填写布尔值 `false` 都只查本地，即使终端配置了团队账号也不会访问团队服务。其余字段必填。用途固定为 `edit.reference`，真实性可选 `factual` 或 `creative`。每次查一个视图，`three-quarter` 统一记作 `threeQuarter`。本地只列当前项目可见、有效、未暂停且含该视图的已发布版本。缺图不会自动改查其他视图或旧版。

| 类型 | fields 中可用的条件 |
| --- | --- |
| character 人物 | roleId、lookId、setId |
| product 商品 | skuId、packId、variantId |
| scene 场景 | spaceId、stateId、viewId |

至少给一个条件。所有指定字段都须匹配。要精确到包装时同时给型号和包装。值为 1–250 个字符的字符串，不能带首尾空白、控制符、斜杠或反斜杠。请求不接受自由搜索文本、文件、其他字段、服务地址或账号。只填有权查询的标识，不要把剧本、私人资料或凭据写入字段。

## 本次同时查团队

在[受信进程配置团队服务](asset-workshop.md#可选团队资产)后，将本次输入中的 `includeTeam` 改成布尔值 `true`。请求使用同一项目、用途、类型、真实性、视图及明确填写的条件。客户端先核验应用身份，再按类型和视图检索，针对平台可见候选核验版本和字段权限。只查询团队服务自己的候选，绝不将本地结果作为团队查询参数。本地档案名、图像、摘要、审核备注、版本号和其他未填写的档案字段都不会随请求发出。

两边各自执行原有来源限制。本地商品的有据厂商目录图可以标为事实资料，团队的事实查询要求实拍图。字段无权访问的团队候选不会展示。每次只核对团队服务返回的最多 20 项，`bounded: true` 表示可能还有其他候选。空列表仅表示本次未找到可展示的匹配项。

## 看结果

命令的标准输出每行是一个 JSON 对象。每行包含 `event`、本地列表 `local` 和团队状态 `team`。只查本地或缺团队配置时直接给出 `complete`。请求团队且配置齐备时先输出 `local`，再发起团队查询。3 秒后仍在等待时追加一次 `waiting`。最终的 `complete` 保留同一次本地查询的结果。等待提示不会取消查询或触发重试。

| team.status | 含义与处理 |
| --- | --- |
| disabled | 本次只查本地 |
| unconfigured | 请求了团队来源，但配置不全。未向团队发请求 |
| pending | 团队查询仍在进行，当前可查看本地结果 |
| ready | 团队可见结果在 team.items 中，按来源分别查看 |
| error | 团队查询失败。检查 team.code，保留本地结果，不自动改用任何版本 |

退出码 0 表示请求范围查询成功。退出码 2 时本地结果仍有效，团队来源未配置或失败。常见错误包括连接中断 `ASSET_SUPPLY_UNAVAILABLE`、超时 `ASSET_SUPPLY_TIMEOUT`、请求遭拒 `ASSET_SUPPLY_HTTP_403` 和身份不符 `ASSET_SUPPLY_AUDIENCE`。输入、本地配置或本地存储出错时退出码为 1，错误码写入标准错误流，团队查询不会启动。

每个候选都带有 `source`、`assetId`、`revisionId`、`name`、`view` 和 `sha256`。先核实来源、版号和用途，再按[分镜锁定流程](asset-workshop.md#从分镜到锁定)显式选择来源和版本。查询结果本身不授予使用权限。团队素材仍只限获准的本地内部用途。
