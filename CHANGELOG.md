# 更新日志

## 0.6.3 · 2026-12-19 · Gemini Helium、cache_control、us/eu Priority 支持与 Luker Base URL 完整兼容

与前端 `v0.6.3` 配套正式发布，通信协议保持 **v3**。请与前端同时更新，然后重启宿主并刷新页面。

### Gemini Helium 与 `gemini-4-helium`

- 将 `gemini-helium` 与原样透传别名 `gemini-4-helium` 加入共享 Gemini 4 名单（`src/gemini4-models.cjs`），覆盖原生生成接口、续传传输、Vertex `v1beta1` 重写与 OpenAI 兼容桥接。
- 支持 Helium 5 档推理强度（最低档映射 `MINIMAL` 并保持 `includeThoughts: false`，最高档映射 `XHIGH`）。

### `cache_control` 关闭缓存写入与缓存写入用量捕获

- `/prepare` 协议新增可选 `cacheControl`（`default | off`），`/health` 与 `/prepare` 新增 `supportsCacheControl` / `supportsCacheWritePricing` 能力声明，`/prepare` 校验并接受扩展 `usagePrice` 缓存写入定价字段。
- 当 `cacheControl === "off"` 且目标为 Gemini 4 / Helium 模型时，在回环代理、Gemini 4 续传全跳数及 OpenAI 兼容桥接（`extra_body.google.cache_control`）中统一注入顶层 `"cache_control": { "mode": "off" }`，并记入用量账本；旧版 Gemini 3 / 2.5 模型不注入。
- `usage-capture.cjs` 扩展捕获 `cacheWriteTokenCount` 及常见上游写入 token 别名（含 OpenAI 兼容输出中的 `prompt_tokens_details`）。

### Vertex AI `us` / `eu` 多地区 Priority PayGo

- 在 `src/vertex-regions.cjs`、`src/protocol.cjs` 与 `src/bridge-tier.cjs` 中开放 Vertex AI **Priority PayGo** 对 `us` 与 `eu` 多地区端点的支持（含 OpenAI 兼容桥接，官方直连仍要求 Full 服务账号认证并路由至 `aiplatform.{us|eu}.rep.googleapis.com`）；Flex 仍仅限 `global`，单区域端点仍拒绝 Priority。
- `/health` 与 `/prepare` 新增 `vertexPriorityMultiRegions: ['us', 'eu']` 能力声明。

### Luker Base URL 归一化与 Vertex AI `base_url` 兼容修复

- 在 `src/upstream-proxy.cjs` 与 `src/target-policy.cjs` 中对齐 Luker `normalizeProviderBaseUrl` 规则，兼容末尾带 `/v1`、`/v1beta`、`/v1beta1`、`/v1alpha`、`/v2`、`/chat/completions` 或模型端点后缀的 `base_url` / `reverse_proxy`，并在票据内锁定唯一命中的 `effectiveReverseProxy`（严格保持同源限制且兼容原版 SillyTavern 原样拼接）。
- `protocol.cjs`、`st-runtime.cjs` 与 `target-policy.cjs` 全面支持 **Vertex AI** `base_url`（复用 Express Key、Full Service Account OAuth 带 `/projects/{project}/locations/{region}/...` 路径、或免密反代），并允许 AI Studio / Vertex AI 免密 `base_url`（保留显式 `secret_id` 缺失与官方端点无鉴权头拦截）；补齐 `proxyCredential` 对 Vertex `x-goog-api-key` 的报错脱敏。

## 0.6.2 · 2026-12-02 · 多维账本与凭证归因、Vertex 多地区 REP 路由、Gemini 4 边界加固与新版 Luker 兼容

与前端 `v0.6.2` 配套发布，通信协议保持 **v3**。建议与前端同时更新，然后重启宿主并刷新页面。

### 凭证维度归因、桥接 / 无对话记账与多维账本检索

- 在 `src/st-runtime.cjs` 中解析脱敏凭据元数据 `{ credentialId, credentialLabel }`：反向代理规范化为 `proxy:<origin + pathname>`（移除认证信息、查询串、锚点与尾斜杠，绝不记录代理密码）；官方 Google 密钥优先读取 `SecretManager` 槽位生成 `secret:<key>:<id>`（显式 `secret_id` 按实际命中的密钥桶归属），旧版扁平结构回退为 `legacy:<key>`；`credentialLabel` 最长保留 120 个字符，若包含原始密钥或服务账号私钥则强制置为 `null`。
- `/prepare` 接受可选 `usageOrigin`（`chat | chat-background | background`）；缺少 `usageChatId` 的无对话后台请求同样写入账本（`chatId: null`），记录 `credentialId`、`credentialLabel` 与 `requestOrigin`。
- OpenAI 兼容桥接的 `/openai/v1/chat/completions` 新增旁路用量捕获（`OpenAIUsageCapture`，不保留正文、不修改转发请求体字节）：Gemini 网关模式捕获原始 `usageMetadata`，官方兼容模式归一化 OpenAI `usage`（`candidatesTokenCount` 扣除 `reasoning_tokens` 避免重复计数），以 `chatId: null`、`requestOrigin: 'bridge'` 写入对应凭证账本。
- `GET /api/plugins/vertex-paygo/usage` 扩展支持：
  - `scope=chat`（默认）：支持 `ids=<id1>,<id2>,...` 批量精确直查（单次最多 50 个 ID，`O(k)` 索引）以及 `from` / `to` 时间范围筛选；
  - `scope=credential`：按可选 `credentialId`（含 `__unassigned__`）与 `from` / `to` 分页查询跨对话、后台与桥接请求；
  - `scope=catalog`：返回当前用户的历史对话目录与凭证汇总目录；`/health` 新增 `capabilities.credentialUsage: true`。

### Vertex AI us / eu 多地区 REP 端点与 Full 认证校验

- 新增 `src/vertex-regions.cjs`：官方直连时将 `us` 与 `eu` 统一路由到 Google Representative Endpoints `aiplatform.{us|eu}.rep.googleapis.com`（路径保留 `/projects/{project}/locations/{us|eu}/...`），覆盖回环生成代理、上游目标白名单（含 Gemini 4 `v1beta1` 重写）、OpenAI 兼容桥接、Gemini 转换网关及 `/v1beta1/publishers/google/models` 模型发现。
- 官方直连下的 `us` / `eu` 请求强制要求 **Full（服务账号 JSON）** 认证，Express API Key 模式以 `400 VERTEX_MULTI_REGION_REQUIRES_FULL_AUTH` 明确拦截；携带显式 `secret_id` 时先按宿主密钥库推断真实凭据类型（Flex / Priority 仍优先返回 `409 GLOBAL_REGION_REQUIRED`）。
- `/prepare` 与 `/health` 新增 `vertexMultiRegions: ['us', 'eu']` 能力声明，供前端识别旧版 v3 服务端并在转发前提示升级。

### Gemini 4 预填充拦截、低推理档抑制与接口加固

- 原生 Gemini 4 通道仅在显式续写请求（`type === 'continue'` 或 `continue_prefill`）遇到末尾 `model` 轮次时追加续写指令；普通生成请求若以 `model` 轮次结尾（非 `single` 单用户消息后处理），直接返回 `400 GEMINI4_PREFILL_UNSUPPORTED`，不再静默改写为英文续写提示。
- 当 `reasoning_effort` 为 `off`、`none`、`min` 或 `minimal` 时，保持 `thinkingLevel: 'LOW'` 并强制设置 `thinkingConfig.includeThoughts: false`，抑制多余的原生思考摘要。
- 转发前剥离工具声明中的 OpenAI `tool.function.strict` 字段；非流式响应补齐标准化的 `choices[0].finish_reason` 与顶层 `usage` 摘要；完整协议说明见新增的 [docs/protocol-and-extensions.md](docs/protocol-and-extensions.md)。

### 运行时目录解耦与 Luker 新版兼容

- 新增 `src/runtime-paths.cjs`，使运行日志 `st-vertex-paygo.log` 与桥接端口文件 `st-vertex-paygo-bridge.json` 解耦 `process.cwd()`：按 `ST_VERTEX_PAYGO_LOG_DIR` / `ST_VERTEX_PAYGO_DATA_DIR` → `<宿主 dataRoot>/vertex-paygo` → 宿主根目录顺序解析，内置符号链接防护、旧根目录配置自动迁移，并在只读文件系统下降级而不阻断启动。
- 兼容 Luker 的 `makersuite` 自定义 `base_url` 配置。
- 识别新版作用域包名 `@funnycups/luker`（与 `luker` 同样优先通过 `src/storage/index.js` 存储仓读取已保存设置），并在面板内更新器（`src/updater/locations.cjs`）中支持 Luker 桌面端与全局 CLI 的解耦工作区目录及安全边界校验（见 [docs/in-app-updates.md](docs/in-app-updates.md)）。

## 0.6.1 · 2026-11-18 · Carbon / Hydrogen / Neon、宿主反向代理与 Vertex OAuth

与前端 `v0.6.1` 配套发布，协议升级为 **v3**，包含下方 0.6.1-pre1 的全部修复。

### Gemini 4 Carbon、Hydrogen 与 Neon

- `gemini-4-carbon`、`gemini-4-hydrogen` 与 `gemini-4-neon` 加入共享模型名单 `src/gemini4-models.cjs`。原生生成接口、续传传输、Vertex `v1beta1` 目标放行与反代分派都覆盖这些模型。
- `/prepare` 响应新增 `nativeGemini4Models`，前端据此在改写请求前拒绝本服务端不支持的模型。
- Hydrogen：宿主的最高推理档位映射为 `XHIGH`，其他模型仍为 `HIGH`；自动档不发送档位，使用模型默认值（Hydrogen 为 `HIGH`）。Vertex 的 Hydrogen 请求设置 `thinkingConfig.prefixMismatchBehavior: DROP`，较早轮次或系统提示词与签名签发时不同时不再返回 HTTP 400；AI Studio 的 `ThinkingConfig` 没有该字段，不会发送。
- Hydrogen 的非流式单段上限为 65,536，续传传输不假定单段上限，无需修改。
- Neon（尚未上线，提前接入）：最高推理档位保持 `HIGH`，Vertex 请求同样设置 `prefixMismatchBehavior: DROP`，AI Studio 不发送。Google 公布 Neon 的档位与签名规则后再按官方文档调整。

### 宿主反向代理

- 回环代理为 AI Studio 与 Vertex AI 都转发到宿主 API 设置中的反向代理，取代此前仅支持 AI Studio 的实现。`/prepare` 不再以 `UPSTREAM_PROXY_UNSUPPORTED` 拒绝 Vertex 的 `reverse_proxy` / `proxy_password`。
- 反代收到与宿主原生请求相同的请求：AI Studio 的代理密码以 `?key=` 传递（为空也发送），Vertex 保留 `Authorization: Bearer`；沿用宿主的 `User-Agent` 与 `Accept`，缺失时使用 node-fetch 的默认值；去掉 `Accept-Encoding`，以便用量采集读取未压缩的正文；请求体在现有上限内缓冲后带 `Content-Length` 发出。
- 修复分块上传与 ais2api 等反代的冲突：这类反代会为长度未知的请求体按 `request_bytes*4` 预留准入额度，并在整个生成期间占用，导致流式生成期间的第二个请求返回 429 `memory_budget`；`request_bytes` 达到 64 MiB 后，每个请求都会如此。
- 代理模式接受宿主原生转发的模型名（`gemini-` 前缀不分大小写，允许大小写混合或带后缀的别名）。两种来源的票据都绑定已保存的反代 origin 与路径前缀，Gemini 4 的 Vertex 目标在反代前缀之后改写为 `v1beta1`。反代错误中的密码会被隐去。Vertex 的 Flex 与 Priority 仍要求 `global` 区域。
- 反代语义集中在 `src/upstream-proxy.cjs`；`test/reverse-proxy.test.cjs` 取代 `test/ai-studio-proxy.test.cjs`。

### Vertex OAuth

- 官方 Vertex Full 端点不再调用宿主不透明的 `getAccessToken`，改用专用 OAuth 客户端 `src/vertex-oauth.cjs`，区分本地服务账号校验 / 签名与远端令牌交换：
  - 服务账号无效：400 `VERTEX_INVALID_SERVICE_ACCOUNT`。
  - 上游 500–504 与 429：保留原状态码（`VERTEX_OAUTH_UPSTREAM_ERROR` / `VERTEX_OAUTH_RATE_LIMITED`）；其他异常状态、意外重定向和无效响应返回 502。
  - 超时：504 `VERTEX_OAUTH_TIMEOUT`；套接字 / DNS 失败：502 `VERTEX_OAUTH_NETWORK_FAILED`。
  - Google OAuth 以 JSON 拒绝：400 `VERTEX_OAUTH_REJECTED`，错误详情经过脱敏。
  - 以上都不会以 HTTP 401 返回，避免触发 SillyTavern 的 Basic 认证。
- 访问令牌按用户目录与服务账号摘要缓存在内存中：提前 5 分钟刷新，并发请求合并为一次交换，下游 Vertex 返回 HTTP 401 时自动作废，进程退出时清理。
- 当前密钥缺失时返回 400 `GOOGLE_SECRET_MISSING` / `VERTEX_SECRET_MISSING`。请求提供显式 `secret_id` UUID 时，在 Vertex 的各类密钥中查找并推断 Express 或 Full 模式。
- 诊断日志白名单加入安全的 OAuth 诊断字段。Vertex OAuth 的 5xx 与网络失败按普通优先级记录，不再归入低优先级预算。

### 宿主控制台日志

- Gemini 4 原生调用在 ST / Luker 服务端控制台输出 `Google AI Studio request:` / `Google Vertex AI request:`、非流式 `response:`，以及流式开始、完成、失败或取消状态；完成摘要包含耗时、结束原因与汇总用量。
- 请求与非流式响应正文使用 `console.debug`，可见性跟随宿主日志等级，**包含提示词与模型输出**。不打印认证头、代理地址与凭据，签名与续传 token 从控制台副本中移除，流式输出不逐帧打印。`st-vertex-paygo.log` 诊断文件仍不记录正文。

### 升级说明

- 协议升级为 **v3**，v2 前端会以 `PROTOCOL_MISMATCH` 被拒绝。需与前端同时更新，然后重启宿主并刷新前端页面。

## 0.6.1-pre1 · 2026-10-23 · 预发布：Argon 不出字修复

预发布版本，与前端 `v0.6.1-pre1` 配套，协议保持 v2。

### Argon 流式输出

- 原生 Gemini 接口的流式响应改为 `Cache-Control: no-store, no-transform` 并附 `X-Accel-Buffering: no`。SillyTavern 1.16–1.18 在 `server-main.js` 全局挂载 `compression()`，而它会压缩 `text/event-stream`；此前每一帧都被缓冲到生成结束才送达浏览器。
- 新增专门的宿主流式测试 `npm run test:host-streaming`：在真实 SillyTavern 的 express、compression 与 body-parser 中运行回环代理、Gemini 4 续传和原生接口，逐帧确认流式数据在 Google 发出下一帧前已到达客户端，并用宿主自己的 `getStreamingReply` / `tryParseStreamingError` 解析结果。另含去掉 `no-transform` 的对照用例，以及 Google 拒绝、思考耗尽预算、续传中途失败三种场景。`PAYGO_ST_ROOT` 指定宿主目录，`PAYGO_REQUIRE_HOST=1` 时缺少宿主即失败。GitHub Actions 工作流 `Host streaming` 在 SillyTavern 1.16.0 / 1.17.0 / 1.18.0 与 Node 20 / 24 上运行。

### Gemini 4 Argon 诊断

- Google 上游错误保留 HTTP 状态、`status` 与经过脱敏、截断的 `message`（`GEMINI4_UPSTREAM_HTTP_ERROR`，附 `details`）；原生接口按宿主可读的 `error.message` 格式返回，并把上游 401 映射为 400，避免重置宿主 Basic 认证。
- 流式输出开始后的失败以 SSE 错误事件结束，不再直接断开连接。
- 结束时没有正文：`MAX_TOKENS` 返回 `GEMINI4_OUTPUT_BUDGET_EXHAUSTED`，其他原因返回带 `details.reason` 的 `NATIVE_GEMINI_EMPTY_RESPONSE`。
- AI Studio 以 `MAX_TOKENS` 加续传令牌标记单次请求上限时，若累计用量仍低于请求预算则沿用同一预算续传；Vertex 仍只按 `CONTINUATION` 续传。

### 前后端独立更新

- 面板内更新器不再要求前后端 tag 同名，两个组件各自跟随自己的跟踪分支与发布 tag。
- 组件缺失、不是 Git 检出、有本地修改或下载失败时，只把该组件报告为 `missing` / `blocked`（附 `code` 与 `reason`），另一个组件照常检查和更新；检查结果新增 `partial` 字段。全部组件都不能更新时仍以 `UPDATER_COMPONENT_BLOCKED` 失败且不替换任何文件。
- 新增协议守卫：比较两个组件更新后的 `PROTOCOL_VERSION`，暂缓会让两者不一致的一侧（`UPDATER_PROTOCOL_MISMATCH`），避免前端判定后端不可用、无法再通过面板修复。规则与前端命令行安装器一致，详见 [docs/in-app-updates.md](docs/in-app-updates.md#protocol-guard)。
- 移除 `UPDATER_TAG_MISMATCH`。

## 0.6.0-hotfix1 · 2026-10-22 · 前端热修复配套版本

- 与前端 `v0.6.0-hotfix1` 配套发布，后端代码与 0.6.0 相同，协议保持 v2。安装器要求前后端选中同名 tag，因此需要这个配套 tag。
- 前端将单条回复费用的默认位置恢复为头像下方，详见前端仓库的 [CHANGELOG](https://github.com/mananekoha114/ST-Vertex-PayGo/blob/main/CHANGELOG.md)。

## 0.6.0 · 2026-10-22 · 反向代理、Argon 与面板维护

### AI Studio 反向代理

- AI Studio 原生请求支持宿主填写的反向代理地址与代理密码；Standard / Flex 与 Gemini 4 均保留流式转发和用量采集，代理优先于官方密钥及显式 secret ID。
- 支持 HTTP / HTTPS 与路径前缀，按请求票据绑定代理基址、模型、API 版本、动作及流式参数，并在转发前再次校验；诊断日志不记录代理地址和密码。

### Gemini 4 Argon 原生请求

- 新增同源接口 `POST /api/plugins/vertex-paygo/native-gemini/generate`，复用宿主的 Gemini 提示词转换与安全设置序列化 `gemini-4-argon` / `gemini-4-argon-cyber-permissive` 请求；宿主缺少所需转换函数时返回 `INCOMPATIBLE_SILLYTAVERN`，不会静默降级。
- 长输出按 continuation token 多段续传：流式逐段转发，非流式合并全部片段；每段保留原始 `max_tokens`，并按每段最终 usage 汇总用量。中断、缺失或重复续传令牌、超出续传次数及缺少终止原因都会明确失败。
- Vertex 的 Argon 请求在校验票据目标后允许使用 `v1beta1`，其他模型仍只允许 `v1`；原有目标、票据、凭证与服务层验证保持不变。
- `/health` 的 `capabilities` 与 `/prepare` 响应新增 `nativeGemini4` 字段；前端依据准备结果发送 Argon 请求，旧服务端会提示升级，不会回退到缺少思考配置的请求。前端兼容行为见前端仓库的 [GEMINI4.md](https://github.com/mananekoha114/ST-Vertex-PayGo/blob/main/GEMINI4.md)。

### 面板内配套更新

- 前端面板新增管理员专用的组件更新入口：检查两个组件、把同一配套 tag 应用到前后端、替换前备份、失败回滚，效果与命令行的更新入口一致。
- 更新在宿主运行中完成，不依赖系统 Git 与 npm：isomorphic-git 以打包产物入库，用户仍不需要安装任何依赖；`npm run vendor:check` 会在产物与固定版本不一致时失败。
- 版本规则沿用安装器：`main` 追随最近可达 tag、其他分支追随自身提交、同一提交多 tag 按版本决胜、已装版本领先时不降级、本地修改与本地提交默认阻止、组件被阻塞则整体不更新。
- 默认通道与安装器共用可校验规则：当前检出分支优先于旧记录，一次 `--mode commit` 不会固定 main 的后续默认策略；同时核对标签检出的分离 HEAD，避免错误地跳过必要切换。
- 更新前覆盖异步祖先校验、未跟踪文件保护与配套标签检查；准备全程持有安装锁，激活前重新核对安装状态，拒绝路径软链接和损坏的通道记录。补充真实 Git 对照、进程中断及备份恢复测试。
- 适配 Luker APK 的独立数据目录：配置目录与实际加载的后端位置吻合时，在同一数据存储内暂存、备份和替换；每轮操作使用一份目录快照，继续拒绝越界、混合存储根与软链接。
- 目录以运行宿主已解析的参数为准，支持自定义配置路径并避免未启用的根配置干扰更新；下载前拒绝会把活动数据、配置或恢复材料随组件移走的布局。
- 新增三条管理员接口 `GET/POST /api/plugins/vertex-paygo/update` 与 `GET /api/plugins/vertex-paygo/update/status`，并在 `/health` 的 `capabilities` 中增加 `updater` 字段。规则与恢复边界见 [docs/in-app-updates.md](docs/in-app-updates.md)。
- 宿主的 `enableServerPluginsAutoUpdate` 与 Luker 自带的扩展更新按钮不受影响，也不会被本功能修改；固定版本的用户需自行关闭宿主自动更新。

### 用户数据恢复点

- 在启动、界面实际更新前和恢复前，为有变化的用量账本与桥接配置保存快照，沿用宿主每用户备份目录和保留份数轮换，不新增运行时依赖。
- PayGo 面板可选择自己的恢复点并安排下次重启应用，也可取消待恢复请求；替换失败回滚，中途退出后在下次启动恢复原文件。现有代码更新备份和版本规则保持原状。
- 新增数据快照元数据与恢复接口，以及 `capabilities.dataBackups`。覆盖范围、恢复桥接 key 的影响与宿主 ZIP 使用方式见 [docs/data-backups.md](docs/data-backups.md)。

### 升级说明

- 与前端同步更新到 **0.6.0**，协议仍为 v2。需更新两个组件、重启宿主并刷新前端页面。
- 面板内更新本版才首次提供，从 v0.5.x 升级时请使用命令行更新入口或宿主的插件管理界面；之后的版本可在面板内更新。
- Vertex 自定义反代与独立 OpenAI 兼容桥接的行为保持原状。

## 0.5.1 · 2026-10-16 · 请求失败诊断配套版本

- 与前端 v0.5.1 配套发布，更新插件版本标识，协议保持 v2。
- 前端在准备或参数校验失败时终止生成，保留本插件返回的错误码、消息及 HTTP 状态，不再由失败兜底请求触发二次 CSRF 错误。
- 服务端认证、票据和回环代理行为沿用 v0.5.0。

## 0.5.0 · 2026-10-14 · Google OpenAI 兼容桥接

- 发布前后端配套 0.5.0（沿用预发布渠道）；从仅内存保存的旧版桥接升级后需首次手动启用，已有持久化配置继续使用，之后按保存状态自动恢复。桥接仅支持 SillyTavern/Luker，不支持 TauriTavern。
- 按用户原子保存桥接开启状态、固定连接、访问 key 与协议/层级/debug 设置；ST/Luker 启动后自动恢复，无需打开浏览器。关闭状态也会保存，未配置用户默认关闭；恢复失败保持关闭并可清除启动记忆，旧式凭据指纹变化时拒绝换号。
- Vertex 桥接新增用户可选的 Gemini→OpenAI 网关，使用已绑定项目、区域、模型与服务账号，转换原生 JSON/SSE；AI Studio 保持原有 OpenAI 转发行为。
- Vertex 层级可独立选择或逐请求跟随已保存主 API 的层级/PayGo-only；原生 OpenAI 模式拒绝 Flex，Flex/Priority 要求 global，Flex 网关期限延长到 30 分钟。
- 桥接层级由服务端设置决定，拒绝 Vertex 调用方的 service_tier/serviceTier 覆盖；跟随设置失败明确报错，不降级、不换凭据或连接；网关日志分别保留 Gemini 转发正文、Google 原始响应及 OpenAI 客户端响应。
- 安全审查修复：补全具名凭据、JSON 转义和截断边界的日志脱敏；认证超时、取消或轮换 key 后仍保留未完成 OAuth 的并发名额。
- 请求体、模型目录和日志捕获改为固定块累积，避免大量微小数据块放大内存对象开销；增加异常上游断流与认证生命周期回归测试。
- 增加按用户控制的 localhost 浏览器 CORS Debug 选项，默认关闭，实际请求继续要求桥接 key。
- 模型列表接入 AI Studio 官方 OpenAI 目录及 Vertex 官方 Publisher Model 分页目录，保留官方 OpenAI 生成转发路径。
- 为 ST/Luker 增加默认关闭、按用户隔离的本机 `/openai/v1` 入口及已登录用户管理接口。
- 默认转发 Google AI Studio 与 Vertex AI 官方 OpenAI 兼容端点；支持 AI Studio key 和 Vertex 服务账号 OAuth，不支持 Express、不执行失败回退。
- 支持固定连接、`st-current` 别名、JSON/SSE 透传、访问 key 轮换和撤销；重启后恢复已成功保存的开启状态。
- 增加请求体、并发、超时和取消保护；不转发调用方凭据，不将桥接调用记入主聊天费用账本。

## 0.4.0 · 2026-09-22 · 对话用量与 Standard 代理

- 协议升级到 v2；Vertex AI 与 Google AI Studio 的 Gemini Standard 请求可经安全回环代理，且不注入 PayGo-only、Flex 或 Priority 参数。
- 透明解析流式 SSE 和非流 JSON 的累计 `usageMetadata`，支持拆包并保持原响应字节不变；缺失、截断、压缩或解析失败会留下明确的不完整记录。
- 新增按 SillyTavern 用户目录隔离、跨重启持久化的追加式 JSONL 对话用量账本，以及已鉴权、带稳定快照游标分页的 `GET /usage?chatId=...` 接口。
- `prepare` 新增 `usageChatId`、USD/百万 token 价格快照和独立随机 `usageId`；未知用量或价格不会被当作零费用。
- Vertex Express/Full 显式密钥 ID 通过宿主密钥存储和窄认证辅助函数严格适配；缺少所需接口或所选密钥时 fail closed，不会静默使用其他凭据。

## 0.3.1 · 2026-09-16 · 凭据与资源隔离修复

- AI Studio 严格按当前用户及 `secret_id` 选取密钥，缺失时不回退默认凭据。
- 为票据增加单用户额度、每分钟签发限速和认证前容量预留，防止单用户占满共享池。
- 为失败预检和未认证回环请求设置独立日志预算，保留有效请求的诊断空间。
- 修复票据及挂起认证预留过期后的额度释放，补充隔离与失败场景回归测试。

需同步更新前端扩展并重启酒馆。Vertex Express/Full 的显式密钥 ID 暂不支持，会明确报错拦截；未指定 ID 时保留原有认证方式。
