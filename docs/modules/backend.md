# 后端与存储

后端作为独立服务运行，承担任务执行和全部业务数据的保存。网络接入、任务编排、存储和凭据管理各有边界，当前由同一后端进程组装。

| 模块 | 主要能力 | 相关模块及原因 |
| --- | --- | --- |
| `backend` | 连接认证、单客户端会话、网络请求与任务状态长轮询、应用组装 | 接驳 `api` 契约、对话业务、三层模型配置和上下文设置，向桌面提供服务 |
| `api` | 定义前后端公共数据契约 | 后端和桌面共同使用，避免泄漏内部对象或供应商 SDK 类型 |
| `runs` | 普通会话与任务编排、请求去重和历史续接 | 通过 `ChatStore` 读写普通会话，使用 `run-execution` 跟踪任务 |
| `persistent-chat` | 常驻对话提交、请求去重和历史读取 | 通过 `PersistentChatStore` 读写常驻记录，使用 `run-execution` 跟踪任务 |
| [scheduled-tasks](scheduled-tasks.md) | 管理定时计划和执行历史 | 后端组装时注入 SQLite 存储和现有会话服务，客户端读取倒计时、历史与异常摘要 |
| [`context`](context.md) | 管理规则和工具目录，按用途准备模型上下文 | 普通对话、常驻对话和定时任务使用同一个组装服务，分别选择各自的用途配置 |
| `run-execution` | 运行事件的持久化与公开快照、取消和任务订阅 | 连接两种对话的任务与同一个运行时契约 |
| `storage` | 保存模型、开发者选项、上下文目录和配置、压缩阈值、对话与定时任务数据 | 两种对话共用流水与状态操作，定时计划和执行记录通过各自的存储接口访问同一个 SQLite 数据库 |
| `secrets` | 统一读写本地凭据 | 由应用入口向配置管理与 Provider 注入受限凭据接口，业务模块不自行搜索密钥文件 |

## 核心类与入口

| 所属模块 / 核心符号 | 职责与源码 |
| --- | --- |
| `backend` / `createBackendServer` | 创建 HTTP 服务，接驳认证、请求与执行状态查询；见 [server.ts](../../src/backend/server.ts) |
| `backend` / `ClientSessions` | 管理内存中的独占会话、后端超时配置、心跳过期、接管与等待请求失效；见 [client-sessions.ts](../../src/backend/client-sessions.ts) |
| `backend` / 应用启动入口 | 读取配置与凭据，组装模型、上下文、运行时、工具、存储和服务。见 [main.ts](../../src/backend/main.ts) |
| `api` / 公共 Schema 与类型 | 定义并校验前后端交换的模型、上下文、压缩阈值、开发者选项、客户端会话、消息、执行和定时任务数据。见 [contracts.ts](../../src/api/contracts.ts) 与 [scheduled-tasks.ts](../../src/api/scheduled-tasks.ts) |
| `runs` / `RunService` | 普通会话与任务的业务入口；见 [runs/index.ts](../../src/runs/index.ts) |
| `persistent-chat` / `PersistentChatService` | 常驻对话与任务的业务入口；见 [persistent-chat/index.ts](../../src/persistent-chat/index.ts) |
| `run-execution` / `RunExecution` | 跟踪各自的活动任务，把运行事件转换为公开快照并支持取消与等待更新；见 [run-execution/index.ts](../../src/run-execution/index.ts) |
| `storage` / `openSqliteStorage` | 初始化并持有单个 SQLite 连接，提供两种对话、上下文目录和定时任务的存储接口。见 [database.ts](../../src/storage/database.ts) |
| `storage` / `ChatStore`、`PersistentChatStore` | 各自的业务存储契约。见 [contracts.ts](../../src/storage/contracts.ts) |
| `storage` / `SqliteChatEvents` | 两种对话共用的流水、任务状态操作和还原逻辑。见 [chat-events.ts](../../src/storage/chat-events.ts) |
| `storage` / `SqliteModelRequests` | 长期保存模型请求记录与 Token 用量，按会话读取最近一次请求用量、按任务汇总用量，单独清理旧详情，提供近期请求摘要及详情。见 [model-requests.ts](../../src/storage/model-requests.ts) |
| `storage` / `FileModelConfigurationStore` | 原子保存供应商、策略和功能使用配置及密钥引用，不保存密钥值；见 [model-configuration.ts](../../src/storage/model-configuration.ts) |
| `storage` / `FileDeveloperSettingsStore` | 校验、读取与原子保存后端开发者选项；见 [developer-settings.ts](../../src/storage/developer-settings.ts) |
| `storage` / `FileCompressionSettingsStore` | 校验、读取与原子保存后端共用的压缩阈值。见 [compression-settings.ts](../../src/storage/compression-settings.ts) |
| `secrets` / `LocalSecretStore` | 统一访问本地凭据目录，读写 API 密钥和完整服务账号 JSON，按需创建后端访问令牌。见 [secrets/index.ts](../../src/secrets/index.ts) |

SQLite 表结构、字段含义和关联规则见 [数据库结构](backend/database.md)。

## 关键边界

- 对话提交包含请求标识和消息。普通会话与常驻对话分别解析各自配置的首选策略，连接信息提供两者的策略引用。每次任务固定连接和策略快照，保存策略名称、供应商、模型和实际参数。配置改变用于后续任务，重复请求仍返回原任务。
- 客户端断开连接不会取消后端任务，重新连接可读取已保存状态。每个普通会话和常驻对话各自串行执行，忙时拒绝新的提交。
- `session_chat_events` 和 `persistent_chat_events` 分别保存普通会话和常驻对话的用户输入、助手正文、思考、工具调用和结果。触发行 ID 串起整次任务，工具结果引用调用行，模型轮次用于重组同一条助手消息。普通会话按 `session_id` 隔离记录、关联和请求去重。两种对话都按完整模型消息发布正文和思考，工具结果在原调用位置显示。
- 生成中的文字仅保存在后端任务记录中，不进入公开内容，也不触发公开版本变化。提交响应、任务查询、重复提交、取消响应和会话读取均不返回生成中的文字；异常结束时在原位置发布带未完成标记的残留片段，保留其与工具记录的先后顺序，先前完成的步骤不受影响。后端重启时同样保留并标记残留内容。
- 当前接口为 `/api/v24`，前后端使用同一协议版本。版本校验和失效处理见 [单客户端连接](backend/client-sessions.md)。对话任务 ID 是流水行号的十进制字符串，使用各自对话类型的路径查询和取消。两种对话均交换完整 JSON，任务查询最长等待 10 秒后返回当前快照。等待连接断开会清理监听，任务继续在后端运行。客户端按对话类型跟踪任务，并按公开版本过滤未变化或过时快照。
- 任务结束且存在请求记录时，实时快照与历史记录的 `usage` 给出该会话下本次任务的实际发送次数和各项 Token 用量之和，含重试和失败请求。汇总只读取长期主表。各项独立计算，全部缺失或合计超过安全整数范围时返回 `null`，部分缺失时返回已知小计并将字段名列入 `partial`。
- 模型请求记录使用各自会话范围内的只读接口。列表返回仍有详情的请求摘要及触发消息，详情按记录 ID 读取。两者均包含单次发送的状态、结束时间和供应商上报的各项 Token 用量，超过安全整数范围的用量字段返回 `null`。发送失败的请求仍可通过原快照排查。 [独立存储与保留策略](backend/database.md#model_request_records)
- 两类对话的 `GET …/request-records/latest-usage` 从长期主表读取最近一次已完成或已达上限的模型请求用量，跳过进行中、失败、取消及中断的请求。没有符合条件的请求时返回 `null`，历史状态未知的记录和未上报的指标保留空值。清理请求详情不影响[底栏用量](desktop.md#上下文用量)。
- 两种对话的提交回执和会话详情均提供随用户消息保存的前置快照，按原请求标识重试时使用首次保存的数据。启用会话历史时，模型续接取成功任务的用户输入、永久前置内容、完整的助手内容和工具结果，保留模型协议所需的来源和签名，受模型上下文窗口限制。任务编排按顺序保存模型提议、提交执行登记并向运行时确认，再记录观察到的工具开始和结果。 [上下文模块](context.md)
- `session_chat_state` 每个普通会话一行，另存标题及列表排序时间。`persistent_chat_state` 全库一行。状态表记录空闲、执行中或正在停止。任务结束时在同一事务写入最终结果并清空活动任务，实时终态与历史回看使用同一份流水结果。后端重启时据此将遗留任务标记为中断。一个数据库只允许一个后端实例持有。工具结果的收尾规则见 [数据库结构](backend/database.md)。
- 定时任务调度会记录因目标会话忙、后端停机或其他原因错过的触发结果。定时任务摘要携带会话提交版本，桌面据此按需刷新会话。补发由用户手动发起。 [定时任务](scheduled-tasks.md)
- 当前为单用户服务，按 [客户端使用范围](../architecture.md#客户端使用范围) 强制只允许一个客户端在线；访问令牌授予对该后端实例的访问权限。默认在本机开发，跨设备连接需要相应的网络与传输配置。
- 三层模型配置接口复用后端认证与边界校验；配置与密钥通过后端保存，服务重启后恢复，行为见 [Provider 文档](provider.md)。新密钥先写入独立凭据文件，元数据成功提交后再启用连接；替换或删除后的旧密钥文件会清理，清理失败仅记录不含凭据的告警。
- 上下文设置通过认证接口读取和更新，业务校验由 `context` 负责。规则与工具目录由 SQLite 存储，用途配置由 `FileContextProfileStore` 原子保存。 [上下文模块](context.md)
- 认证后的 `GET /compression-settings` 和 `PUT /compression-settings` 读取和保存后端共用的压缩阈值。配置文件 `data/compression-settings.json` 以 Token 为单位保存 `thresholdTokens`，允许 1,000 至 1,024,000 之间的整千数。文件不存在时返回默认值 128,000，内容无效时返回错误。当前仅供桌面展示。
- `POST /context/preview` 是只读试算入口。后端按用途解析目标会话或定时计划，再以当前选项准备预览内容。 [组装预览](context.md#组装预览)
- 运行数据放在 `data/`，实际凭据集中在被 Git 忽略的 `secrets/`，模型密钥不发送到桌面或模型上下文。

连接凭证、心跳和接管的生命周期见 [单客户端连接](backend/client-sessions.md)。

## 消息正文

普通会话、常驻对话、定时 LLM 指令和整体预览中的草稿共用正文校验。去除首尾空白后，正文最多为 256 KiB，按 UTF-8 编码计量。提交消息、创建或编辑定时计划、组装预览的 JSON 请求体上限为 2 MiB，为 JSON 转义和其他字段留出空间。模型容量按实际组装后的请求由模型供应商判定。 [正文契约](../../src/api/message-text.ts)

运行和连接方式见 [项目说明](../../README.md#开发命令)，环境配置见 [配置示例](../../.env.example)。网络契约见 [src/api/contracts.ts](../../src/api/contracts.ts)，接口和存储行为的验证见 [后端测试](../../test/backend)。
