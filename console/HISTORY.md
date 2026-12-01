# WebAI 开发历史

## 2026-12-01

- **修复 Linux 远程打开时「浏览」无响应**：不再在服务器上弹 `zenity`/`kdialog`（远程访问时对话框出在服务器桌面，浏览器请求会一直挂起）。Linux/macOS 改为网页内目录浏览器，通过 `/api/list-dir` 列出服务器文件夹并选择；Windows 仍用本机文件夹对话框。
- **修复未附着会话时点发送像“没反应”**：没有 `chatId` 或自动建会话失败时，不再静默把内容塞回输入框；左侧会提示先「开启 Agent」/用 `cursor-web` 附着。
- **修复「开启 Agent」卡住 / 无会话发送无响应（create-chat 挂死）**：较新 Cursor CLI（如 `2026.11.30-*`）执行 `agent create-chat` 会先打印 UUID 却长期不退出，旧逻辑等进程结束导致 `/api/create` 一直不返回。改为 stdout/stderr 一旦出现 UUID 立即返回并结束残留进程，另加 60 秒超时提示；`agent models` 超时从 25 秒提到 60 秒，避免模型列表与 API Key 校验误报「验证超时」。
- **修复切换服务（`Cursor` / `Qwen Code`）后会话串台与旧测试会话乱跳问题**：
  - 工具栏切换「服务」时立即切到当前目录对应服务的会话（优先回到本页在该目录该服务下最近查看的那条，没有则立即新建），切换瞬间清空旧视图并刷新头部与左侧高亮，不再保留上一条会话画面等到点发送时才暗中跳转。
  - 发送消息前先等待正在进行的服务切换完成，再锁定 `sentChat` / `sentCwd`；为 `refresh()` 与 `renderSnapshot()` 增加 `sessionSeq` 与 `chatId` 一致性校验，杜绝异步快照乱序返回覆盖当前会话界面或串写会话标题。
  - 移除轮询 `loadState()` 里只要服务端出现新会话就强行把已打开页面跳走的 `seenChatIds` 劫持逻辑；当 URL 指向已被移除的会话时自动切回有效会话；服务端 `/api/model` 与 `/api/rename` 原地更新记录，不再篡改会话最近活跃顺序与全局 `activeChatId`。
- **对话气泡与回合小结显示具体处理模型**：
  - 每条模型回复气泡头部在 `Cursor` / `Qwen Code` 旁展示具体模型徽章（`.model-tag`），回合结束提示与监控结果步同步标注本轮实际使用的模型，模型下拉框「默认」项直接标明对应默认模型。
  - **Cursor 选「默认」或「Auto」均精确到具体模型**：「默认」直接取 `system.init` 返回的实际模型；「Auto / Auto Balance」及历史轮次从流式 `> Auto routed to ...` 横幅（展示时自动剥离，避免与正文重复拼接）以及 `~/.cursor/chats/.../store.db` 的 `meta.latestRootBlobId`、`blobs` 系统提示（`powered by ...`）与 protobuf 路由字段实时解析真实调度模型，显示为 `Auto → Composer`、`Auto Balance → Claude Haiku 5.5`、`Auto Balance → Grok 4.7` 等，并持久化每轮 `turnModels`。
  - **Qwen Code 每轮模型归属**：默认模型设为具体模型 `qwen3.8-max`（过滤生图/音视频非对话模型），从流式事件与 `.jsonl` 逐条读取 `message.model`；若主动选百炼 `auto`（百炼云端网关对客户端屏蔽后端路由 ID，仅返回 `"auto"`），明确标注为 `auto（百炼云端路由）`。

## 2026-11-30

- 新增 **Qwen Code**（`@qwen-code/qwen-code`）多供应商接入，同一控制台可并行管理 Cursor 与 Qwen Code 会话：
  - 左侧「新开会话」与输入框上方工具栏都能选服务；切到另一供应商时自动新建或附着对应会话，选择记为 `defaultProvider`，会话列表与对话头部标注 `[Qwen]`，模型、模式、API Key 全部按供应商各存一份。
  - `qwen` CLI 自动定位：`QWEN_CODE_BIN` → npm 全局目录 / `~/.qwen/bin` / `PATH`；Windows 下解析 `qwen.cmd` 里的 js 入口直接用当前 Node 启动并隐藏黑窗，未安装时提示 `npm install -g @qwen-code/qwen-code`。
  - 「API Key」面板按供应商自适应，Qwen 下多出 **Base URL** 与**默认模型**两项，没有 Key 也能先保存接口配置。默认对接阿里云百炼 **Token Plan**（`https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1`、模型 `auto`，内置 `qwen4-max`、`qwen3.8-max`、`qwen3.8-flash`、`qwen3.7-plus`、`deepseek-v4-pro`、`glm-5.3`、`kimi-k2.5` 等清单）；旧的 DashScope + `qwen3-coder-plus` 默认值在未配置 Key 时自动迁移到新地址。
  - 校验流程：先 `GET /models` 拉目录（最多 80 个，命中后作为工具栏模型下拉的真实清单），再 `POST /chat/completions`（`max_tokens: 1`）探活；不指定地址时按 Key 前缀（`sk-sp-` → Token Plan / Coding Plan 系列，其余 → DashScope 系列）逐个候选地址自动探测，命中即用。失败按原因细分提示（如 Token Plan 返回 `Invalid API-key`、旧 Coding Plan 返回 `token expired` 时提示去 Token Plan 页面重新生成 Key），通过后才原子替换并脱敏，全程不回显明文。
  - 每轮启动前同步 `~/.qwen/settings.json`（`$version: 4`）：把模型清单写进 `modelProviders.openai`（按 Base URL 选择 `BAILIAN_TOKEN_PLAN_API_KEY` / `BAILIAN_CODING_PLAN_API_KEY` / `DASHSCOPE_API_KEY` 等 `envKey`），并设 `security.auth.selectedType: openai` 与 `model.name`，文件权限 `0600`、不落明文 Key；进程环境另注入 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL`。
  - **Qwen Code 强制直连不走代理**：验证接口与调用 `qwen` CLI 时都剥离 `HTTP_PROXY` / `HTTPS_PROXY`、不传 `--proxy`，工具栏代理按钮在 Qwen 下置灰显示「代理：Qwen直连」，与 Cursor 的代理设置互不干扰。
  - 模式映射：默认 / Agent → `--approval-mode yolo`，Plan / Ask → `plan`，Ask 追加只读系统提示（只回答与分析，不改文件、不执行有副作用的命令）；已配置 Key 时附加 `--auth-type openai`。
  - 适配无头 `stream-json`：`stream_event` 的 `text_delta` / `thinking_delta` 增量文本与思考流、`tool_use` / `tool_result` 工具步骤、带 `questions` 入参的工具调用（如 `ask_user_question`）转成选择卡片；从事件里捕获 `session_id` 持久化为 `nativeSessionId` 并用 `--resume` 续接，遇到 `No saved session found` 时清空该 ID 自动重开一轮。整段文本覆盖增量时不再重复拼接。
  - 监控时间线兼容 Qwen 工具名（`edit` / `write_file` / `notebook_edit` / `read_file` / `grep_search` / `glob` / `run_shell_command` 等）与 `content` 字段、`interleavedOutput` 合并输出，「修改 / 读取 / 命令」分类和前后对比照常可用。
  - 历史记录改从 `~/.qwen/projects|tmp/<项目哈希>/chats/[archive/]<id>.jsonl` 解析（兼容 `type: user/assistant`、`tool_result`、`turn_ended`，跳过 `thought` 片段），Qwen 会话的终端同步状态恒为已就绪。

## 2026-11-27

- 修复 `AskQuestion` 选择题反复追问与重复插入：提交选择或跳过后立即核销服务端 `pendingChoice` 并记录题目签名，同一题不再重弹；选择卡片增加「提交选择 / 跳过」按钮与双击提交，前后端同时拦截完全相同的排队/插入内容。
- 「已插入」的忙碌期消息在对应插入轮次执行完成或会话恢复空闲后自动清除，不再一直留在输入框上方。
- 工具栏「代理」旁新增「API Key」配置：密码框输入，先通过 `agent models` 在线校验有效性再替换保存（`0600` 权限），全程不回显明文并支持恢复默认登录态。

## 2026-11-25

- 输入框上方工具栏右侧增加对话区字体缩放（`A-` / `100%` / `A+`，80%–200%，本地持久保存）。
- 修复从 Ask / Plan 切回 Agent 模式不生效：Cursor CLI 会把模式写死在 `~/.cursor/chats/.../store.db`，切换模式和发起新一轮时同步更新 SQLite `meta` 记录。
- 修复流式事件偶发 `Unterminated JSON` 报错：服务端与网页端均改为按完整 JSON 值解析流，不再因单行分片或未转义换行中断整轮。

## 2026-11-20

- 本轮失败时直接写出具体原因（如 CLI 错误详情、stderr 或退出码），不再只显示「本轮失败」；刷新页面后原因也保留。
- 提问执行失败后，刚才的问题仍留在对话历史里并自动填回输入框，不必重新输入。
- 输入框上方模型旁增加「模式」选择（默认 / Agent / Plan / Ask），按会话记忆并传给 Cursor CLI。
- 输入框上方增加「代理」配置：支持在网页直接设置或清空 HTTP/HTTPS 代理（自动为所有会话、拉模型列表和新建会话注入 `HTTP_PROXY` / `HTTPS_PROXY`，本机 `127.0.0.1` 自动绕过）。
- 对话滚动到最顶部时显示「加载更多历史记录」，每次往前多加载 30 轮，保持当前阅读位置不跳动，直到第一条记录。
- 阅读历史向上滚动后不再被流式输出或轮询强行拉回底部；只有贴近底部或自己发新消息时才自动跟随。
- 修复执行新命令后上一条命令输出丢失：清理含换行的 `call_id` 避免选择器报错中断流，并在快照合并时保留已完成步骤的实时输出。
- 修复会话忙时「排队等待」和「插入」不执行：忙碌期间将本地队列通过 `/api/steer` 交给服务端，在当前 CLI 进程退出后同一流内接着运行。
- 会话列表交互整理：目录行右侧加 `+` 直接在该目录新建会话；改名与移除精简为 `R` / `-` 图标按钮；正在忙碌的会话与目录组统一用蓝色高亮；附着说明收进 `?` 悬浮提示。
- Markdown 渲染兼容紧贴正文的标题与表格（如句号/冒号后未换行直接跟 `##` 或表格头），避免排版粘连。

## 2026-11-19

- 网页左侧可直接选文件夹并 `create-chat` 开启新会话，不必先跑命令行包装。
- 附着会话按工作目录折叠；可「移除」离开网页列表，Cursor 对话仍保留，同目录再开还能选旧会话。
- 同目录已有旧会话时，「开启 Agent」先提示使用旧的还是新建，避免误开第二条。
- 修复「浏览」文件夹对话框不出现：选择窗口改为独立进程置顶弹出，不再把结果从被重定向的控制台里读出来。
- 会话可以改名。没有名字时，列表用这条会话的第一句问题当标题。
- 流式 JSON 被折行时不再把整轮标成失败；断行会接回去，接不上的那一行跳过。
- 监控里「修改」步骤对 Write/Delete 也显示前后对比；「命令」步骤展示完整输入、退出码、stdout/stderr。
- 监控步骤详情统一成「发起 / 经过 / 结果」三段，各类工具都能顺着看完发生了什么。
- 输入框上方可以选择模型。选择会记在这条会话上，下一条消息用 `--model` 发给 Cursor CLI。

## 2026-11-16

- 页头可以在「图形化」和「纯文本」两种阅读方式之间切换。
- Cursor 回复支持 Markdown，包括表格，以及 Mermaid 流程图、时序图等图形。Windows 和 Linux 共用这套页面。
- Linux 包装命令改为 `cursor-web`，避免和 Cursor 自带的 `agent` 冲突。Windows 仍使用 `bin/agent.cmd`，命令名和只监听 `127.0.0.1` 的行为不变。
- Linux 控制台监听 `0.0.0.0:3080`。第一次打开网页设置密码，之后打开窗口要校验；Windows 不启用这套密码。
- 工具步骤点开可看更多滚屏：子代理走 `/api/session/:id/scroll`，本地缓存完整文本，避免 2 秒轮询把内容抖回短提示。

- 步骤详情只保留一条滚动条；监控面板里由 `#raw` 滚动，线程里由 `.scroll-log` 滚动。
- 顶部当前问题最多 3 行，超出在问题区内滚动；滚动条与下方聊天历史右缘对齐。
- 从控制台会话列表剔除误附着的 Cursor IDE 本机对话（`db3a475d`），避免和网页/CLI 会话混在一起。

## 2026-11-13

- 修复页面脚本多出一个 `}` 导致整页 JS 不执行，左侧会话列表和历史空白。
- 会话忙时继续发送会进入队列，不再把「正在处理」画成失败；远端仍忙时也会排队，空闲后自动发出。
- 对话区顶部固定当前问题；记录里保留用户气泡并用青色区分。
- 每轮展示顺序改为：问题 → 工具步骤 → 结论；结束后显示「本轮已结束」。
- 支持终止当前轮（Esc / 终止按钮）、输入历史上下键、CLI 选择题面板。

## 2026-11-12

- 控制台从 Agent SDK 代理改为本机 Cursor CLI 共用会话：网页消息走 `stream-json`，终端进度读 agent-transcripts。
- 支持多会话并行；同一会话同时只处理一条网页消息。
- `agent --continue` 按目录附着：本地记录 → 控制台会话 → 有 transcript 的 Cursor 会话。
- 历史只加载最近几轮，降低大 transcript 卡顿；流式增量合并，避免一字一气泡。
- 监控时间线：步骤耗时、可视化改动、类型过滤（修改 / 命令 / 读取等）。
- 发送快捷键 Alt+S，按钮上显示提示。
- 增加 Linux 支持：`bin/agent`、`bin/ensure-console.sh`、`start-console.sh`；Windows 路径保持不变。
- 忽略运行态文件：`cli-sessions.json`、`last-by-cwd.json`、`bin/last-launch.txt`。

## 更早

- 初版控制台发布到 GitHub：`mjico/AI-Agent-Web-Console`。
- 早期曾通过 Agent SDK `serve` 与多项目下拉切换；现已改为直接对接 Cursor CLI。
