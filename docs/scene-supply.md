# 场景缺图时如何补采

适用于已按[场景档案](scene-archive.md)初始化的 G6 私有目录。下列命令只读本机文件，不联网、不发单、不改库存或原有回执。目录变量 `ROOT` 是本次交接目录的规范绝对路径。镜号、空间和项目以该目录的 `request.json` 为准，保留初始化写入的 `requestSha256`。

## 从缺口定位到可用图

在 Edit 仓库根目录执行。使用预览面板导出的库存时，给下面三条命令追加同一项 `--inventory inventory-draft-v2.json`，将文件名改成实际草稿名。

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

## 比较同一正式请求的两次锁版

使用两个版本的锁版回执填写修订号和完整摘要。新版修订号须更大，两个版本均须可重验，旧授权已撤销时比较会停止。

```sh
node --import tsx scripts/tools/scene-supply.mts diff --root "$ROOT" \
  --revision "$OLD_REV" --sha256 "$OLD_SHA" --next-revision "$NEW_REV" --next-sha256 "$NEW_SHA"
```

`affected` 列出绑定、逐镜需求或缺图原因变化的镜号。`imageChanged` 仅反映派生图片字节变化。例如机位说明修订后图片可以相同，绑定仍需重新核验。比较不替换已交接版本，也不重投已有成功订单。

退出码 0 表示操作通过。2 表示计划仍有必需缺口或未分配镜头、精确搜索无可用图，或全库存检查存在被拒视图。1 表示参数、文件、项目、请求或版本校验失败。失败时按错误码查档案，保留原记录。
