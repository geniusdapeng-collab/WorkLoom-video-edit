# 新镜头常识审核的结论与明细

影片脚本在生成关键帧前（`pre-render`）和提交新视频前（`pre-submit`）检查实体与物理常识。只有本次审核通过，才允许采用这次返回的提示词补丁并继续后续检查。常识审核通过本身不授予付费权限。

|模型结论|问题明细|审核结果|
|---|---|---|
|`pass`|无问题或只有 `warning`|通过|
|`block`|至少一项 `blocker`|阻断，保留问题和修法|
|`pass`|含任意 `blocker`|未验证，停止并报告 `PLAUSIBILITY_VERDICT_INVALID`|
|`block`|无 `blocker`|未验证，停止并报告 `PLAUSIBILITY_VERDICT_INVALID`|

省略 `findings` 时按空清单处理。显式提供时必须是数组，避免把单个阻断对象误读为空清单。格式不符会报告 `PLAUSIBILITY_FINDING_INVALID`。遇到矛盾或格式错误时，核对本次评审响应，重新取得一致的审核结果后再继续。系统不会据此自动重投视频，也不改变已成功原片的复用规则。

[解析与审核](../packages/video-studio/src/plausibility-review.ts)由 [影片脚本](../scripts/tools/full-chain-film.mts) 的 `runPlausibilityGate` 使用。[离线回归](../packages/video-studio/src/plausibility-review.test.ts)使用模拟响应，覆盖两阶段的冲突、正常通过和阻断。
