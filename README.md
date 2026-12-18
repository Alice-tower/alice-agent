# Alice Agent

一个面向个人长期使用的助手项目，计划支持多平台对话、工具调用、任务执行和记忆管理。

## 当前状态

已接通 Electron 对话界面、独立后端 API 和 Pi Agent 运行时。模型供应商通过设置创建，支持通用 OpenAI 兼容 API、DeepSeek 和 Google Vertex AI 上的 Gemini。支持连接认证、多供应商配置、可复用模型策略、功能首选策略、多轮对话、按条完整发布回复、执行状态展示、查询时间、查看图片、取消与断线重连；会话和执行状态保存在 SQLite。

普通会话和常驻对话均可[粘贴、拖入或选择图片](docs/modules/desktop.md#对话图片)，支持纯图、多图和图文消息。点击缩略图可放大回看。[后端](docs/modules/backend.md#对话图片)将图片转换为静态 WebP，保存在 `data/images/`。每轮[含图模型请求](docs/modules/provider.md#对话识图)的本地上限为 48 MiB，包含历史、工具结果和正文。超限时可减少本次图片或调低历史图片保留范围。

在「组装规则 → 可用工具」开启[查看图片](docs/modules/backend.md#查看图片工具)后，模型可以按后端文件路径或历史图片 ID 调用 `view_image`。该工具默认关闭。开启后可直接读取后端进程有权访问的图片并发送给当前对话模型。

后端重启后保留历史，将未完成任务标为中断；当前不自动恢复执行。长期记忆、其他聊天平台、通用文件与 Shell 工具、桌面安装包和自动更新尚未实现。

左栏上方的「常驻对话」是每个后端独立保存的一条长期对话，点击即可手动发送和续聊。普通会话通过「新对话」创建。

窗口最右侧的工具栏提供「组装规则」「请求记录」和「定时任务」入口。顶端按钮可以展开或收起内容。「定时任务」可以管理一次性和周期规则、查看倒计时与执行记录，以及手动补发异常记录。后端在桌面离线时仍可执行未来的计划，错过的触发只写入历史。 [定时任务](docs/modules/scheduled-tasks.md)

「组装规则」默认显示当前对话类型的配置，可通过「规则用途」在「所有普通对话」「常驻对话」和「定时任务（LLM 对话）」之间切换。三种用途使用同一套「系统提示词」「会话历史」「用户消息前置」和「可用工具」选项，各自保存设置。可以逐条预览，也可以在保存前查看整体组装结果。「会话历史」默认保留最近 3 次已完成任务的用户图片和最近 1 次的工具图片，含无图任务。更早的图片显示为带 ID 的文字占位。可按来源分别选择全部保留、最近 N 次或仅文字占位。[历史图片设置](docs/modules/context.md#会话历史中的图片)

「消息时间」默认关闭，可选每条注入或在同一会话的输入间隔超过 30 分钟时注入。「临时」用于当前任务，「永久」还会随消息进入模型历史。

在「设置 → 上下文目录 → 规则」中可以新增、编辑、删除系统提示词，也可以拖动调整顺序。新增的提示词默认关闭，在右栏「组装规则」中按用途启用。所有提示词都可删除。启用工具不会自动添加系统提示。 [上下文模块](docs/modules/context.md)

用户消息带有前置数据时，可以在气泡内的正文上方展开「前置」，查看实际加入的字段和值。 [桌面客户端](docs/modules/desktop.md#对话展示)

输入框下方的底栏显示当前对话上次模型请求的上下文用量和缓存命中率，点击可查看明细。「设置 → 压缩」可以调整四段刻度对应的阈值，默认 128K。超出阈值仍显示实际用量，允许继续发送，暂不自动压缩。 [上下文用量](docs/modules/desktop.md#上下文用量)

回复下方汇总整个任务的输入、输出 Token、请求次数和耗时，点击可查看缓存命中率、思考用量和首次输出耗时。右侧栏的「请求记录」按触发消息列出每轮用量。打开某轮的「组装详情」可查看接口返回的用量、与上轮的差异，以及各类上下文的估算输入 Token 和占比。还可查看实际发送的消息、模型参数和原始 JSON，筛选本轮新增消息。后端长期保留请求状态和用量，侧栏只列出全库最近 200 条请求详情中属于当前会话的记录。 [桌面客户端](docs/modules/desktop.md#请求记录)

Agent 正文与思考内容支持 Markdown 展示，包含表格、代码块复制和系统浏览器打开网页链接；历史回看使用相同排版。原始 HTML 按文本显示，Markdown 中的图片显示为链接；公式、Mermaid 和代码语法高亮尚未接入，详见 [桌面客户端文档](docs/modules/desktop.md)。

同一后端强制只允许一个客户端在线；每 10 秒心跳续期，后端默认 30 秒未收到有效心跳后释放占用，可在“设置 → 开发者选项”调整，前端使用最近取得的后端值判断失联。后端被占用时可选择踢掉原客户端或取消连接，断开不会取消后端任务。客户端与后端仍可跨设备运行，使用范围见 [客户端使用范围](docs/architecture.md#客户端使用范围)。

四个 Pi 核心包已纳入统一 npm workspace，构建与调用均使用本地源码。依赖安装和构建在项目根执行，不在源码子目录单独安装。

## 开发命令

要求 Node.js `>=22.19.0`，项目声明 npm `12.2.2`。npm 缓存位于被忽略的 `tmp/npm-cache`。

```sh
npm ci --ignore-scripts
npm run setup:desktop
npm run build
npm run arch
npm run check
npm test
```

`setup:desktop` 单独下载 Electron 二进制；首次构建补齐模型目录数据。`arch` 输出实时模块规模、上下游依赖与演进提示；`check` 同时执行类型检查与模块边界校验。默认测试使用模拟服务。`npm run test:desktop` 单独启动真实 Electron 窗口，模型仍用模拟实现；真实 Ollama 测试在下面显式启用。

在两个终端中分别启动后端和桌面客户端：

```sh
npm run start:backend
npm run start:desktop
```

后端通过代理访问 Google Cloud 时，使用 `npm run start:backend:proxy`。代理环境变量和 Node.js 版本要求见 [Vertex 接入说明](docs/modules/provider/vertex.md#代理)。

桌面端首次启动显示独立的后端设置对话框，填写 `http://127.0.0.1:4317` 并从本机 `secrets/access-token` 复制访问令牌，验证连接成功后进入对话主界面。主界面左下角“设置”打开分类面板，可配置后端连接和模型服务，见 [桌面客户端文档](docs/modules/desktop.md#设置面板)。客户端只保存后端连接设置，令牌经系统加密保存；下次启动自动连接，失败时返回设置对话框。会话、消息、模型配置及其他业务数据全部保存在后端。可复制 `.env.example` 为 `.env` 调整后端配置。配置项查阅 `.env.example`；模块职责和关系见 [后端文档](docs/modules/backend.md)。

新后端的模型配置为空。在“设置 → 模型服务”依次完成：

1. 在 **供应商** 页选择连接类型并填写名称。OpenAI 兼容 API 使用基础地址和可选密钥，输出长度参数默认“两个都传”。DeepSeek 预填官方地址，需要密钥并使用 `max_tokens`。Google Vertex AI (Gemini) 使用整份服务账号 JSON 和区域，默认 `global`。保存与测试连接分别操作。详见 [Vertex 接入](docs/modules/provider/vertex.md)。
2. **模型策略**：选择已保存的供应商，再从自动获取的模型列表选择具体模型，表单随选择逐步展开；按供应商类型配置可用的生成参数，最后命名并保存策略；参数留空或未指定时不发送，跟随服务默认值。思考参数的接口约定及支持限制见 [Provider 文档](docs/modules/provider.md)，DeepSeek 设置见 [接入说明](docs/modules/provider/deepseek.md)。
3. 在 **功能使用** 为「普通会话」和「常驻对话」分别选择并保存首选策略。需要使用的功能必须配置策略才能发送消息。

保存供应商或策略不会自动启用。主界面不再提供模型选择和参数控件；对话由后端按功能配置解析策略。配置变更用于后续任务。模型列表和推理由后端向对应服务请求。使用 Ollama 时可填写 `http://127.0.0.1:11434/v1`，并按该接口选择输出长度字段。

后端启动时自动升级已有的三层模型配置，两类对话沿用原先生效的策略。早期通过独立供应商文件或模型环境变量配置的连接需在设置中重新录入。 [模型配置](docs/modules/provider.md#三层模型配置)

如需真实模型验证，显式运行相应测试（默认使用本机 Ollama；可用 `OLLAMA_BASE_URL`、`OLLAMA_MODEL`、`OLLAMA_API_KEY` 配置模块级测试连接）：

```sh
ALICE_TEST_OLLAMA=1 npm run test:ollama
ALICE_TEST_OLLAMA=1 node --test test/integration/runtime-ollama.test.ts
ALICE_TEST_OLLAMA=1 node --test test/e2e/desktop-ollama.test.ts
```

桌面测试需要可用桌面会话。当前已在 Mac 上验证，本机模型为 `qwen3.8:27b-mlx`；Windows 与跨设备场景尚未实测。测试产物放在 `tmp/`。

## 仓库导航

- 本地 `AGENTS.md`：AI 协作规则，不纳入 Git；其他检出环境可能没有该文件。
- [架构约束](docs/architecture.md)：模块职责、数据归属和执行边界。
- [文档维护规则](docs/documentation.md)：更新时机、内容边界、拆分和澄清原则。
- [Provider 模块](docs/modules/provider.md)：模型接入能力、边界和关联模块。
- [Agent 运行时](docs/modules/runtime.md)：任务循环能力及与模型、工具、任务编排的关系。
- 规则与工具目录、对话用途配置和任务初始消息组装。 [上下文模块](docs/modules/context.md)
- [后端与存储](docs/modules/backend.md)：网络接入、任务编排、存储和凭据管理的划分。
- [桌面客户端](docs/modules/desktop.md)：前端能力、数据边界与后端接驳关系。
- [Pi 能力导航](docs/pi.md)：当前使用范围、可复用能力及开发前查找入口。
- [Agent 核心](vendor/pi/packages/agent/README.md)：Agent 循环、工具执行和事件。
- [模型接入](vendor/pi/packages/ai/README.md)：模型供应商和流式接口。

文档维护方式见 [文档维护规则](docs/documentation.md)，本地 AI 协作还遵循 `AGENTS.md`；本文只描述项目入口和当前状态。

## 初期开发范围

主语言为 TypeScript，开启严格类型检查；采用兼容 Pi 的 Node.js LTS 和统一锁文件。当前 Pi 版本要求 Node.js `>=22.19.0`。

采用前后端分离，以 Electron 桌面客户端作为产品入口，目标平台为 Windows 和 macOS。当前界面使用 TypeScript、HTML 和 CSS，通过网络接口连接独立后端。日常在 Mac 上开发和联调；Windows 构建及跨设备实测尚未完成。

日常开发、运行和前后端联调在当前 Mac 上完成，客户端通过本机网络接口连接后端。跨设备连接是架构支持目标，Windows 构建和局域网互通在具备运行链路后专项验证，不作为每次本地迭代的前提。

目前已完成本机最小链路。后续按实际场景增加记忆、其他平台及带副作用的工具，保留现有模块契约和接驳边界。

## 本地数据

应用运行数据统一放在 `data/`，应用运行日志放在 `logs/`，凭据统一存放在 `secrets/`；这些目录均不进入 Git。后端访问令牌使用 `secrets/access-token`，可由 `ALICE_ACCESS_TOKEN` 覆盖。开发者选项保存在 `data/developer-settings.json`；三层模型配置保存在 `data/model-settings.json`，供应商的 API 密钥或服务账号 JSON 分别存于 `secrets/provider-*`。`.env` 保存地址、端口和目录等启动配置；示例文件不含真实凭据。凭据访问逻辑见 `src/secrets/`。

两类对话的流水、状态、模型请求记录、上下文目录及定时计划与执行记录保存在 `data/alice.sqlite`，上下文用途配置保存在 `data/context-profiles.json`，压缩阈值保存在 `data/compression-settings.json`。当前数据库格式为版本 15，版本 5 至 14 会在后端启动时自动升级，保留已有数据。数据库格式不受支持时会拒绝启动。经授权重置时，先停止后端，再清理该数据库及其 `-wal`、`-shm` 文件，由后端重新建表。重置会清空数据库中的数据。模型配置、开发者选项、上下文用途配置、压缩阈值和凭据使用独立文件。 [数据库结构](docs/modules/backend/database.md)

开发期间没有长期价值的临时文件、一次性脚本、截图、调试输出和中间产物统一存放在根目录 `tmp/`，可按用途分子目录。该目录及各级 `AGENTS.md` 不进入 Git，也不应强制添加；新检出环境使用前按需创建 `tmp/`。具有长期维护价值的内容再移入正式目录。

Pi 源码及第三方材料按其各自许可证使用，见 [Pi LICENSE](vendor/pi/LICENSE) 和包内声明。
