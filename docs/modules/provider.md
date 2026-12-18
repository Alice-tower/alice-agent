# Provider 模块

Provider 负责三层模型配置管理与模型服务接入，对上提供统一的模型调用能力，对内隔离不同协议和供应商差异。通用 OpenAI 兼容连接与 DeepSeek 共用 Chat Completions 传输和流式解析。Google Vertex AI 使用 Gemini 原生流式协议。

主要能力包括供应商与模型策略增删改查、功能首选策略配置、连接测试、服务连接与协议注册、模型发现、完整与流式生成、工具请求解析、取消和错误归一化。模型调用只完成单轮推理，不组装业务上下文、不执行工具，也不管理会话或任务。

推理调用支持在 HTTP 发送前读取最终序列化的请求。回调返回方法、脱敏地址和 JSON 请求体副本。副本中内联图片的 Base64 由省略标记和图片字节的 SHA-256 摘要替代，保留图片格式、位置和调用关联。实际发送的图片不变，认证头和令牌交换留在发送链路。OpenAI 兼容与 DeepSeek 复用 Chat Completions 的 `fetch` 接驳，Vertex 使用 SDK 的请求级 `fetch`。 [Chat Completions](../../src/provider/openai-chat.ts) · [Vertex](../../src/provider/google-vertex.ts)

适配器从流式响应中校验并提取供应商报告的 Token 用量。用量回调只传已报告的计数，供运行时按次记录。完整推理结果可用输入和输出之和补齐缺失的总量，该推算值不写入请求记录。 [用量字段](backend/database.md#model_request_records)

## 对话识图

对话统一选用支持图片输入的模型。用户发图和工具读图都由当前对话模型直接理解，沿用现有模型策略，不增加视觉能力开关、纯文本模型降级或备用识图模型。各协议如何发送图片由 Provider 适配，图片处理和保存见 [后端图片约定](backend.md#对话图片)。

Provider 和运行时已支持用户消息与工具结果中的图文内容。桌面支持[发图和回看](desktop.md#对话图片)，模型可用 [view_image](backend.md#查看图片工具) 查看后端图片。以下转换通过 [模拟 HTTP 测试](../../test/runtime/vision.test.ts) 验证，未调用真实视觉模型。

| 协议 | 用户图片 | 工具图片 |
| --- | --- | --- |
| OpenAI Chat | `image_url` 数据 URL | 先发同批全部工具结果，再合并为一条 `user` 消息补发图片。每张图前标明工具名、调用 ID 和内容位置 |
| DeepSeek Chat | `image_url` 数据 URL | 图文按原顺序放在对应 `tool` 消息中，保留 `tool_call_id` |
| Vertex Gemini | `inlineData` | 图片放在对应的 `functionResponse.parts` 中，文字放在 `response` 中 |

协议转换仅影响实际请求。工具结果仍归原调用，不新增用户消息。同一条助手消息内的工具调用 ID 必须唯一，结果配对完成后，后续轮次可复用相同 ID。跨模型转换 ID 的映射只在该轮生效。接驳入口见 [统一消息契约](../../src/provider/contracts.ts)、[Pi 消息转换](../../src/provider/pi-messages.ts) 和 [请求记录](../../src/provider/request-capture.ts)。

三个适配器对含图请求统一执行 48 MiB 的本地上限。组装时按每次出现的图片累计 Base64 大小，记录和发送前再校验最终 JSON 的 UTF-8 字节数，包含正文、工具声明及协议字段。超限时返回 `image-request-too-large`，本轮不发送、不生成请求流水，也不自动删减图片。纯文本请求不受该上限影响。见 [ImageRequestSize](../../src/provider/image-request-size.ts)。

## 核心类与入口

| 核心符号 | 职责与源码 |
| --- | --- |
| `ProviderRegistry` | 管理协议适配器与已配置的模型服务，供应用注册和查找连接；见 [registry.ts](../../src/provider/registry.ts) |
| `ModelConfiguration` | 管理供应商、模型策略和功能使用配置，检查引用，通过 `ModelResolver` 为任务解析固定的模型连接与策略快照；见 [configuration.ts](../../src/provider/configuration.ts) |
| `LlmProvider` | 上层使用的统一模型服务接口，承接模型发现与单轮生成；见 [contracts.ts](../../src/provider/contracts.ts) |
| `ProviderAdapter` | 将某种协议的连接配置转换为 `LlmProvider`，是新增协议的接入契约；见 [contracts.ts](../../src/provider/contracts.ts) |
| `openAIChatAdapter`、`deepSeekChatAdapter` | 通用 OpenAI 兼容与 DeepSeek 适配入口，共用 Chat 实现，隔离思考和输出上限等差异；见 [openai-chat.ts](../../src/provider/openai-chat.ts) |
| `googleVertexAdapter` | 使用服务账号发现 Gemini 模型并执行原生流式推理，见 [google-vertex.ts](../../src/provider/google-vertex.ts) |

## 相关模块

| 模块 | 为什么相关 |
| --- | --- |
| [运行时](runtime.md) | 运行时通过 Provider 请求模型，再根据返回结果推进工具循环 |
| [后端应用](backend.md) | 组装配置管理与服务连接，通过认证接口向客户端提供三层模型配置能力 |
| `storage` | 通过 `ModelConfigurationStore` 原子保存三层配置和凭据引用，Provider 不访问具体文件或数据库 |
| `secrets` | 通过注入的 `ProviderCredentials` 读写 API 密钥和服务账号 JSON，Provider 不自行寻找凭据文件 |
| [Pi AI](../pi.md) | 当前复用其模型协议处理，通过内部转换接入，业务层不依赖 Pi 类型 |

新增模型协议时扩展协议适配器，保持上层调用边界清晰。模型返回的工具请求必须经过工具模块的校验与授权后才能执行；部分输出或达到限制不代表任务成功。

## 三层模型配置

| 层级 | 职责 |
| --- | --- |
| 供应商 | 保存名称、协议、协议所需的连接设置和凭据引用 |
| 模型策略 | 引用供应商，保存策略名称、具体模型及可选的输出上限、思考控制、思考摘要与回答详略。同一供应商可建立多个策略 |
| 功能使用 | `chat`（普通会话）与 `persistent-chat`（常驻对话）分别保存首选策略引用 |

供应商、策略和使用配置独立保存，前两层保存不会隐式启用策略。模型由适配器从供应商目录获取，策略保存时再次核对所选模型。Chat 接口使用其 `/models`，Vertex 使用 Gemini 发布者目录，见 [Vertex 接入](provider/vertex.md)。连接测试独立接收连接信息，使用 10 秒时限请求目录。测试已有供应商时可按该协议保留或更换凭据。

`ModelResolver.resolve()` 按功能解析连接与策略快照。该功能未配置首选策略时，后端拒绝新任务。

后端启动时原子升级旧版三层配置。旧主策略成为常驻对话的首选策略，普通会话原先实际生效的策略写入普通会话的独立配置。

被策略引用的供应商需解除全部引用后才能更换类型或删除。迁移时先新增目标供应商，再编辑相关策略并从新供应商选择模型。被功能引用的策略需解除引用后才能删除。配置更新串行提交，文件写入失败保留原配置与连接，持久化加载时校验重复标识与引用完整性。

编辑时可保留或更换密钥，通用接口还可移除密钥；读取配置只返回是否已设置密钥。携带原密钥的配置修改 API 地址或供应商类型时，必须重新填写密钥；通用接口也可明确移除，避免把保留的凭据发送到新地址。配置写入失败保留原连接；更新或删除配置不影响已开始任务持有的连接，也不删除会话历史。

可选生成参数未配置时跟随服务默认值，配置的值通过运行时传到模型请求。通用 OpenAI 兼容类型的输出上限可映射为 `max_tokens`、`max_completion_tokens` 或同时发送两个字段，新建默认两个都传且值相同。Vertex 模型策略还可配置 [内容安全过滤](provider/vertex.md#内容安全过滤)。连接测试仅检查模型目录。

策略支持思考开关、思考强度、思考 Token 预算和回答详略。当前 OpenAI 兼容 Chat 接口通过 `reasoning_effort` 控制思考：开关未指定且强度未指定时不发送；开启但未指定强度时使用 `medium`；关闭时发送 `none`，不允许同时配置强度或预算。强度支持 `minimal`、`low`、`medium`、`high`、`xhigh`、`max`，实际可用档位由模型决定。回答详略按 `verbosity` 原值发送。

思考预算使用可选兼容扩展 `thinking_token_budget`，不是 OpenAI 标准 Chat 参数，只有明确支持该扩展的服务才能使用。填写后发送原值，不自动启用思考、补齐强度或调整预算；预算范围及其与输出上限的关系由服务校验。所有新增项默认均不发送，不支持时正常报错。DeepSeek 使用独立的开关与参数约定，详见 [DeepSeek 接入](provider/deepseek.md)。Gemini 4 使用原生思考强度档位，可单独选择是否返回思考摘要，详见 [Vertex 接入](provider/vertex.md)。

公共入口：[src/provider/index.ts](../../src/provider/index.ts)。数据契约与实现从该入口继续查阅；模型接入验证见 [Provider 测试](../../test/provider)，三层配置及持久化验证见 [模型配置测试](../../test/backend/model-configuration.test.ts)。运行与真实模型测试入口见 [项目说明](../../README.md#开发命令)。

自动化测试使用模拟服务覆盖正常与失败路径。通用 OpenAI 兼容接口和 DeepSeek 已由用户使用实际密钥验证。Vertex 已用实际服务账号验证认证与目录查询，真实推理待验证。
