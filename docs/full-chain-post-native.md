# 在 Edit 中保留 480p 原片画布

适用于已取得授权服务的真实原片，需要在本机按原顺序输出单母版的项目。入口为 [full-chain-film.mts](../scripts/tools/full-chain-film.mts) 的独立命令行。固定 Film 工位、云端生成、自动接续和其他交付分辨率沿用原有规则。

## 开始前

保留同一次制作的原始片单、Brief、审批及逐镜服务回执。读取原服务的成功记录，逐项核对项目、镜号、任务、素材、脚本版本、授权和文件 SHA-256。仅将逐镜核实的文件复制到独立工作目录 `$WORK/clips/$PROJECT/<shotId>.mp4`。核对复制件与原件字节一致。任何任务状态未知、素材缺失、来源或授权不清时，先回读该任务，禁止凭空补片或另发生成。

在仓库根目录，用只含本地媒体工具设置的隔离环境执行。下方变量分别指向原始片单、原始 Brief、项目号、隔离工作目录和专用交付目录。`WORKLOOM_FILM_BUDGET_RELAY=1` 使脚本只读进程环境，避免加载本地秘密文件。运行前应清空进程内其他服务凭据。

```sh
WORKLOOM_FILM_BUDGET_RELAY=1 node --import tsx scripts/tools/full-chain-film.mts \
  --shots "$ARCHIVE_SHOTLIST" --brief "$ARCHIVE_BRIEF" --project "$PROJECT" \
  --work-dir "$WORK" --out "$DELIVERY" \
  --assembly-mode post-only --assembly-reason "逐镜服务回执单独留存，缺本项目本地 Film 生成回执" \
  --stages compose,master --aspect 16:9 --resolution 480p --fps 24 --frame-interp fps \
  --xfade 0 --native-audio 1 --color-mode preserve --no-title-card --no-open-with-cover \
  --no-bgm --no-danmaku --no-sfx --no-hook-sfx
```

以上示例按原画幅、原声、硬切交付，不额外请求字幕、片头、调色、配乐或配音。原声仍经合成器编码。实际帧数、时长和画幅要与冻结需求分别核对。纯参数预检可在新的空工作目录加 `--dry-run`，不会证明真实片段合格。

## 可用条件和失败处理

- 独立 CLI 必须显式给 `--assembly-mode post-only` 和至少八个字符的理由。片单顶层已写 `"resolution": "480p"` 时可以省略分辨率参数。出现 `NATIVE_480P_QUALITY_CONFLICT` 时核对交付要求，原生 480p 与 HD、UHD 或增强选项冲突。
- 显式指定后期阶段，至少包含 `compose`、`master` 或 `deliver` 之一，确保逐镜探测执行。前期、镜头生成、返修计划或统一配音开关会触发 `NATIVE_480P_POST_STAGES_REQUIRED`。项目级后期禁止 `--only`。
- 画幅支持 16:9、9:16、1:1 和 4:5。开始日志列出预估画布。正式合成使用各镜相同的实测显示尺寸，要求两轴均为偶数、短边恰好 480、宽高比相对声明偏差不超过 3%。这个容差用于兼容编码尺寸对齐，例如 832×480。尺寸不符报 `NATIVE_480P_SOURCE_MISMATCH`，不自动裁切、放大或缩小。显式请求 `--native-audio 1` 且有原片缺音轨时，报 `NATIVE_480P_AUDIO_MISSING` 并指出镜号。
- 缺本地生成回执时，`$WORK/logs/$PROJECT/stages.jsonl` 保留降级记录。核对 `$DELIVERY/current.json`、对应发布目录的 `<project>-delivery-manifest.json`、`assembly.mode`、`assembly.reason`、`assembly.shotReceiptsMissing`、片单哈希及当前媒体技术质检。服务原始回执需单独留存。外部组装声明不能代替服务审批、正式自动接续回执或观影验收。

离线回归使用 `node --import tsx --test scripts/tools/full-chain-post-native.test.mjs`，覆盖参数、错误分支、尺寸校验和单母版外部来源声明。

交付清单另列出 [逐镜验片页](film-review.md) 和对应 MP4 的摘要。用同目录的网页对照实际切点、画面和原声。
