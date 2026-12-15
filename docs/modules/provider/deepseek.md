# DeepSeek 接入

DeepSeek 是 [Provider 模块](../provider.md) 的独立供应商类型，负责官方 Chat 接口的参数约定与校验；网络传输、流式消息、工具请求和错误处理复用现有 Chat 实现。运行时继续通过统一的 `LlmProvider` 调用，不依赖 DeepSeek SDK。

## 配置与使用

在“设置 → 模型服务 → 供应商”选择“DeepSeek”。界面预填 `https://api.deepseek.com`，可修改为实际代理地址；API 密钥必填，仅由后端凭据模块保存。连接测试只获取模型列表，供应商和策略仍需分别保存并分配给功能。模型从服务返回的列表中选择，不硬编码模型名称。入口与地址以 [官方接入说明](https://api-docs.deepseek.com/) 为准。

输出上限固定使用 `max_tokens`，留空时不发送；不显示通用接口的输出长度字段选择。思考开关通过 `thinking.type` 发送 `enabled` 或 `disabled`，强度通过 `reasoning_effort` 发送 `low`、`high` 或 `max`。开启但未选强度时不补默认档位，由服务决定。两项都未配置时均不发送。为避免官方兼容别名造成隐式映射，策略只提供原生强度档位。

思考 Token 预算与 `verbosity` 没有接入当前 DeepSeek Chat 参数，界面隐藏，后端拒绝保存或调用时携带这些项。官方接口资料见 [Chat 参数](https://api-docs.deepseek.com/api/create-chat-completion/) 和 [思考模式](https://api-docs.deepseek.com/guides/thinking_mode/)。

## 调用与状态

在同一供应商和模型下续聊时，适配器会回传所选历史中助手消息的 `reasoning_content`，包括普通回答和工具调用，缺少该字段时补空字符串。按 [DeepSeek 思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/) 的约定，思考模式下只要请求携带 `tools`，就需要完整回传历史思考内容，服务会将其计入上下文，即使模型没有实际调用工具。请求未携带 `tools` 时，服务会忽略回传的思考内容。

工具由项目工具模块校验并执行。思考模式下不接受强制指定工具，自动工具选择照常使用。DeepSeek 默认按匹配的输入前缀复用[上下文缓存](https://api-docs.deepseek.com/zh-cn/guides/kv_cache/)。输入、缓存命中和思考用量以服务返回的计数为准，不推算价格或模型限制。

供应商类型与配置保存在后端 `data/model-settings.json`。更换地址或类型时需要重新填写密钥；切换为 DeepSeek 前检查已引用策略，存在不兼容参数时拒绝修改，避免丢弃配置。已开始的任务继续使用原连接和策略快照。

适配入口为 [deepSeekChatAdapter](../../../src/provider/openai-chat.ts)，配置管理为 [ModelConfiguration](../../../src/provider/configuration.ts)。验证覆盖模型发现、开关与强度映射、参数拒绝、凭据隔离、持久化恢复、思考与工具续接、以及桌面配置流程；见 [协议测试](../../../test/provider/deepseek.test.ts)、[后端测试](../../../test/backend/model-configuration.test.ts) 和 [桌面测试](../../../test/e2e/model-settings.test.ts)。自动化测试使用模拟服务；真实 API 调用验证状态见 [Provider 模块](../provider.md)。
