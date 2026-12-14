# Edit 的 DeepSeek Flash 版本

2026 年 12 月 14 日，DeepSeek 将官方 API 的 Flash 服务从 1017 更新为 **DeepSeek-V4.1-Flash-1214**。根据[官方更新日志](https://api-docs.deepseek.com/zh-cn/updates/)，调用名仍为 `deepseek-flash`。使用官方接口且已经配置这个名称的实例无需改环境变量。给请求名加日期会被 Edit 拒绝。

[主模型注册表](../packages/base/model-router/deepseek-limits.ts)用 `2026-12-14.1` 标识本次配置。创作、逐镜检查和终审沿用同一个模型。Chat 与 Responses 请求只发送调用名。生成和审核的思考强度、上下文与输出上限以及视频渲染服务均保持原设置。

## 怎样核实

- [场景策略](../packages/base/model-router/deepseek-policy.ts)的回执分别列出调用名、注册表版本和官方公布的版本。模型调用结果中的 `registryVersion` 用于匹配本地配置。
- 每次成功调用仍要求响应的模型名与请求一致。[模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/)可能只返回系列名称。官方版本记录不能证明每个请求实际使用的权重快照。通过第三方代理运行时，需要另查代理的上游映射。
- [回归测试](../packages/base/model-router/flash-release.test.ts)检查生成和评审配对、两类请求体、版本回执及错误名称在发送前被拒绝。测试使用隔离响应，无需供应商密钥。

如需退回本次仓库配置，回退此提交并重启相应服务。回退只恢复本地注册表与回执格式，无法让官方服务恢复已替换的 1017 权重。既有任务保留原回执。
