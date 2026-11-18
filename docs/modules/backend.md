# 后端与存储

后端作为独立服务运行，承担任务执行和全部业务数据的保存。网络接入、任务编排、存储和凭据管理各有边界，当前由同一后端进程组装。

| 模块 | 主要能力 | 相关模块及原因 |
| --- | --- | --- |
| `backend` | 连接认证、单客户端会话、网络请求与事件订阅、应用组装 | 接驳 `api` 契约、`runs` 业务和三层模型配置，向桌面提供服务 |
| `api` | 定义前后端公共数据契约 | 后端和桌面共同使用，避免泄漏内部对象或供应商类型 |
| `runs` | 基础会话与任务编排、重复请求处理、取消和状态管理 | 调用运行时执行工作，通过 ChatStore 保存状态与历史 |
| `storage` | 保存模型与开发者配置、会话、消息、执行状态和续接历史 | 实现业务所需的持久化接口，隔离文件、SQLite 等存储细节 |
| `secrets` | 统一读写本地凭据 | 由应用入口向配置管理与 Provider 注入受限凭据接口，业务模块不自行搜索密钥文件 |

## 核心类与入口

| 所属模块 / 核心符号 | 职责与源码 |
| --- | --- |
| `backend` / `createBackendServer` | 创建 HTTP 服务，接驳认证、请求与执行状态订阅；见 [server.ts](../../src/backend/server.ts) |
| `backend` / `ClientSessions` | 管理内存中的独占会话、后端超时配置、心跳过期、接管与订阅失效；见 [client-sessions.ts](../../src/backend/client-sessions.ts) |
| `backend` / 应用启动入口 | 读取配置与凭据，组装模型、运行时、工具、存储和服务；见 [main.ts](../../src/backend/main.ts) |
| `api` / 公共 Schema 与类型 | 定义并校验前后端交换的服务、模型与开发者配置、客户端会话、消息和执行数据；见 [contracts.ts](../../src/api/contracts.ts) |
| `runs` / `RunService` | 会话与任务的业务入口，协调去重、运行、取消、事件与持久化；见 [runs/index.ts](../../src/runs/index.ts) |
| `storage` / `ChatStore` | 编排层使用的持久化契约，隔离具体数据库；见 [contracts.ts](../../src/storage/contracts.ts) |
| `storage` / `SqliteChatStore` | 基于 SQLite 实现 `ChatStore`，保存会话、执行和模型续接历史；见 [sqlite.ts](../../src/storage/sqlite.ts) |
| `storage` / `FileModelConfigurationStore` | 原子保存供应商、策略和功能使用配置及密钥引用，不保存密钥值；见 [model-configuration.ts](../../src/storage/model-configuration.ts) |
| `storage` / `FileDeveloperSettingsStore` | 校验、读取与原子保存后端开发者选项；见 [developer-settings.ts](../../src/storage/developer-settings.ts) |
| `secrets` / `LocalSecretStore` | 统一访问本地凭据目录，读写模型密钥并按需创建后端访问令牌；见 [secrets/index.ts](../../src/secrets/index.ts) |

## 关键边界

- 对话提交只包含请求标识和消息，后端优先使用为对话功能单独指定的策略，否则继承主策略；连接信息返回同一规则下的有效对话策略。每次任务固定连接和策略快照，保存策略名称、供应商、模型和实际参数；配置改变不影响已开始任务，重复请求仍返回原任务。
- 客户端断开连接不会取消后端任务，重新连接可读取已保存状态。当前同一会话串行执行，不隐式排队。
- 对话按流式消息体创建时间排序，状态变化时间与消息创建时间分开。消息表保存用户正文与双方消息的位置，助手正文、思考和工具状态统一由关联任务的有序内容块提供；完整模型消息校正本轮流式内容，工具结果更新对应执行位置。
- 显示消息与模型续接历史分开保存，失败或中断的半截工具过程不进入后续推理。
- 后端重启保留历史并标记未完成任务中断，当前不自动恢复或重放工具。一个数据库只允许一个后端实例持有。
- 当前为单用户服务，按 [客户端使用范围](../architecture.md#客户端使用范围) 强制只允许一个客户端在线；访问令牌授予对该后端实例的访问权限。默认在本机开发，跨设备连接需要相应的网络与传输配置。
- 三层模型配置接口复用后端认证与边界校验；配置与密钥通过后端保存，服务重启后恢复，行为见 [Provider 文档](provider.md)。新密钥先写入独立凭据文件，元数据成功提交后再启用连接；替换或删除后的旧密钥文件会清理，清理失败仅记录不含凭据的告警。
- 运行数据放在 `data/`，实际凭据集中在被 Git 忽略的 `secrets/`，模型密钥不发送到桌面或模型上下文。

连接凭证、心跳和接管的生命周期见 [单客户端连接](backend/client-sessions.md)。

运行和连接方式见 [项目说明](../../README.md#开发命令)，环境配置见 [配置示例](../../.env.example)。网络契约见 [src/api/contracts.ts](../../src/api/contracts.ts)；各模块源码入口为 [backend](../../src/backend/index.ts)、[runs](../../src/runs/index.ts)、[storage](../../src/storage/index.ts)、[secrets](../../src/secrets/index.ts)。接口路径、字段、状态时间与存储机制直接查阅对应源码，验证见 [后端测试](../../test/backend)。
