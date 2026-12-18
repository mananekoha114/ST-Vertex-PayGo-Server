# ST Vertex AI PayGo Server Plugin

本项目是前端扩展 `ST-Vertex-PayGo` 的**配套后端插件（Server Plugin）**，为 SillyTavern（酒馆）及 Luker 提供 Google Vertex AI 的 **Standard、PayGo-only、Flex、Priority** 调度能力，并支持 **Google AI Studio 的 Standard 与 Flex** 服务层级及按对话、按脱敏凭证维度的 token 用量记录。

> ⚠️ **使用须知**：
> 1. 本项目**并非**通用的 Google API 外部反代，**亦不包含前端 UI**，必须配合前端扩展 [`ST-Vertex-PayGo`](https://github.com/mananekoha114/ST-Vertex-PayGo) 协同运行。
> 2. 已经过全面兼容性验证的环境：SillyTavern `1.16.0` / `1.17.0` / `1.18.0`，Luker ≥ `2.7.0`（支持源码、桌面端与 `@funnycups/luker` 全局 CLI）。
> 3. 本项目为社区独立开源插件，与 SillyTavern、Luker 官方团队或 Google Cloud 官方无商业隶属关系。

---

## Google OpenAI 兼容桥接

当前配套版本为 **v0.6.3（2026-12-19）**，通信协议为 **v3**。AI Studio 与 Vertex AI 原生通道均支持宿主 API 设置中的反向代理地址与 Luker「API 接入点 → Base URL」（兼容末尾 `/v1` / `/v1beta` / `/v1beta1` 等后缀归一化及免密反代），覆盖各服务层级、流式与非流式以及 Gemini 4 / Gemini Helium。支持 HTTP / HTTPS 和路径前缀（如 `https://proxy.example/gemini`），由宿主追加 API 版本与模型路径；代理启用时按宿主逻辑处理凭据。独立 OpenAI 兼容桥接仍使用下述官方端点（支持在 `global`、`us`、`eu` 上使用 Priority）。

0.5.0（2026-10-14）提供可选的本机 OpenAI 兼容入口，需配套 0.5.0 前端管理；仅支持 **SillyTavern / Luker，TauriTavern 不支持桥接**。从旧版本升级后，桥接首次仍需用户手动启用；成功启用后会保存设置，并在后续宿主启动时自动恢复。没有保存配置的用户默认关闭。

桥接对外提供 Chat Completions 请求，默认转发到以下 Google 官方 OpenAI 兼容端点：

- AI Studio：`https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`，使用宿主保存的 Gemini API key。
- Vertex AI：`https://{region}-aiplatform.googleapis.com/v1/projects/{project}/locations/{region}/endpoints/openapi/chat/completions`；`global` 使用 `aiplatform.googleapis.com`，`us` / `eu` 多地区使用 `aiplatform.{us|eu}.rep.googleapis.com`，由宿主保存的服务账号换取 OAuth access token。

Vertex 可选择 `mode: "gemini"` 网关，将 OpenAI 请求转换为同一绑定项目、区域和凭据下的原生 `generateContent` / `streamGenerateContent`，再将 Google JSON/SSE 转为 OpenAI JSON/SSE。AI Studio 保持原生 OpenAI 兼容转发，不提供网关或桥接层级策略。Vertex Express/API key 认证暂不支持。桥接不跟随 HTTP 重定向，不自动重试、换账号或失败回退其他协议。官方端点的使用不构成账号安全、免封或合规保证。

### 管理与调用

已登录用户通过宿主路由管理自己的桥接：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/plugins/vertex-paygo/openai-bridge` | 读取自己的状态、地址和桥接 key |
| POST | `/api/plugins/vertex-paygo/openai-bridge` | 启用、关闭、手动更新固定连接或轮换 key |
| GET | `/api/plugins/vertex-paygo/openai-bridge/logs` | 读取当前用户的桥接 API 日志 |
| POST | `/api/plugins/vertex-paygo/openai-bridge/logs/clear` | 清空当前用户的桥接 API 日志 |

POST 请求示例（配置中没有 Google 凭据明文）：

```json
{
  "enabled": true,
  "connection": {
    "source": "vertexai",
    "model": "gemini-2.5-pro",
    "authMode": "full",
    "region": "global"
  }
}
```

`secretId` 可选择宿主已保存的凭据。未指定时在启用阶段绑定当前凭据，不随主界面后续换号。`{"enabled": false}` 关闭并撤销访问；`{"enabled": true, "rotateKey": true}` 沿用已绑定连接并轮换桥接 key。

Vertex 管理配置还接受 `mode: "openai" | "gemini"`、`tierSource: "independent" | "follow"`、`tier: "standard" | "flex" | "priority"`。初次启用默认 `openai`、`independent`、`standard`；后续省略字段保留已选策略。切换到 AI Studio 自动恢复默认策略。策略更新会取消正在进行的桥接请求。

独立层级使用桥接保存的 `tier`。跟随主 API 时，每次请求读取当前登录用户在宿主中最近保存的设置：SillyTavern 或没有设置仓库的旧 Luker 使用用户目录的 `settings.json`；具备设置仓库的 Luker 使用绑定用户的可信账户 handle 从仓库读取，兼容文件、SQLite、MySQL、PostgreSQL 存储，仓库失败不回退陈旧文件。层级优先使用活动 Google 连接配置中的 `vertex-paygo` 状态，其次使用 `oai_settings.extensions['vertex-paygo']`；并要求已保存的 `main_api` 为 `openai`、来源为 `vertexai`。跟随仅同步层级及 PayGo-only，不改变桥接绑定的模型、区域或凭据。保存设置无法读取、超过 8 MiB、层级无效或来源不匹配均明确报错，不降级。界面状态返回 `effectiveTier`，读取失败时为 `null`，`tierError` 提供安全错误说明；此时仍可关闭或更改策略。

Vertex Flex 仅在 Gemini 网关模式可用，原生 OpenAI 模式拒绝 Flex；Flex 和 Priority 都要求桥接绑定区域为 `global`，插件不会自动修改区域。服务器独立构造 PayGo 头，Flex 带 `X-Server-Timeout: 1800`，生成总期限为 30 分钟（普通请求与模型目录为 180 秒）。Vertex 外部请求中的 `service_tier`、`serviceTier` 字段会被拒绝，客户端不能覆盖桥接策略。具体模型与项目是否支持该层级由 Google 判断。

管理状态包含 `debugLocalAccess`，默认 `false`。启用桥接时可一并提交该布尔值；已启用时用 `{"enabled": true, "debugLocalAccess": true}` 开启本机浏览器跨域调试，传 `false` 关闭。省略时保留原值；成功保存的调试设置会随桥接启动恢复，关闭桥接后重新启用默认关闭。调试设置更新同样会取消未完成请求。

启用后，默认返回固定 Base URL `http://127.0.0.1:18443/openai/v1`。调用方使用独立桥接 key 作为 Bearer 凭据，调用 `GET /models` 或 `POST /chat/completions`。模型别名 `st-current` 表示**桥接绑定模型**，并非实时主聊天模型。调用者也可显式选择合法的 `gemini-*` 模型；Vertex 会添加 `google/` 前缀。

### 固定端口

首次启动按以下优先级解析桥接配置目录并读写 `st-vertex-paygo-bridge.json`：`ST_VERTEX_PAYGO_DATA_DIR` → `<宿主 dataRoot>/vertex-paygo` → 宿主根目录（兼容自动读取旧根目录配置并在可写时迁移；只读目录下自动回退使用内存默认端口 `18443` 而不阻断启动）：

```json
{ "port": 18443 }
```

需要更换端口时编辑该文件，填写 1024–65535 的整数并重启宿主。同一台电脑运行多个宿主实例时，为它们选择不同端口。配置无效或端口被占用时，桥接明确报错，不自动选择随机端口；主聊天 PayGo 传输仍可工作。桥接只监听 `127.0.0.1`，不开放外网监听配置。主聊天内部传输继续使用独立动态端口。

### 专用 API 日志

桥接启用后自动记录持有效桥接 key 的调用。前端“桥接 API 日志”可以手动刷新、展开查看和清空；日志读取及清空仅使用当前 ST/Luker 登录用户的目录，不向 Debug 浏览器开放。

日志位置：`<当前用户目录>/vertex-paygo/openai-bridge-logs.json`。重启保留，最新请求在前；最多保留 50 条及 20 MiB，超过时淘汰最早记录。每个正文最多捕获 1 MiB，超过会标记截断。包含时间、路径、HTTP 状态、耗时、原始请求、转发请求、客户端响应及错误；Gemini 网关中转发正文是原生 Gemini 格式，上游原始正文单独记录，客户端响应为 OpenAI 格式。SSE 保留相应事件原文，模型发现另显示 Google 原始分页正文。中断与未接收完整的请求体有单独标记。

这些日志**包含提示词及模型输出**，与主聊天的无正文诊断日志不同。不记录认证头，已知桥接 key、实际使用的 Google token/key 及已持有的服务账号私钥会脱敏，包括按 ID 选择的凭据和捕获边界处的凭据片段。识别出 JSON 转义后的凭据时会省略整个正文字段；嵌套转义过深或末尾转义不完整时也会保守省略，并显示原因。普通正文保留原文；这不是通用敏感信息检测，正文里用户自行填写的其他敏感内容仍属于原文。无有效 key 的请求不能归属到用户，不写入用户日志。日志写入失败不会影响 API 调用；磁盘繁忙时待写队列有界（每用户 4 条、全局 16 条），超出会跳过记录，因此不是保证无遗漏的审计系统。

### 模型目录

`GET /openai/v1/models` 每次查询绑定提供商的官方模型目录，并返回 OpenAI 格式的 `data` 数组，包含 `st-current`、绑定模型及发现的 Gemini 模型。不使用 PayGo 支持名单限制选模，也不发送生成请求探测模型。

- AI Studio：`GET https://generativelanguage.googleapis.com/v1beta/openai/models`，使用绑定 key 的 Bearer 认证。
- Vertex Full：`GET https://{regional-host}/v1beta1/publishers/google/models?view=PUBLISHER_MODEL_VIEW_FULL&listAllVersions=true&pageSize=100`，使用绑定服务账号的 OAuth；`global` 使用 `aiplatform.googleapis.com`，`us` / `eu` 多地区使用 `aiplatform.{us|eu}.rep.googleapis.com`，其余单区域使用 `{region}-aiplatform.googleapis.com`。跟随 `nextPageToken` 遍历分页，不跟随任意上游 URL。
- 仅返回合法 Gemini 模型名称，过滤 embedding、Live、原生音频、TTS 专用名称并去重；不把目录内部 `versionId` 拼成调用 ID。Vertex 返回 `google/gemini-*`，AI Studio 返回 `gemini-*`。
- 目录不代表项目、区域或生成接口的调用权限保证。调用端可直接在 `model` 指定具体名称，实际支持由 Google 校验；生成接口按桥接选择的模式固定。
- 查询错误直接返回，不用静态列表掩盖失败。目录查询也受鉴权、取消、并发与总超时限制；最多读取 100 页、累计 8 MiB，超过限制明确报错，不返回截断名单。

模型目录路由不受网关模式或层级影响。参考：[AI Studio 模型发现](https://ai.google.dev/gemini-api/docs/openai#list_models)、[Vertex 官方模型目录](https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/rest/v1beta1/publishers.models/list)。

### 生命周期与隔离

- 使用独立的固定端口回环监听器，不提供外网监听。本机命令行、SDK、ST/Luker 插件及其他服务均可持桥接 key 调用，不限定客户端软件。
- 默认不允许浏览器跨域。`debugLocalAccess` 开启后，仅允许 `http(s)://localhost`、`http(s)://127.0.0.1`、`http(s)://[::1]` 的任意端口来源；不允许 `null`、`file://` 或公网来源。预检不要求 Bearer，但实际请求必须匹配已开启 Debug 的用户 key，不共享其他用户的调试权限；不开放管理接口 CORS。
- 每个宿主用户使用独立连接和随机桥接 key。请求只使用该用户绑定的 Google 凭据；不转发调用方的认证头、Cookie 或自定义上游地址。
- 连接配置和桥接 key 按用户保存在 `vertex-paygo/openai-bridge-state.json`（原子写入，文件权限 0600，读取上限 16 KiB）；成功开启后，宿主下次启动会从可信启用用户列表自动恢复，无需打开浏览器，地址和 key 保持不变。关闭会保存关闭状态，无旧文件默认关闭。恢复失败保持实际关闭并记录安全错误，可在管理界面重新配置或关闭以清除启动记忆；不会改用其他凭据。具名凭据保留固定 ID，旧式无 ID 凭据只保存 SHA256 指纹，恢复时必须匹配。此文件不保存 Google API key、OAuth token 或服务账号私钥；桥接 key 本身可调用该用户绑定的 Google 接口，应按敏感文件保护。关闭、手动更新连接或轮换 key 都会取消对应未完成请求；关闭和轮换还会撤销旧 key。
- 显式选择的凭据不存在时拒绝，不回退其他账号。宿主不能提供活动凭据 ID 时，使用私有凭据快照；检测到活动凭据改变或删除后停止请求，需手动更新连接。
- 请求体上限 16 MiB，每用户最多 4 个、全局最多 16 个并发请求；从接收请求起总时限为 180 秒，包含流式输出。下游取消会终止上游生成传输。Google JSON/SSE 响应内容和错误状态直接返回；专用 API 日志记录请求与响应正文，和不记录正文的主聊天诊断日志分开。
- 宿主的 Vertex OAuth 辅助函数不支持取消：超时或取消后，尚未结束的认证仍占用并发名额，直到认证结束；轮换 key 或重新启用不会重置名额。若宿主认证永久挂起，需重启宿主释放名额。取消的调用不会在认证结束后发起生成请求。
- 默认不继承主聊天层级设置（仅 Vertex 显式选择“跟随主 API”时同步层级）。桥接的 `/chat/completions` 请求以 `chatId: null`、`requestOrigin: 'bridge'` 旁路计入当前用户的「按凭证」用量账本，不会混入单个对话的「按对话」账本。调用插件提供的官方兼容参数由上游判断是否支持。

参考：[AI Studio 官方兼容协议](https://ai.google.dev/gemini-api/docs/openai)、[Vertex AI 官方兼容协议](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/start/openai)。

---

## 为什么需要此后端插件？

SillyTavern 与 Luker 原生请求管道并未对外暴露 Google 专有的 PayGo 调度层级标头与请求体参数。为了在**不侵入式篡改宿主源码、不破坏原生密钥安全存储机制**的前提下实现层级调度，必须采用前后端分离协作架构：

- **前端扩展**：负责在连接面板提供可视化的层级选择 UI，校验前置约束并持久化用户偏好。
- **后端插件（本项目）**：
  - **原生凭据复用**：直接经由宿主内部凭据上下文获取已配置的 Vertex AI / AI Studio 认证信息，无需二次配置或搬运密钥；
  - **动态标头/参数注入**：在代理转发阶段注入 Google 专用的调度标头或顶层参数；
  - **本地安全回环**：绑定宿主机 `127.0.0.1` 动态端口进行数据流转与参数二次校验；
  - **对话与凭证用量记录**：旁路读取响应中的用量元数据，按用户保存对话与脱敏凭证维度的用量和当次价格快照，不保存提示词或模型内容；
  - **合并审计日志**：持久化保存当次运行周期的安全排错日志，支持管理员前端在线调取与离线排查。

---

## 环境要求

- **宿主程序**：SillyTavern ≥ 1.16.0 或 Luker ≥ 2.7.0（兼容 `luker` 与 `@funnycups/luker`，含源码、桌面端与全局 CLI）
- **运行环境**：Node.js ≥ 20（Luker 桌面端可使用内置运行时）
- **前置依赖**：宿主内已配置可用的 Vertex AI（Express 快速密钥模式或 Service Account 服务账号均可）或 Google AI Studio
- **配套组件**：本插件与 `ST-Vertex-PayGo` 前端扩展推荐同步更新至 **0.6.3**（通信协议 **v3**），更新后重启酒馆并刷新前端页面

> 💡 **启动防御机制**：插件启动时会自动对宿主的 `package.json` 与 `src/endpoints/google.js` 进行静态完整性校验。若宿主版本过低或核心路由被第三方破坏，插件将主动终止初始化以防引发未定义崩溃。

---

## 安装说明

推荐使用前端仓库提供的[一条命令自动安装与更新脚本](https://github.com/mananekoha114/ST-Vertex-PayGo/blob/main/INSTALL.md)。若手动安装（Luker 桌面端与 `@funnycups/luker` 全局 CLI 请将下述 `<宿主根目录>` 替换为对应的 Luker 数据目录）：

1. 彻底关闭 SillyTavern 或 Luker 运行进程。
2. 将**本项目（后端插件）**放置于宿主根目录下的 `plugins` 文件夹中：
   ```text
   <宿主根目录>/plugins/ST-Vertex-PayGo-Server/
   ```
3. 将**配套前端扩展**放置于对应的第三方扩展目录下（Luker 桌面端与全局 CLI 为 `<Luker 数据目录>/extensions/third-party/ST-Vertex-PayGo/`）：
   ```text
   <宿主根目录>/public/scripts/extensions/third-party/ST-Vertex-PayGo/
   ```
4. 确认宿主根目录下的 `config.yaml` 中开启了插件支持：
   ```yaml
   enableServerPlugins: true
   ```
5. 重新启动宿主程序（本项目为零 npm 外部依赖，即装即用）。
6. 进入酒馆前端面板，若 PayGo 栏目内显示“`Server Plugin 已就绪`”，即说明前后端通信建立成功。

---

## 核心架构与工作流程

```text
[前端扩展] ------(1. /prepare 申请预检)------> [本后端插件] (签发一次性 Ticket + 临时 Token)
                                                   |
[酒馆/Luker 内部] <--(2. 请求发往本地 127.0.0.1 代理端口)--+
       |
  (3. 校验 Ticket/Token + 动态注入调度参数)
       |
       v
[Google 官方服务端] (Vertex AI / AI Studio)
```

1. **预检与鉴权校验**：前端发起会话生成前，首先调用后端的 `/api/plugins/vertex-paygo/prepare` 预检端点。
2. **凭据预留与签发**：插件在内部按用户校验模型、区域与层级后，在总并发池与单用户限额内预留票据槽位，从宿主提取对应用户的认证信息。成功后签发一张**5分钟有效期、单次核销作废**的一次性票据（Ticket）及随机 Bearer Token，并回传专有的本地回环监听端点。
3. **中继与参数重组**：宿主向该本地地址发起实际生成请求，插件校验请求合法性后立刻核销票据，按所选层级追加参数，带 `Content-Length` 转发给 Google 官方接口或宿主中填写的反向代理，响应保持流式。Standard 不追加 PayGo-only、Flex 或 Priority 参数，也不改变认证方式和区域。
4. **用量记录**：插件在不阻塞响应的情况下解析 SSE 或 JSON 的累计 `usageMetadata`。解析失败、响应过大或压缩响应不会破坏原始响应，而会把记录标为 `incomplete`。

*(注：代理接口严格限定本地回环 `127.0.0.1` 访问，即使宿主部署于云端服务器，外部网络也无法穿透访问代理端口，从架构层面杜绝滥用。)*

---

## 调度参数注入规则

### 1. Google Vertex AI
针对 Vertex AI 模式，请求将被注入相应的专用请求标头：

| 选中的服务层级 | 自动注入的 HTTP Request Header |
| :--- | :--- |
| **开启 PayGo-only** | `X-Vertex-AI-LLM-Request-Type: shared` |
| **Flex** | `X-Vertex-AI-LLM-Shared-Request-Type: flex`<br>`X-Server-Timeout: 1800` |
| **Priority** | `X-Vertex-AI-LLM-Shared-Request-Type: priority` |

- `PayGo-only` 可与 `Flex` 或 `Priority` 自由叠加（同时注入两组标头）；
- **Standard 且未勾选 PayGo-only** 也通过插件代理，以便捕获用量；插件不为它追加任何层级标头或请求体字段；
- **区域与多地区端点路由**：官方直连时，`global` 发往 `aiplatform.googleapis.com`，单区域（如 `us-central1`）发往 `{region}-aiplatform.googleapis.com`，`us` / `eu` 多地区数据驻留端点发往 `aiplatform.{us|eu}.rep.googleapis.com`（路径均保留 `/projects/{project}/locations/{region}/...`，Gemini 4 在转发阶段改写为 `v1beta1`）。`us` / `eu` 仅允许 **Full（服务账号 JSON）** 认证（携带显式 `secret_id` 时先按宿主密钥库推断真实凭据类型），Express API Key 模式在 `us` / `eu` 下以 `400 VERTEX_MULTI_REGION_REQUIRES_FULL_AUTH` 明确拦截。

### 2. Google AI Studio (Standard / Flex)
Google AI Studio 的 Standard 与 Flex 模式复用相同的预检机制、鉴权助手、内存票据池与本地 HTTP 转发管道，端点直接面向 `generativelanguage.googleapis.com`：
- **Flex 请求体改写**：代理阶段仅在内存中缓冲受严格尺寸限制的 JSON 请求体，剥离原有的 `serviceTier` 并强制重构注入顶层字段 `service_tier: "flex"`；
- **Standard 原样转发**：请求体原样转发，不添加服务层级参数；
- **流式透传**：下行数据继续保持无损流式响应（SSE），复用 `X-Server-Timeout: 1800` 等超时防护；
- **规则限制**：不注入 Vertex 专属标头。AI Studio 下任何附带 Priority 或 PayGo-only 的组合均会在预检阶段被直接拦截拒绝。

### 3. 宿主反向代理（AI Studio / Vertex AI）
宿主 API 设置中填写了反向代理时，两种来源都改为转发到该反代，票据绑定反代的完整 origin 与路径前缀：
- **与原生请求一致**：路径沿用宿主生成的结果（AI Studio 为 `{反代}/{版本}/models/...`，Vertex 为 `{反代}/v1/publishers/google/models/...`）。AI Studio 的代理密码作为第一个查询参数 `?key=` 发送（为空时同样发送），Vertex 使用宿主给出的 `Authorization: Bearer`。`User-Agent` 与 `Accept` 沿用宿主调用回环时的取值，缺失时补 node-fetch 默认值；不发送 `Accept-Encoding`，以便采集用量。
- **请求体整体发送**：所有请求先在尺寸上限内读完请求体，再带 `Content-Length` 发出，不使用分块上传。部分反代会拒绝分块请求，或为其预留全部请求体上限，导致并发请求被拒。
- **凭据**：代理启用时由宿主决定凭据，插件不改用 Google 官方密钥。Luker 的 AI Studio 在代理密码为空时按宿主逻辑回退到已保存的密钥，插件照样转发。
- **模型名**：以 `gemini-` 开头（不分大小写）且不含 `/ \ ? # %`、空白或控制字符的名称均可交给反代，最长 256 个字符；官方端点仍只接受官方模型 ID。
- **层级参数**：与官方端点相同。Vertex 的 Flex / Priority 仍要求区域为 `global`，反代需透传 `X-Vertex-AI-*` 请求头；Vertex 上的 Gemini 4 只改写反代基址之后的版本段为 `v1beta1`。
- **错误处理**：不跟随 3xx 重定向；Gemini 4 通道的上游错误信息会隐去代理密码。

## 对话与凭证用量账本

`prepare` 协议版本 3 支持可选的 `usageChatId`、`usageOrigin`（`chat | chat-background | background`）和 `usagePrice`。价格以 USD/百万 token 为单位，由前端传入；后端不内置或猜测价格，并为每次请求保存不可变快照。未知价格传 `null`。成功预检会返回独立随机的 `usageId`，它与一次性认证 Ticket 无关。

账本以追加式 JSON Lines 存放在当前宿主用户目录的 `vertex-paygo/usage-ledger.jsonl`，不会像运行日志一样在启动时清空，也不会为了写入新记录而重写全部历史。缺少 `usageChatId` 的无对话后台请求与 OpenAI 兼容桥接的 `/chat/completions` 请求同样写入账本（`chatId: null`，分别标记 `requestOrigin: 'background'` 与 `'bridge'`），并附带脱敏后的凭证元数据 `credentialId` / `credentialLabel`（如 `secret:<key>:<id>`、`legacy:<key>`、`proxy:<origin + pathname>`，绝不记录原始密钥、私钥或代理密码），供前端「按凭证」总账本汇总对比而不会混入单对话记录。

**数据恢复点**：插件启动、界面实际更新前及执行恢复前，会为有变化的用量账本和桥接配置保存本机快照，按宿主 `backups.common.numberOfBackups` 保留份数轮换。PayGo 面板中的“恢复数据”可选择当前用户的快照，确认后重启生效；恢复前保留原文件。快照包含当时的桥接开关与访问 key，应按敏感配置保管。它不是持续备份，不重复备份聊天、Google 凭据或日志；Luker 完整 ZIP 选择“设置”可带走快照，导回后再在 PayGo 中选择应用。限制、接口及失败恢复见[数据备份说明](docs/data-backups.md)。

`GET /api/plugins/vertex-paygo/usage` 只根据已认证用户自己的目录读取账本（`chatId` 本身不是访问凭据，无真实用户目录的匿名请求无法读取），支持以下查询模式与可选 `from` / `to` 时间范围过滤：
- `scope=chat`（默认）：`?chatId=...&limit=200&cursor=...&from=...&to=...` 分页读取指定对话（每页默认 200 条、最多 500 条，游标固定首页快照避免翻页漂移），或 `?chatId=...&ids=<id1>,<id2>,...` 按 `usageId` 批量精确直查（单次最多 50 个 ID，不可与分页或时间参数混用）；
- `scope=credential`：`?scope=credential&credentialId=...&from=...&to=...&limit=200&cursor=...` 按凭证（含未归因记录 `__unassigned__`，省略 `credentialId` 时返回该用户全部记录）分页查询主对话、后台与桥接用量；
- `scope=catalog`：`?scope=catalog&from=...&to=...` 返回该用户的历史对话目录与脱敏凭证汇总目录。

记录状态为 `pending`、`complete`、`incomplete` 或 `failed`。只有捕获到有效 `usageMetadata` 才会标为 `complete`；缺失用量不会按 0 token 或 0 费用处理。新进程首次访问账本时会立即把上个进程遗留的 `pending` 记录持久化为 `incomplete`。非流响应使用增量 JSON 扫描，只保留顶层 `usageMetadata`；大型模型内容不会进入账本缓冲。单个超限 SSE 事件会被跳过，后续事件仍会继续检查。

---

## 运行日志系统

Gemini 4（`gemini-4-neon`、`gemini-4-hydrogen`、`gemini-4-carbon`、`gemini-4-argon` 与 `gemini-4-argon-cyber-permissive`）通过插件原生接口生成时，也会在 ST/Luker 的服务端控制台输出类似宿主 Google 接口的调用信息：`Google AI Studio request:` 或 `Google Vertex AI request:`、非流式 `response:`，以及流式开始、完成、失败或取消状态。完成摘要包含耗时、结束原因与汇总用量；流式输出不逐帧打印或为日志缓存回复正文。请求与非流式响应正文使用 `console.debug`，可见性跟随宿主日志等级；**这些控制台正文包含提示词和模型输出**。仅打印转换后的 Gemini 正文，不打印认证头、代理地址或凭据；签名与续传 token 从控制台副本中移除。错误摘要只记录错误码等元数据，不打印原始异常。此行为不向下述诊断文件写入正文；更新服务端插件后需重启宿主生效。

自 0.3.0 起，插件维护统一的结构化诊断日志 `st-vertex-paygo.log`，目录按 `ST_VERTEX_PAYGO_LOG_DIR` → `ST_VERTEX_PAYGO_DATA_DIR` → `<宿主 dataRoot>/vertex-paygo` → 宿主根目录顺序解析；若目标目录只读或不可写，日志模块会降级为禁用并打印一次警告，不阻断插件初始化。

```text
<ST_VERTEX_PAYGO_LOG_DIR | ST_VERTEX_PAYGO_DATA_DIR | 宿主 dataRoot/vertex-paygo | 宿主根目录>/st-vertex-paygo.log
```

- **覆盖策略**：每次启动宿主或重新加载插件时自动覆写初始日志，不保留上一周期的旧内容（浏览器刷新不影响日志文件）。
- **格式规范**：采用 UTF-8 JSON Lines 格式，每一行记录包含标准时间戳、来源标签（`server` / `client`）、日志等级、事件标识符与安全脱敏上下文。
- **空间配额与防爆保护**：
  - 单文件容量硬上限为 **5 MiB**，达到上限后停止追加写入，彻底防止长期挂机占满磁盘空间；
  - 客户端通过 API 上报的日志最大占用 **2 MiB** 独立空间；
  - 针对非法预检与匿名探针等低级警告，设定了独立的 2 MiB（或总容量 40%）噪声预算，耗尽后自动阻断此类日志，确保为核心业务排错留足写入空间。
- **接口安全与权限隔离**：
  - **严格权限控制**：诊断日志包含全局会话元数据，日志读取端点 `GET /api/plugins/vertex-paygo/logs` 仅对拥有**管理员权限**的已登录会话开放，并显式禁用下游缓存；
  - **受限上报通道**：客户端日志通过 `POST /api/plugins/vertex-paygo/logs/client` 接入，要求专有 MIME 类型 `application/vnd.st-vertex-paygo.client-log+json`，在 JSON 解析前执行 4 KiB 字节硬拦截，仅允许录入预设白名单枚举值，严禁上报任意自由文本或复杂对象。
- **诊断日志脱敏**：此通用诊断日志不记录 Google 鉴权 Token、API Key 原文、服务账号私钥、Ticket 原文、代理 Token、生成提示词（Prompt）、模型生成回复及错误堆栈。桥接专用 API 正文日志独立存储，见上述桥接说明。

---

## 安全机制与多租户隔离

- **本地专属监听**：服务只监听 `127.0.0.1`；主聊天内部传输使用动态端口，桥接使用固定端口，不向局域网（0.0.0.0）或公网开放。
- **一次性票据防护**：票据生存期限制为 5 分钟，且具备单次核销特性，伴随高熵 Bearer Token 二次认证。
- **用户级限流与熔断**：全局默认最大保留 256 张活动票据，单用户最多持有 32 张未消费票据；单用户限制每分钟最多 30 次签发预检。配额在读取昂贵的 Google 认证前先行扣减，认证失败即刻退还槽位。
- **纯内存运行**：Google 鉴权缓存、临时 Token 与主聊天票据状态完全基于内存，进程终止或重启立刻销毁；桥接启用配置及其独立访问 key 按上述方式持久保存。
- **密钥安全与显式 ID 解析**：
  - AI Studio 模式下，指定的 `secret_id` 必须严格在宿主凭据库中匹配当前用户归属，查无此 Key 时直接报错中断，**坚决不回退到默认密钥**；
  - Vertex Express/Full 的 `secret_id` 同样按当前用户及 ID 严格读取；找不到时返回错误，不回退默认密钥。Vertex Full 使用宿主导出的 JWT/OAuth 辅助函数为所选 Service Account 鉴权，并从同一份凭据取得项目 ID；宿主缺少这些窄接口时会明确拒绝。未指定 ID 时继续使用宿主默认认证。
- **请求内容清洗与白名单约束**：
  - 严格仅放行 POST JSON 格式请求（单个 Payload 上限 500 MiB）；
  - 目标主机名强匹配 Google 官方 API 域名，坚决不跟随上游 30x 重定向；
  - 仅透传 `Content-Type`、`Authorization`、`X-Goog-Api-Key` 及插件自有的 PayGo 必需标头，彻底剔除无关字段。

---

## 明确不支持的使用场景

- ❌ 非 Gemini 系列的模型（如 Vertex 内托管的 Claude、Llama、Mistral 等）。
- ❌ 不兼容 Gemini 原生接口的第三方中转/中继 API；宿主反向代理须提供与 Google 相同的路径与格式。
- ❌ 将 Flex / Priority 与具体区域节点（Regional Endpoints）混用。
- ❌ 在插件中另行配置上游地址；反向代理只读取宿主 API 设置中的地址与代理密码。
- ❌ 将本插件的回环端口暴露给公网，作为多人共用的公开反代服务。

---

## 常见问题 (FAQ)

### Q: 启动服务时提示兼容性错误？
**A**:
1. 检查插件部署目录是否为酒馆根目录下的 `plugins/ST-Vertex-PayGo-Server/`；
2. 确认宿主版本是否满足基线要求（SillyTavern ≥ 1.16.0 / Luker ≥ 2.7.0）；
3. 检查宿主核心文件 `src/endpoints/google.js` 是否存在，或是否被其他侵入式插件修改。

### Q: 没有生成 `st-vertex-paygo.log`？
**A**: 插件按 `ST_VERTEX_PAYGO_LOG_DIR` → `ST_VERTEX_PAYGO_DATA_DIR` → `<宿主 dataRoot>/vertex-paygo` → 宿主根目录顺序解析日志位置。若目标目录处于只读文件系统或无写入权限，日志模块会自动降级为禁用并在控制台输出一次提示，不会阻断插件正常启动；如需排查日志，请检查对应目录权限或指定可写的 `ST_VERTEX_PAYGO_LOG_DIR`。

### Q: 前端显示“协议或传输方式不匹配”？
**A**: 说明前后端通信契约版本脱节。请确保前端扩展与本后端插件同步更新到兼容版本（当前两端协议主版本号需保持一致为 `3`，传输模式统一为 `loopback-http`）。

### Q: Flex 模式下长时间无生成响应？
**A**: Flex（弹性计费）层级在 Google 服务端遵循空闲排队执行原则。后端插件已针对 Flex 自动放宽上游超时保护至约 31 分钟，这属于官方预期特性，请耐心等待 Google 算力调度返回。

### Q: 无法调取或导出诊断日志？
**A**: 日志端点设有访问控制，仅允许具备管理员权限的会话读取。请确保前端账号具有对应权限，且网络路径上的反向代理未拦截该接口。

---

## 面板内组件更新

前端扩展面板可由管理员检查并执行组件更新，规则与命令行更新入口一致：前后端**各自独立**跟随自己的跟踪分支与发布 tag（tag 名称不必相同），保护本地修改、先下载校验再备份替换、不自动降级。一个组件缺失或不能更新时只报告原因，另一个照常更新；会让前后端通信协议版本不一致的更新会被暂缓（`UPDATER_PROTOCOL_MISMATCH`）。不需要系统 Git、不需要 npm、不需要停宿主；替换后需重启宿主才能加载新版本，面板会明确提示这一点。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/plugins/vertex-paygo/update` | 逐个检查组件并报告将要发生的变化，不写入任何安装目录 |
| POST | `/api/plugins/vertex-paygo/update` | 开始更新，立即返回 `202`，替换在后台继续 |
| GET | `/api/plugins/vertex-paygo/update/status` | 正在运行任务的阶段与上次结果 |

三个接口都要求管理员会话，写操作另由宿主的 CSRF 中间件保护。`/health` 的 `capabilities.updater` 缺省表示后端版本过旧，`false` 表示当前会话不是管理员，`true` 表示面板可用。版本规则、事务与恢复边界见 [docs/in-app-updates.md](docs/in-app-updates.md)。

宿主的 `enableServerPluginsAutoUpdate` 与 Luker 自带的扩展更新按钮是另外两条通道，本功能不修改它们；需要固定版本的用户应自行关闭宿主自动更新，否则宿主启动时可能把插件拉离配套 tag。

---

## 协议契约与第三方扩展协作

面向第三方扩展与运维部署的完整协议规范见 [docs/protocol-and-extensions.md](docs/protocol-and-extensions.md)，涵盖：

- 运行时目录环境变量（`ST_VERTEX_PAYGO_DATA_DIR`、`ST_VERTEX_PAYGO_LOG_DIR`、`<dataRoot>/vertex-paygo`）、旧配置迁移与只读降级；
- `protocolVersion: 3` 契约：`/prepare`（含 AI Studio `base_url`、Vertex `us`/`eu` 多地区 REP 路由与 `vertexMultiRegions` 能力声明、`usageOrigin` 来源标记、取消释放语义）及 `GET /usage`（`scope=chat | credential | catalog`、`from`/`to` 时间区间与 `?ids=` 批量直查）；
- Native Gemini 4 签名信封（`st-vertex-paygo-tool:v1:`、`st-vertex-paygo-text:v1:`）与跨路由行为说明；
- 流式请求响应头发送前（非 2xx JSON）与发送后（SSE `data: {"error": ...}`）的错误边界约定；
- 前端 `window.STVertexPayGo`（`apiVersion: 1`）公开协作接口及多轮工具接力接入示例。

---

## 本地测试

进行二次开发或校验当前环境的兼容性时，可在插件根目录下运行内置测试套件：

```bash
node --test
```

---

## 开源协议

本项目采用 **[Mozilla Public License 2.0 (MPL-2.0)](LICENSE)** 协议开源。在二次修改并分发本项目源文件时，必须严格遵守 MPL-2.0 相关的源码同协议开源及作者版权署名规范。
