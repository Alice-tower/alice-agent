# Google Vertex AI (Gemini) 接入

Google Vertex AI (Gemini) 供应商使用 Google Cloud Gemini Enterprise Agent Platform 托管的 Gemini 对话模型。项目复用 Pi 的 `streamGenerateContent` 流式推理，Google SDK 负责服务账号认证与短期令牌。相关边界见 [Provider 模块](../provider.md)。

## 配置与验证

1. 在「设置 → 模型服务 → 供应商」选择 Google Vertex AI (Gemini)，填写名称和区域，并粘贴整份服务账号 JSON。区域默认为 `global`，也可填单一区域或多区域 `us`、`eu`。项目 ID 从 `project_id` 读取。模型可用区域见 [Google 区域文档](https://docs.cloud.google.com/gemini-enterprise-agent-platform/resources/locations)。
2. 保存时，后端检查 `service_account` 类型、项目 ID、账号邮件地址和 RSA 私钥格式。JSON 原文写入后端独立凭据文件，Unix 文件权限为 `0600`。配置读取只返回项目、区域与凭据状态。编辑时可保留或整份替换，替换在配置提交成功后生效。
3. 点击「测试连接」可以用草稿凭据验证 Google 认证和模型目录访问。目录发现使用指定区域的 Google 发布者模型，单个模型的推理权限由实际调用验证。
4. 创建模型策略，在「设置 → 模型服务 → 功能使用」将其设为要测试的对话功能的首选策略。在该对话中请求使用后端时间工具，确认模型调用工具后能继续生成答案。

模型策略可配置输出 Token 上限和思考强度。Gemini 4 的思考强度可选低、中、高，Neon 和 Hydrogen 还提供更高档。留空时使用模型默认值。选定档位后，后端发送 Gemini 的 `generationConfig.thinkingConfig.thinkingLevel`。 [Google 思考档位](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/thinking)

「返回思考摘要」默认跟随 Gemini，推理请求省略 `generationConfig.thinkingConfig.includeThoughts`。明确选择开启或关闭时发送对应的布尔值。选项只控制返回的摘要，思考强度独立配置。Gemini 返回的摘要在对话的「思考过程」折叠区展示。 [Google 思考摘要](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/thinking#view-thought-summaries)

Gemini 返回的思考签名随其所在的正文、思考或工具调用片段保存。在同一供应商、模型和 Google Cloud 项目下续接时，后端按原片段回传签名，包括带签名的空文本。 [Google 思考签名规范](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/thinking/thought-signatures)

目录按 Google 发布者路径获取模型，从资源名中提取 ID 并去重。模型 ID 须包含 `gemini`，专用型号仍按名称片段排除。ID 中 `gemini` 或 `gemini-` 后紧跟数字时，以该数字作为主版本，要求至少为 4。无版本号的别名继续适用其余规则。目录和推理入口复用同一模型 ID 校验，旧版策略可编辑并重新选择模型。

## 内容安全过滤

Vertex 策略可为骚扰、仇恨言论、露骨色情和危险内容分别配置拦截阈值及评分方式。各类别默认跟随服务，后端仅将手动配置的类别写入流式请求顶层的 `safetySettings`。评分方式也可独立跟随服务。

阈值支持低、中、高三档最低拦截等级。`BLOCK_NONE` 保留评分而不执行该类可配置拦截，`OFF` 关闭该类可配置过滤并省略其元数据。Vertex 的内置安全规则仍然生效。实际请求由 Vertex 按所选模型和项目校验。 [Google 安全过滤说明](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/capabilities/configure-safety-filters)

## 代理

后端机器需要通过 HTTP 代理访问 Google 时，在启动后端的终端设置 `HTTPS_PROXY`，并在 `NO_PROXY` 中保留应直连的本地和局域网服务地址。使用 `npm run start:backend:proxy` 启动后端，让 Node.js 读取代理环境变量。Node.js 22 使用此命令需 22.21.0 或更新版本。 [Node.js 代理选项](https://nodejs.org/download/release/v22.21.0/docs/api/cli.html#node_use_env_proxy1)
