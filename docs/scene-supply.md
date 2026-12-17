# 场景缺图时如何补采

适用于已按[场景档案](scene-archive.md)初始化的 G6 私有目录。本文的 `scene-supply` 命令只读本机文件，不联网、不发单、不改库存或原有回执。目录变量 `ROOT` 是本次交接目录的规范绝对路径。镜号、空间和项目以该目录的 `request.json` 为准，保留初始化写入的 `requestSha256`。

## 从缺口定位到可用图

在 Edit 仓库根目录执行。使用预览面板或 IPE 导出的库存时，给下面三条命令追加同一项 `--inventory inventory-draft-v2.json`，将文件名改成实际草稿名。

```sh
node --import tsx scripts/tools/scene-supply.mts plan --root "$ROOT"
node --import tsx scripts/tools/scene-supply.mts search --root "$ROOT" --space river --state dawn --camera east
node --import tsx scripts/tools/scene-supply.mts check --root "$ROOT"
```

1. 先看 `plan` 的 `unassigned`，为这些镜号明确是否需要图。再看 `groups` 中按空间、状态、机位和项目画幅归组的结果。`selected` 将每张视图对应到镜号，`missing` 只列必需图缺口，`requirements` 保留每镜指定视图与标题留白。可选缺图单列为 `optionalSkipped`。逐镜拒绝原因见 `shots`。
2. 用 `search` 按精确的空间、状态和机位查本项目库存。需要引入已有项目媒资时，先按[项目媒资导入](scene-archive.md#复用本项目的媒资)登记。返回 `candidates` 的图片已通过单图许可、来源和裁切核查。另用 `check` 可查未选中图在内的整个库存，拒绝项见 `rejected`。两者均不代替逐镜留白与指定视图检查。
3. 处理缺口后再次运行 `plan`，再用[场景图预览](scene-board.md)核对实际裁切。以最新预检摘要按档案操作锁版。锁版前会重验图片和许可。

| 分组动作 | 下一步 |
|---|---|
| `stop` | 必需镜已满足，保留现有选择。仅有可选缺口时无需为凑数补图。 |
| `define-state` | 为该地点登记时段、光线、真实性与状态编号。 |
| `obtain-verified-photo` | 先看是否可修复授权或裁切。确需补采时按镜号采集该机位实景和地点证据。不得用生成图替代。 |
| `obtain-fictional-view` | 优先修复现有文件或从获准库存补入。需要另行制作时可参考 `fictionalPrompt`。 |

`fictionalPrompt` 只在明确为虚构且缺必需图时提供。文本保留设定、机位、画幅、标题留白和同机位的保护区域。成图留白与原图保护区域的坐标系不同。须按实际尺寸和机位核对，不能据文字保证像素位置。该文本可能包含项目私有设定，使用前要核对外发权限、费用、素材授权和内容。工具不提供生成权限。新图仍需登记为生成来源，通过许可和逐镜检查。

## 缺图时接入 IPE

场景档案的 `plan` 报告包含 `ipe`。它和原有 `groups` 使用同一项目请求、库存草稿和预检结果。可对照 `requestSha256`、`inventorySha256` 与 `selectionSha256`。即使退出码为 2，仍能从报告读到待补镜头。没有缺口时 `ipe.demands` 为空。

- `ipe.actions` 列出还需指定用途的镜号。`ipe.demands` 按空间、状态、机位列出需要图片的组。先核对每组的 `shotIds`、`truth` 和 `requirements`。真实性为 `unknown` 时先定义状态。
- `ipe.entrypoint` 和 `ipe.command` 指向查看同一批需求的入口。`ipe.inventory` 是本次读取的库存文件名。查看计划、列出需求均为本地只读操作，系统不会因为读取计划而自动检索或生成图片。
- 接入 Edit 的受信服务可从 `@hyperreality/video-studio` 调用 `inspectIpeInventory({ root, inventory })` 获得 `report` 和 `ipe`，或用 `listIpeDemands` 只读需求。对指定候选使用 `ingestIpeCandidate`，对已核准的同项目视图使用 `reuseIpeCandidate`。后两者写入新草稿，须遵守[入库范围和授权要求](ipe-intake.md)。私有目录和审校记录由宿主控制。

本地没有合适的图片时，按 [IPE 搜图与生图](scene-ipe.md)的流程处理。先用 `scene-ipe` 的 `needs` 操作和同一库存版本读取必需缺口。只有明确为虚构的空间才可生成。互联网检索用经许可的公开描述，勿发送私有脚本、人物信息或完整项目档案。

- 同项目的 IPE 视图要明确指派给具体镜号。`scene-supply search` 仅检查单图，找到获准候选并不表示已分配。`needs` 的 `reusableViewIds` 表示在所列镜头上复核过的同机位视图，IPE 复用后返回新库存。
- 搜到或生成的图片仍是待核候选。完成[来源及许可核验](ipe-intake.md)后，以入库返回的 `inventory` 作为各条命令的 `--inventory`，重新检查缺口和实际裁切。入库不自动交接，也不会改变已锁定的版本。

## 比较同一正式请求的两次锁版

使用两个版本的锁版回执填写修订号和完整摘要。新版修订号须更大，两个版本均须可重验，旧授权已撤销时比较会停止。

```sh
node --import tsx scripts/tools/scene-supply.mts diff --root "$ROOT" \
  --revision "$OLD_REV" --sha256 "$OLD_SHA" --next-revision "$NEW_REV" --next-sha256 "$NEW_SHA"
```

`affected` 列出绑定、逐镜需求或缺图原因变化的镜号。`imageChanged` 仅反映派生图片字节变化。例如机位说明修订后图片可以相同，绑定仍需重新核验。比较不替换已交接版本，也不重投已有成功订单。

退出码 0 表示操作通过。2 表示计划仍有必需缺口或未分配镜头、精确搜索无可用图，或全库存检查存在被拒视图。1 表示参数、文件、项目、请求或版本校验失败。失败时按错误码查档案，保留原记录。
