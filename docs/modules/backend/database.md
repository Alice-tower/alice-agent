# SQLite 数据库结构

当前数据库格式为 v15，默认文件为 `data/alice.sqlite`。普通会话和常驻对话各用一张状态表和一张流水表。时间字段使用 Unix 毫秒。后端在启动时以事务升级版本 5 至 14 并保留已有会话和执行数据。建表约束以源码为准。 [后端与存储](../backend.md) · [建表源码](../../../src/storage/database.ts)

版本 5 新建 `context_items`，版本 6 和 7 保留已有目录条目的 ID、显示名和排序，将历史规则映射到 `conversation-history`，其余已有规则映射到 `system-prompt`，工具保留 `tool`。迁移后的目录项配置类型初始为 `boolean`。升级到 v9 时新增 `model_request_records`，升级到 v10 时新增定时计划与执行记录，升级到 v11 时将既有定时输入的来源补入永久前置快照。v12 为上下文目录增加系统提示词正文，保留已有基础提示的 ID、显示名和排序。v13 将模型请求拆分为长期记录和近期详情，保留原记录 ID，从组装快照提取供应商和策略 ID。v14 扩展用户输入的 JSON 格式以保存图片引用，升级时只更新版本标识，原有文本和前置快照保持不变。v15 将 `rule.history` 的显示名移到 `context_history`，重建 `context_items` 并保留其他条目的显示名、排序和正文。

## `session_chat_state`

每个普通会话一行。新建会话时即写入，用于侧边栏列表和任务状态查询。

| 字段 | SQLite 类型与约束 | 含义 |
| --- | --- | --- |
| `session_id` | `TEXT`，主键，必填 | 会话 UUID，与 API 的会话 ID 对应。 |
| `title` | `TEXT`，必填 | 会话标题。初始为「新对话」，提交时取输入开头生成标题。 |
| `created_at` | `INTEGER`，必填 | 会话创建时间。 |
| `updated_at` | `INTEGER`，必填 | 创建会话或变更任务状态时更新。侧边栏按此字段倒序排列。 |
| `run_status` | `TEXT`，必填 | 当前执行状态，可取 `idle`、`running`、`cancelling`。 |
| `active_run_id` | `INTEGER`，可空，外键 | 正在执行或停止中的任务触发行。以 `(session_id, active_run_id)` 引用本会话的流水行。空闲时为 `NULL`。 |

## `persistent_chat_state`

全库一行，建库时初始化为空闲状态。

| 字段 | SQLite 类型与约束 | 含义 |
| --- | --- | --- |
| `id` | `INTEGER`，主键，固定为 `1` | 常驻对话状态行的标识。 |
| `run_status` | `TEXT`，必填 | 当前执行状态，可取 `idle`、`running`、`cancelling`。 |
| `active_run_id` | `INTEGER`，可空，外键 | 正在执行或停止中的任务触发行，引用 `persistent_chat_events.id`。空闲时为 `NULL`。 |
| `updated_at` | `INTEGER`，必填 | 最近一次状态更新时间。建库时为 `0`。 |

启动任务时，插入触发行和设定活动任务在同一事务提交。任务结束时，记录最终结果和恢复 `idle` 也在同一事务提交。后端重启时，将状态表指向的遗留任务标记为 `interrupted`。

## `session_chat_events` 和 `persistent_chat_events`

两张流水表共用以下 15 个字段。`session_chat_events` 额外有必填的 `session_id`（`TEXT`），引用 `session_chat_state.session_id`，用于隔离普通会话的历史、任务和请求去重。

| 字段 | SQLite 类型与约束 | 含义 |
| --- | --- | --- |
| `id` | `INTEGER`，主键，自增 | 本表内的流水行 ID。两张表各自编号。 |
| `run_id` | `INTEGER`，可空，外键 | 本次任务的触发行 ID。触发行提交时填自己的 `id`，其余事件用相同的 `run_id`。 |
| `ref_event_id` | `INTEGER`，可空，外键 | 被引用的流水行 ID。工具返回用它指向对应的工具调用行。 |
| `request_id` | `TEXT`，可空，唯一约束 | 用户提交时的请求 UUID，用于重试去重。普通会话按 `(session_id, request_id)` 去重，常驻对话按 `request_id` 去重。 |
| `direction` | `TEXT`，必填 | 相对于模型的方向，只取 `input` 或 `output`。 |
| `kind` | `TEXT`，必填 | 事件种类，与 `direction` 的对应关系见下表。 |
| `turn` | `INTEGER`，可空，取正整数 | 本次任务中的模型轮次，从 `1` 开始，用于重组同一条助手消息及其工具调用和返回。触发任务的用户输入留空。 |
| `created_at` | `INTEGER`，必填 | 事件记录的创建时间。工具调用行通常在记录模型提出的调用时创建。 |
| `updated_at` | `INTEGER`，必填 | 该行最后一次更新所用的时间值。触发行把它用作公开快照的版本，更新时保证版本递增。 |
| `started_at` | `INTEGER`，可空 | 工具实际开始执行的时间，仅工具调用行可填写。只提出或被拦截的调用留空。 |
| `finished_at` | `INTEGER`，可空 | 任务触发行记录任务结束时间，工具调用行记录结果或跳过的确认时间。结果未知的工具调用留空。 |
| `tool_name` | `TEXT`，可空 | 工具调用行必须填写的工具名。查询工具返回对应的名称时，通过 `ref_event_id` 读取调用行。 |
| `text` | `TEXT`，可空 | 用户输入、助手正文或思考、工具返回的文本。 |
| `payload_json` | `TEXT`，可空，有效 JSON | 保存用户消息的前置快照与图片引用、工具调用参数或工具结果的图片引用。 |
| `extra_json` | `TEXT`，可空，JSON 对象 | 任务或事件的附加信息，按事件种类解释。 |

普通会话的 `run_id` 和 `ref_event_id` 通过带 `session_id` 的复合外键引用本会话内的流水。常驻对话的引用指向自己的流水表。工具返回必须有 `ref_event_id`。所有非 `user_message` 事件都必须有 `run_id` 和 `turn`。流水表为任务、事件类型与时间、事件引用提供索引。

| `direction` | `kind` | 正文与附加信息 |
| --- | --- | --- |
| `input` | `user_message` | `text` 保存输入原文。纯图消息的原文为空字符串。`payload_json` 按需保存前置快照和图片引用。任务触发行的 `extra_json` 保存 `providerId`、`model`、策略快照 `policy`、轮数 `turns`，以及适用的活动 `activity`、错误 `error`（含 `code` 和 `message`）、助手消息和首个输出的时间。定时触发的输入保存 `scheduledTask` 来源。`pendingContent` 暂存未发布的片段，供异常结束时恢复。任务结束后写入 `outcome`。 |
| `output` | `assistant_text` | `text` 保存助手正文。`extra_json` 保存轮内位置 `index`，以及适用的来源、签名、未完成或空消息标记。 |
| `output` | `assistant_reasoning` | `text` 保存助手思考内容。`extra_json` 保存轮内位置 `index`，以及适用的来源、签名或未完成标记。 |
| `output` | `tool_call` | `tool_name` 是工具名，`payload_json` 保存模型提出的参数。`extra_json.providerCallId` 保存供应商返回的调用标识。`extra_json.registeredAt` 是执行登记时间，提交登记后运行时才可调用工具。附加信息还可记录来源、续聊签名、跳过事实和结果状态。 |
| `input` | `tool_result` | `text` 保存工具返回文本，`ref_event_id` 指向调用行。`view_image` 实际附图时，`payload_json.image` 保存图片 ID、格式、宽高和字节数。按 ID 回读时保留原始来源。见 [工具结果读写](../../../src/storage/chat-tool-result.ts)。工具是否成功记录在调用行的 `extra_json.outcome`。 |

用户消息前置快照是包含 `temporary` 和 `permanent` 两个数组的 JSON 对象。数组项包含 `ruleId`、`position`、`data` 和可选的 `displayName`，记录规则、组装位置、生成的数据和当时的显示名。有图片时，同一对象的 `images` 按发送顺序记录 `id`、`mimeType`、`width`、`height` 和 `byteSize`，图片内容由[文件存储](../backend.md#对话图片)管理。只有两个数组均空且无图片时，`payload_json` 才为 `NULL`。会话详情使用同一行的 `text` 原文和前置快照，模型续接按已保存的 `position` 重组 `completed` 任务的永久前置项。 [上下文模块](../context.md)

任务最终结果 `outcome` 可取 `completed`、`failed`、`cancelled`、`limited` 或 `interrupted`。工具调用的 `outcome` 可取 `completed`、`failed`、`skipped` 或 `unknown`。登记后确认取消先于实际调用时记为 `skipped`。收尾时，已登记或已开始且缺少明确结果的调用记为 `unknown`，由用户核对。仅由模型提出的调用在流水中保留提议，开始时间、结束时间和结果留空。启用会话历史时，模型续接从 `completed` 的任务里重组用户输入、助手消息和工具结果。 [流水读写与还原源码](../../../src/storage/chat-events.ts)

## `model_request_records`

普通会话和常驻对话共用此表，长期保留。每次模型 HTTP 发送新增一行，按 `scope`、`run_id` 和 `turn` 关联会话、任务及模型轮次。每次发送按独立的 `id` 回填状态、结束时间和用量，即使同一任务还有后续工具调用或该条详情已被清理，也能独立统计。 [写入和查询](../../../src/storage/model-requests.ts)

| 字段 | SQLite 类型与约束 | 含义 |
| --- | --- | --- |
| `id` | `INTEGER`，主键，自增 | 本次发送的记录 ID。 |
| `scope` | `TEXT`，必填 | 普通会话 UUID 或常驻对话标识 `persistent-chat`。列表和详情均按该字段隔离。 |
| `run_id` | `INTEGER`，必填，正整数 | 所属会话流水中的任务触发行 ID。 |
| `turn` | `INTEGER`，必填，正整数 | 模型轮次。 |
| `created_at` | `INTEGER`，必填 | 进入 HTTP 发送时的记录时间。 |
| `model` | `TEXT`，必填 | 任务选用的模型，用于列表摘要。 |
| `provider_id` | `TEXT` | 当时的供应商 ID。 |
| `policy_id` | `TEXT` | 当时的模型策略 ID。 |
| `status` | `TEXT`，必填 | 单次发送状态。新建为 `running`，结束后为 `completed`、`limited`（输出受限或超时）、`failed`、`cancelled` 或 `interrupted`。旧版迁入的记录为 `unknown`。 |
| `finished_at` | `INTEGER` | 后端观察到请求结束的时间。启动时将遗留的 `running` 记录标为 `interrupted`，实际结束时间未知，留空。 |
| `input_tokens` | `INTEGER`，非负 | 输入用量，包含缓存命中的部分。 |
| `output_tokens` | `INTEGER`，非负 | 输出用量。Vertex 分别取本次请求中候选内容和思考用量的最新计数再相加，两项可分块上报。 |
| `total_tokens` | `INTEGER`，非负 | 供应商返回的总用量。 |
| `cached_input_tokens` | `INTEGER`，非负 | 缓存命中的输入用量。 |
| `reasoning_tokens` | `INTEGER`，非负 | 思考用量。 |

五项用量均可为空。未报告的计数和旧版记录的用量为 `NULL`，显式报告的零保留为 `0`。缓存和思考是明细，汇总时不要再加到总量上。流式响应按字段保留最后一次报告值。

## `model_request_details`

与主表在同一事务写入，按 `request_id` 从新到旧在全库保留最近 200 条，清理详情不会删除主表记录。桌面请求列表只查询仍有详情的记录，列表和详情都按主表的 `scope` 隔离。

| 字段 | SQLite 类型与约束 | 含义 |
| --- | --- | --- |
| `request_id` | `INTEGER`，主键，外键 | 对应 `model_request_records.id`，每次发送最多一行详情。 |
| `assembly_json` | `TEXT`，必填，JSON 对象 | 初始组装决策、模型策略快照和本轮消息及工具概况。 |
| `request_json` | `TEXT`，必填，JSON 对象 | HTTP 方法、脱敏地址、业务请求体字符串。内联图片在 [Provider 捕获请求](../provider.md#对话识图) 时替换为带摘要的省略标记。 |

## `context_items`

每条系统提示词、用户消息前置或工具在目录中占一行。此表采用 SQLite 严格模式。仅建库和升级到 v12 时写入初始系统提示词。其他规则和工具按代码注册在启动时补齐，保留已有条目的显示名和排序。旧版没有正文的系统规则保留原记录，不参与组装。 [上下文模块](../context.md)

| 字段 | SQLite 类型与约束 | 含义 |
| --- | --- | --- |
| `id` | `TEXT`，主键，必填 | 用途配置引用的稳定标识，禁止 `rule.history`。新增系统提示词使用后端生成的 `prompt.<UUID>`。 |
| `kind` | `TEXT`，必填，取 `system-prompt`、`user-prefix` 或 `tool` | 分别对应系统提示词、用户消息前置和可用工具。 |
| `config_type` | `TEXT`，必填，取 `boolean`、`integer` 或 `string` | 目录条目的配置值类型。 |
| `display_name` | `TEXT`，必填 | 设置和对话侧栏使用的显示名称。 |
| `sort_order` | `INTEGER`，必填 | 同组条目按该值升序排列，相同值按 ID 排序。 |
| `content` | `TEXT`，可空，只有 `system-prompt` 可填 | 系统提示词正文。仅有正文的系统提示词进入当前目录。 |

## `context_history`

严格表，仅一行。整数主键 `id` 固定为 1，`display_name` 为必填文本，初始值为「会话历史」。位置固定，无排序列。开关和图片策略由[用途配置](../context.md#会话历史中的图片)保存。

## `scheduled_task_plans`

每条规则一行。`id` 使用 UUID，`name` 作为显示名称。`status` 为 `enabled`、`paused` 或 `exhausted`，启用时 `next_run_at` 保存下一次触发时刻。

| 字段 | 类型与含义 |
| --- | --- |
| `schedule_kind`、`timezone` | `TEXT`。触发类型为一次性 `once` 或周期 `cron`，时区用于解析周期规则和显示时间。 |
| `once_at`、`cron_expr` | 分别为 `INTEGER` 与 `TEXT`，按触发类型二选一。 |
| `executor_kind`、`script_path` | `TEXT`。`script` 规则必填后端脚本路径。 |
| `input_text`、`target_kind`、`target_session_id` | `TEXT`。`llm` 规则保存输入和目标类型。指向已有普通会话时引用 `session_chat_state.session_id`。 |
| `created_at`、`updated_at` | `INTEGER`。创建和最后更新时间。 |

## `scheduled_task_runs`

每次触发或手动补发一行。`id` 为执行 UUID，`plan_id` 引用计划。`plan_name` 和 `action_snapshot_json` 记录当时的执行配置。

| 字段 | 类型与含义 |
| --- | --- |
| `status` | `TEXT`。`pending`、`running`、`completed`、`failed`、`skipped`、`interrupted` 或 `cancelled`。 |
| `scheduled_at`、`created_at`、`started_at`、`finished_at` | `INTEGER`。原定时间、登记时间、实际开始时间和终态时间。未开始时 `started_at` 可空。 |
| `retry_of_run_id` | `TEXT`，可空。手动补发时引用来源执行 UUID。常规触发按 `(plan_id, scheduled_at)` 使用部分唯一索引去重。 |
| `chat_scope`、`chat_run_id` | 分别为 `TEXT` 与 `INTEGER`。目标会话和任务触发行。LLM 提交复用执行 UUID 作为会话 `request_id`。 |
| `exit_code`、`stdout`、`stderr`、`output_truncated` | 脚本退出码、限长输出与截断标记。 |
| `reason_code`、`reason_message`、`failure_seen_at` | 异常原因和异常被用户确认已读的时间。 |

启用计划按 `next_run_at` 建部分索引，历史记录另有排序、活动执行和未读异常索引。触发登记和计划推进原子提交。 [定时任务存储](../../../src/storage/scheduled-tasks.ts)

## `sqlite_sequence`

SQLite 为自增主键创建的系统表。`name` 是表名，`seq` 是 SQLite 为该表记录的自增序号。
