# Rust 重写浏览器池 MCP：CDP 生态技术选型调研

> 调研时间：2026-12-15。所有 star / 提交时间 / 版本号均为当日实测（GitHub API、crates.io API）。
> 结论性数字标注来源；推测标注「推断」。

## 0. 一句话结论

**不要用 chromiumoxide。自己写一个 ~600 行的薄 CDP 客户端（tokio + tokio-tungstenite），用 `Target.attachToTarget(flatten:true)` 每 agent 一个 BrowserContext/Target，MCP 层用 rmcp 3.x。**
这是 Rust 生态里所有真正做「低延迟 agent 浏览器」的项目的一致选择（agent-browser 56k★、browser-control 3.1k★、navigera 都是自研 CDP 层）。

---

## 1. Rust CDP 客户端现状对比

### 1.1 数据表（2026-12-15 实测）

| 库 | ★ | 最近提交 | 最新版本 | 下载量 | pipe | flatten session | 事件流 | 二进制帧 | 结论 |
|---|---|---|---|---|---|---|---|---|---|
| **chromiumoxide** `mattsse/chromiumoxide` | 1458 | 2026-04-03 | **0.9.1**（2026-02-25） | 6.81M 总 / 2.70M 月 | ✗ | ✓ | ✓ `Handler` trait + futures Stream | ✗（仅 JSON text） | 功能全但 8 个月无提交、编译重、无 pipe |
| **headless_chrome** `rust-headless-chrome` | 2967 | 2026-06-11 | **1.0.22**（2026-06-11） | 3.77M 总 / 619k 月 | ✗ | 部分（`Tab`） | 弱（同步 channel） | ✗ | 同步阻塞 API，不适合 daemon 多路复用 |
| **rust-cdp**（`firefox-devtools/rust-cdp`） | 26 | **2019-03-28** | — | **crates.io 上不存在该 crate（404）** | — | — | — | — | **已死，排除** |
| chromiumoxide 活跃 fork | 最高 `0xchasercat/chaser-oxide` ★278，2026-09 推送 | — | — | — | ✗ | — | — | — | forks 基本是个人分支，没有一个在解决 pipe/延迟问题 |
| **cdp-use-rs** `netkn001` | 13 | 2026-04-17 | — | — | 未知 | 声称有 | 声称有（stream） | ✗ | 2026 新库，类型安全 codegen，太年轻 |
| **cdpkit-rs** `yie1d` | 4 | 2026-08-24 | — | — | — | — | ✓ stream-based | — | 玩具级 |
| **cdp-rs** `oh0123` | 9 | 2026-07-27 | — | — | — | — | — | — | 玩具级 |
| **cdp-protocol** `dreygur` | 6 | 2026-12-09 | — | — | — | — | — | — | 极新，未验证 |
| **auto_generate_cdp** `mdrokz` | 22 | 2025-12-13 | — | — | — | — | — | — | 只是 CDP 规格代码生成器（chromiumoxide 已有同类） |

来源：
- https://crates.io/crates/chromiumoxide ／ https://api.github.com/repos/mattsse/chromiumoxide
- https://crates.io/crates/headless_chrome ／ https://api.github.com/repos/rust-headless-chrome/rust-headless-chrome
- https://github.com/firefox-devtools/rust-cdp （最后一次提交 2019-03-28）；`https://crates.io/api/v1/crates/rust-cdp` 返回 `crate rust-cdp does not exist`
- https://github.com/mattsse/chromiumoxide/forks?sort=stargazers

### 1.2 关键发现：真正的生产项目都在「手写 CDP」，不用 chromiumoxide

这一节比 star 数更重要——它说明库的抽象层和「每 agent 一个 context + 低延迟」目标不匹配。

| 项目 | ★ | 语言 | CDP 层实现 | 证据 |
|---|---|---|---|---|
| **vercel-labs/agent-browser** | **56310** | Rust | **自研**：`cli/cdp-protocol/` 里内置 `browser_protocol.json`(1.42MB)+`js_protocol.json`，build.rs 代码生成；传输用 `tokio-tungstenite` | `cli/Cargo.toml` 依赖只有 tungstenite/rustls/serde，无 chromiumoxide |
| **keon/browser-control** | 3163 | Rust | **自研 551 行** `src/cdp.rs`（tungstenite + 手写 session/attach），daemon 489 行，Chrome 生命周期 219 行 | https://github.com/keon/browser-control/blob/main/src/cdp.rs |
| **navigera**（PyPI 分发的 Rust 二进制） | — | Rust | 自研，直接 CDP，a11y 树 + `[ref=N]` | https://pypi.org/project/navigera/ |
| **gsd-browser** | 272 | Rust | 用 **chromiumoxide 0.9** | `Cargo.toml`: `chromiumoxide = "0.9"` |
| **aeroxy/chrome-devtools-cli** | 265 | Rust | 自研 tungstenite | `Cargo.toml`: tokio-tungstenite |

**可借鉴**：agent-browser 把 CDP 规格 JSON 打包进二进制做 codegen（类型安全 + 无运行时反射），browser-control 证明 550 行就能覆盖 attach/eval/截图/事件。
**应避免**：chromiumoxide 生成的绑定约 **6 万行**（官方文档原话：「the generated output is ~60K lines of rust code」https://docs.rs/chromiumoxide ），编译时间与二进制体积代价大，而我们要用到的命令不到 40 个。

### 1.3 chromiumoxide 的三个硬伤（针对本项目）

1. **不支持 `--remote-debugging-pipe`**：`src/browser/config.rs` 里端口是硬编码路径——`if !builder.has("remote-debugging-port") { builder.arg(Arg::value("remote-debugging-port", self.port)) }`，没有任何 pipe 分支（https://github.com/mattsse/chromiumoxide/blob/main/src/browser/config.rs ）。
2. **无二进制帧**：只有 JSON 文本。用户 2026 年还在提 CBOR 需求（issue #226 https://github.com/mattsse/chromiumoxide/issues/226 ），未实现。而 Chrome 的 pipe **已经支持 CBOR**（见 §2）。
3. **维护节奏**：0.9.1 之后 8 个月无提交，71 个 open issue。

它在 flatten session 上是合格**的：内部通过 `Target.attachToTarget{flatten:true}` 拿 `sessionId`，每条命令自动带 `sessionId`，并提供 `Handler`/`EventStream`（`Page::event_listener` 等）。**但这不是它独有的**——flatten 协议本身很简单，自己实现也就 40 行。

---

## 2. remote-debugging-pipe 传输

### 2.1 协议事实（读 Chromium 源码确认）

来源：`content/browser/devtools/devtools_pipe_handler.cc` / `.h`（ https://chromium.googlesource.com/chromium/src/+/main/content/browser/devtools/devtools_pipe_handler.cc ，镜像 https://github.com/chromium/chromium/blob/main/content/browser/devtools/devtools_pipe_handler.cc ）

- **fd 布局**：Chromium 侧构造 `DevToolsPipeHandler(read_fd, write_fd)`，POSIX 上约定 **读 fd 3、写 fd 4**（Qt WebEngine 镜像源码里就是 `const int kWriteFD = 4;`）。即：**父进程往 3 写（Chrome 读），从 4 读（Chrome 写）**。
- **分帧**：默认 `kASCIIZ` 模式——UTF-8 JSON + **单个 `\0` 结尾**，无长度前缀。
- **CBOR 模式**：`--remote-debugging-pipe=cbor` 切换到 CBOR 二进制（源码：`mode_ = str_mode == "cbor" ? kCBOR : kASCIIZ`，头文件注释 “Experimental (!) CBOR (RFC 7049) based binary format”）。这是**唯一的二进制帧选项**，且是 experimental。
- **缓冲区**：`kReceiveBufferSizeForDevTools = 100 * 1024 * 1024`（100MB 接收缓冲），`kWritePacketSize = 1 << 16`（64KiB 写分片）。
- **Windows 特殊**：同一份源码在 `IS_WIN` 下走 `read_handle_ = reinterpret_cast<HANDLE>(_get_osfhandle(read_fd))`，并特意装了一个 CRT invalid-parameter handler 以便 `_get_osfhandle` 失败时返回 `INVALID_HANDLE_VALUE` 而不是崩。**这意味着 Windows 上 Chrome 仍然按 CRT fd 号 3/4 取句柄**，父进程必须让子进程的 CRT fd 3/4 指向正确管道。

参考实现（分帧逻辑可直接抄思路）：Puppeteer `packages/puppeteer-core/src/node/PipeTransport.ts` —— `send()` 写 `message` 再写 `'\0'`；读侧累积 buffer、按 `indexOf('\0')` 切分、残留 `subarray` 留到下一轮。

### 2.2 各库支持情况

| 库/项目 | pipe 支持 |
|---|---|
| chromiumoxide | ✗（硬编码 port） |
| headless_chrome | ✗（同样走 `--remote-debugging-port`） |
| agent-browser（56k★） | ✗（WebSocket） |
| browser-control（3.1k★） | ✗（`--remote-debugging-port`） |
| navigera（Rust，性能标杆） | POSIX ✓ 默认；**Windows ✗**（官方说明：Windows 没有 pipe transport，用 job object 代替） |

navigera 原话（https://andrey-usa.github.io/navigera/benchmarks/results.md ）：
> The pipe is the default for two other reasons: it opens no TCP port that another local process could attach to, and Chrome exits when navigera dies (EOF on its command pipe), so a killed agent leaks no browser (`tests/edge_cases.rs`; **on Windows, which has no pipe transport here, a kill-on-close job object gives the same guarantee**).

### 2.3 自己实现的工作量评估

| 平台 | 需要做什么 | 估算 |
|---|---|---|
| POSIX | `Command::pre_exec` 里 `dup2` 两个 pipe 到 3/4；tokio 侧用 `tokio::net::unix::pipe` 或 `AsyncFd`；NUL 分帧读写 | **120–200 行**，1–2 天，风险低 |
| Windows | `Stdio` 只能表达 0/1/2，必须 **`CreateProcessW` + `STARTUPINFOEX` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`** 自己传两个可继承句柄，并保证子进程 CRT fd 3/4 可用（需要 `_open_osfhandle` 语义等价物的注入或让 Chrome 侧的 `_get_osfhandle(3)` 恰好命中）；再加 tokio `named_pipe` 双向读写 + 分帧 | **250–400 行 unsafe**，4–8 天，**风险高**，需要真机反复试错 |
| 跨平台分帧 + 命令复用 | 一个 `PipeTransport`（Sink/Stream 适配）+ 与 WS 版本共用上层 `CdpClient` | **100–150 行**，若 `CdpClient` 抽象成 `Transport` trait，pipe/WS 可互换 |

**建议**：把传输抽象成 trait（`async fn send(&mut self, msg) / async fn recv()`），**先做 WebSocket，pipe 作为 POSIX 优化后加，Windows 直接走 WS + Job Object**。这正是 navigera 的选择。

### 2.4 pipe vs port+WebSocket

| 维度 | pipe | port + WS |
|---|---|---|
| **启动速度** | A/B 实测（同 build 同 run，navigera）：cold start **0.18s vs 0.18s**，session **0.35s vs 0.38s**，差值在噪声内 | 同上；WS 握手本身约 **10ms** |
| **端口冲突** | 无端口 | 需要 `--remote-debugging-port=0` + 读 `DevToolsActivePort` 文件，或用固定端口池；多实例/并发下容易撞 |
| **安全** | 无监听面，本机其他进程无法 attach | **本机任意进程可 attach**（Chrome 甚至为此加了 `/json/version` 的 webSocketDebuggerUrl 暴露），需要额外防护 |
| **延迟（每命令）** | 本机 pipe 一次 write/read；实测同量级，差异 < 0.1ms 级 | 本机 loopback WS：一次 frame 编解码 + 可能 Nagle |
| **崩溃联动** | **EOF 自动杀死 Chrome**（父死 → 管道关 → Chrome 退出），天然不泄漏 | 需要 Job Object（Windows）/ process group（POSIX）自己保证 |
| **调试工具** | devtools 前端无法连接（`chrome://inspect` 不行） | 可直接用 DevTools 前端/第三方工具 |
| **实现成本** | 高（尤其 Windows） | 低（tokio-tungstenite，约 100 行） |

**结论**：pipe 的优势**不是速度**，是「无端口 + 生命周期绑定 + 无 attach 面」。延迟差异实测可忽略。
**Windows 优先的项目：不要为 pipe 付 4–8 天 unsafe 成本**，用 WS + Job Object(KILL_ON_JOB_CLOSE) 拿到同样的生命周期保证。

---

## 3. MCP 服务端：rmcp（官方 Rust SDK）

### 3.1 现状（2026-12-15 实测）

- crate：`rmcp` **3.14.0**（**2026-12-14** 发布，日更节奏），总下载 **65.2M**，近月 **38.3M**，仓库 `modelcontextprotocol/rust-sdk` ★4233，当日仍有提交。
- 追踪 **MCP 2026-07-28 draft**，同时兼容 2025-11-25 稳定版。
- 来源：https://crates.io/crates/rmcp ／ https://docs.rs/rmcp/latest/rmcp/ ／ https://github.com/modelcontextprotocol/rust-sdk

**Feature flags**（默认带 `server`+`macros`+`chrono`）：

| 能力 | 状态 |
|---|---|
| stdio server | ✓ `transport-io`，`rmcp::transport::stdio()` |
| tool 宏 | ✓ `#[tool]`（`macros` feature），参数用 `Parameters<T>` + schemars 自动生成 JSON Schema；支持 `annotations(read_only_hint=...)` |
| structured output | ✓ `CallToolResult.structured_content: Option<Value>`（另有 SEP-2322 的 `result_type`） |
| image content | ✓ `ContentBlock`（`CallToolResult.content: Vec<ContentBlock>`），base64 内联 |
| cancellation | ✓ 协议层 `notifications/cancelled`；client 侧 `RequestHandle::cancel` |
| 并发请求 | ✓ 服务循环对每个请求 spawn，多请求并行处理（**但见下方 #941 陷阱**） |
| resources / prompts | ✓ `#[prompt]` 宏 + resources 全套 |
| streamable HTTP | ✓ `transport-streamable-http-server`（`StreamableHttpService`），client 侧也有 |
| 其它 | auth/OAuth、elicitation、completions、subscriptions、TLS 后端可选 rustls/native-tls |

### 3.2 已知坑（必须知道）

**rmcp 的 stdio 传输在高并发大响应下会丢请求**——issue #941（2026）：「200 个并发 `tools/call`，每个 64KiB 响应，会丢 1 个以上的响应 id，60 秒超时也不恢复」。
根因（PR #947）：`AsyncRwTransport::receive()` 用 `read_until`，**不是 cancellation-safe**，在 service 循环的 `select!` 里被丢弃时，`line_buf.clear()` 会吃掉半行。修复方式是保留半行缓冲。
- https://github.com/modelcontextprotocol/rust-sdk/issues/941
- https://github.com/modelcontextprotocol/rust-sdk/pull/947

**对我们的影响**：浏览器工具经常返回 30–60KB 的 snapshot，且多 agent 并发。**必须锁定 ≥ 修复版本的 rmcp，并自己做并发压测**（200 并发 × 64KiB 是最小回归用例）。

### 3.3 最小 server 骨架

```rust
use rmcp::{ServiceExt, model::*, handler::server::wrapper::Parameters, tool, tool_router, tool_handler};
use schemars::JsonSchema;
use serde::Deserialize;

#[derive(Debug, Deserialize, JsonSchema)]
struct ClickArgs { agent_id: String, ref_id: String }

#[derive(Clone)]
struct Pool { /* Arc<DaemonClient> */ }

#[tool_router]
impl Pool {
    #[tool(description = "按 a11y ref 点击元素", annotations(read_only_hint = false))]
    async fn click(&self, Parameters(a): Parameters<ClickArgs>) -> Result<CallToolResult, McpError> {
        // 1. 把 agent_id 路由到该 agent 的 flatten sessionId
        // 2. Runtime.callFunctionOn 做 actionability 检查 + 取中心点
        // 3. Input.dispatchMouseEvent
        Ok(CallToolResult::success(vec![ContentBlock::text(format!("clicked {}", a.ref_id))]))
    }
    #[tool(description = "页面 a11y 快照（YAML + [ref=N]）")]
    async fn snapshot(&self, /* ... */) -> Result<CallToolResult, McpError> { todo!() }
}

#[tool_handler]
impl rmcp::ServerHandler for Pool {}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let service = Pool{}.serve(rmcp::transport::stdio()).await?;
    service.waiting().await?;   // stdout 只走协议，日志一律 stderr
    Ok(())
}
```

要点：`#[tool_router]` 生成 ToolRouter；`Parameters<T>` 自动出 schema；图片用 `ContentBlock::image(...)`；**stdout 绝对不能打日志**（会污染 JSON-RPC 帧）。

---

## 4. 先例分析（最关键的一节）

### 4.1 Google chrome-devtools-mcp（TypeScript，★63699，2026-12-14 仍在提交）

工具集按 src/tools/ 目录组织：input(click/fill/form/drag/hover/press_key/upload_file)、pages(navigate_page/new_page/close_page/select_page/list_pages)、snapshot、screenshot、network(list/get request)、console(list/get message)、script(evaluate_script)、performance(start/stop trace + analyze insight)、memory、css、emulation(cpu/network 节流)、lighthouse、screencast、extensions、pwa、webauthn、webmcp、logpoints、comments、thirdPartyDeveloper；另有 --slim 精简集。

snapshot 实现（src/TextSnapshot.ts，445 行）—— 最值得抄也最该改的地方：
1. 用 puppeteer 的 page.accessibility.snapshot({includeIframes:true, interestingOnly:!verbose})，底层就是 CDP Accessibility.getFullAXTree（packages/puppeteer-core/src/cdp/Accessibility.ts）。
2. 包了 10 秒超时（ACCESSIBILITY_SNAPSHOT_TIMEOUT_MS = 10_000），超时文案写的是「页面可能有 pending navigation 或 renderer 崩了」—— 说明大页面上它确实会卡到需要超时。
3. uid 生成：uniqueBackendId = loaderId + "_" + backendNodeId，用 Map 做跨 snapshot 的 id 复用（同节点 id 不变，agent 上一轮拿到的 ref 还能用）。这是关键设计。
4. 过滤 InlineTextBox（布局碎片、无 backendNodeId、不可操作）。
5. 需要子元素时用 DOM.describeNode{depth:-1, pierce:true} 收集 backendNodeId 集合（含 shadowRoots）。
来源：https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/src/TextSnapshot.ts

设计原则（官方 docs/design-principles.md，全文很短，值得整段照搬）：Token-Optimized · Small, Deterministic Blocks · Self-Healing Errors · **Reference over Value**（大资产返回文件路径或 resource URI，绝不内联原始数据流）。

性能教训（实测，见 §5）：每步 185ms、snapshot 24.9ms、click-large(60k 元素) 314ms。慢在 Playwright/Puppeteer 高层等待 + AX 全树 JSON 序列化 + MCP 包装。
可借鉴：uid 复用策略、Reference over Value、工具分类与 --slim 分层、自愈式错误文案。
应避免：Accessibility.getFullAXTree 全量 JSON（大页面 200KB+，还要客户端二次过滤）；每步固定 sleep；把 puppeteer 当传输层。

### 4.2 Playwright _snapshotForAI / ariaSnapshot

格式（https://playwright.dev/docs/aria-snapshots ）：YAML 树，一行一节点 `- role "name" [attr=value]`，缩进表示嵌套；"..." 精确名，/regex/ 模式；属性 checked/disabled/expanded/invalid/level/pressed/required/selected。模板是「约束」而非完整序列化（partial matching），对 agent 极友好 —— 不需要完整树也能表达意图。

实现思路：ariaSnapshot 在页面内用注入脚本（packages/playwright-core/src/server/injected/ariaSnapshot.ts）遍历 DOM 计算 role/name/属性，一次 Runtime.callFunctionOn 拿回字符串。相比 CDP AX 树：输出体积小一个量级、可精确控制 interesting 规则、可带 ref。

重大教训（必须避免依赖）：
- page._snapshotForAI() 是私有 API，已在 playwright-core 1.59.1 被移除，导致下游（openclaw）browser snapshot refs=aria 直接硬失败：https://github.com/openclaw/openclaw/issues/70158
- page.accessibility.snapshot()（公开 API）也在 Playwright 1.57 被移除，迁移到 ariaSnapshot。
- Playwright 公开 API 的 ariaSnapshot 不带 ref，agent 能读到树却无法据以操作，只能自己再编 selector —— 这正是我们用 Rust 自己做的核心理由：ref 必须是我们自己发的一等公民。

可借鉴：in-page 生成 + YAML 紧凑格式 + partial matching 语义 + [ref=N]。
应避免：依赖任何第三方私有 API；把 snapshot 做成「全量 DOM 序列化」。

### 4.3 browser-use（Python）

架构：BrowserSession（browser_use/browser/session.py）持有一个共享的 bubus.EventBus，外围 14 个 watchdog（DOM、截图、tab、下载、崩溃…）围绕事件总线采集 BrowserStateSummary（带数字索引的 DOM + 截图 + tab 列表 + 页面状态）。2025-08 起从 Playwright 重建为 raw CDP（直接订阅 CDP 事件），公开技术复盘列了具体失败模式。
来源：https://docs.browser-use.com/ ；https://github.com/sandgardenhq/dh-library/blob/main/content/en/browser-use/00-the-big-picture.md

性能现实（实测）：click-large（60k 元素页面）15.3 秒，snapshot 182ms，read-text 139ms。
可借鉴：事件总线 + watchdog 的心智模型（daemon 本身应是事件中枢，工具调用只是读快照）；raw CDP 的方向判断。
应避免：把状态采集做成 14 个并发轮询；Python/asyncio 每步开销；在 60k 元素页面上用 DOM 索引全量扫描。

### 4.4 navigera（Rust，PyPI 分发，性能标杆，2026-12-08 发布）

与本项目目标最接近的公开实现，逐条对照：
- a11y 树 + [ref=N] 句柄，动作走真实鼠标/键盘事件。
- 等待策略：ax/screenshot 前等「无 fetch/XHR 在飞 500ms」（上限 3s）；>5s 的请求（长轮询/流）不计；同一 URL 稳定重复拉取的轮询不计；动作自身触发的请求等它们 +100ms。可 --no-wait 关掉。
- 点击：滚到可见 → 等元素停止移动（CSS animation/transition 结束）→ 中心点发 trusted 鼠标事件 → 校验按压真的到达页面（Chrome 偶尔 ack 但不投递，例如切 tab 后），没到就重发一次，再不行退回 DOM 事件（synthetic_click 标记）。
- iframe：同源 iframe 偏移在页面内加；跨源 iframe 用 DOM.getContentQuads 拿框。
- 传输：POSIX 默认 pipe，Windows 用 WS + kill-on-close job object（见 §2.2）。
来源：https://andrey-usa.github.io/navigera/concepts/how-it-works.md ；https://andrey-usa.github.io/navigera/benchmarks/results.md

可借鉴：几乎全部 —— ref 方案、等待/稳定/命中校验的具体判据（给了阈值而不是「像 Playwright 那样」）、跨源 iframe 回退到 getContentQuads、Windows 上用 job object 替代 pipe。
应避免：它的一次命令一个进程（session 模式）在 MCP 场景不适用（我们常驻）。

### 4.5 Browserbase / Steel（商业浏览器服务）

Browserbase 架构（https://www.browserbase.com/blog/what-is-a-browserbase-browser ）：session 是单位 —— 每次 sessions.create() 启动全新 Chromium，附带默认 browser context（预置指纹/身份）、一个 CDP endpoint（session.connectUrl）、一个贯穿日志/网络/console/screencast/replay 的 session ID。内部链路：API gateway(Fastify) → Connect service（WebSocket 桥，把 CDP 流量代理到正确的 browser pod）→ Browser service（Chromium 生命周期/回收/崩溃恢复/内存管理）→ Identity（指纹/代理/CAPTCHA）→ Storage(S3) → Observability（live view / replay）。启动 <2 秒。

可借鉴：connectUrl 单一 CDP 入口（我们的 daemon 对每 agent 暴露一个虚拟 CDP 端点是自然抽象）；session 作为资源单位（= 现有 _agent_id）；live view/replay 作为一等能力（截图/screencast 走文件而非内联）。
应避免：中心化 WS 代理的额外 hop（本机不需要跨网络桥）。

### 4.6 已有的 Rust 版浏览器 MCP

| 项目 | 状态 | 说明 |
|---|---|---|
| yonaka15/cdp-mcp | ★4，2025-08 停更 | Rust CDP MCP server，玩具级 |
| navigera 自带 MCP server | 活跃（2026-12） | Rust，CLI 为主，MCP 是薄壳（https://andrey-usa.github.io/navigera/agents/mcp.md） |
| agent-browser(56k★) + agent-browser-mcp(TS,★15) | 活跃 | Rust CLI + TS MCP 薄包装，说明「Rust 内核 + MCP 外壳」可行且被采用 |
| BB-fat/browser-use-rs | ★44，2025-11 | Rust 版 browser-use，CDP + LLM，未成熟 |

结论：目前没有成熟的 Rust 浏览器池 MCP。这是空白，也说明 rmcp + 自研 CDP 是合理的先发路径。
---

## 5. 性能事实（公开实测数据，2026-12-01 同一次 CI run）

### 5.1 每操作中位数（warm session，同一 fixture，10 次取中位数）

来源：https://andrey-usa.github.io/navigera/benchmarks/operations.md （bench run 46640916395）

| op | navigera (Rust) | agent-browser 0.45 (Rust) | Playwright MCP 0.0.86 | Chrome DevTools MCP 1.14 | browser-use 1.0.9 |
|---|---|---|---|---|---|
| goto | 19.8 ms | 34.1 | 93.9 | 132.3 | 459.8 |
| fill | 4.2 | 7.0 | 11.5 | 233.8 | 157.4 |
| click | 6.4 | 6.7 | 557.3 | 240.4 | 232.3 |
| read-text | 1.2 | 2.1 | 504.1 | 205.5 | 139.4 |
| **snapshot** | **5.2** | 28.3 | 25.1 | 24.9 | 182.2 |
| **snapshot-first**（冷页面首次） | **20.5** | 51.4 | 43.5 | 53.0 | 229.6 |
| **click-large**（约 60000 元素 / 40 个 open shadow root） | **47.2** | 82.8 | **1962.3** | 314.5 | **15292.2** |
| form-batch（4 次调用） | 25.2 | 25.0 | 1085.8 | 896.9 | 205.9 |

读法：
- 单次 CDP 命令的真实成本在 0.2–0.5ms 量级（warm eval：navigera 0.20ms / go-rod 0.13ms / puppeteer 0.43ms / playwright-node 0.83ms）；表里 5–500ms 全是框架层（等待、locator 解析、MCP 包装、进程启动）。
- 同一个「点击」，Rust 直连 CDP 6ms，Playwright MCP 557ms —— 差 90 倍。收益不在「CDP 更快」，而在去掉 Playwright 的等待/解析/进程模型。
- 页面规模是放大器：60k 元素页面上 Playwright MCP 557ms → 1962ms，browser-use 15.3s。所以 ref/索引方案必须是 O(interesting nodes) 而非 O(DOM nodes)。

### 5.2 内存 / 启动（同一 run，Linux）

来源：https://andrey-usa.github.io/navigera/benchmarks/results.md

| driver | session | cold start | warm eval | 自身内存 |
|---|---|---|---|---|
| navigera (chrome-headless-shell) | 0.22 s | 0.06 s | 0.20 ms | **8 MB** |
| go-rod 0.116.2 | 0.31 s | 0.08 s | 0.13 ms | 12 MB |
| navigera (Chrome) | 0.35 s | 0.18 s | 0.29 ms | 8 MB |
| puppeteer-core 25.19 | 0.59 s | 0.36 s | 0.43 ms | 81 MB |
| playwright-core 1.65 (Bun) | 0.75 s | 0.47 s | 0.71 ms | 113 MB |
| playwright-core 1.65 (Node) | 0.84 s | 0.53 s | 0.83 ms | **142 MB** |

这是「极低内存」目标的直接依据：Rust 直连 8MB vs Node+Playwright 142MB，差约 17 倍（不含 Chrome 本体）。

agent 工具链对比（每步 wall / snapshot 耗时 / 体积 / 1000 行页面 snapshot）：
| tool | 每步 | snapshot | 体积 | 1000 行 | 体积 |
|---|---|---|---|---|---|
| navigera | **19 ms** | 18 ms | 34 KB | 38 ms | 41 KB |
| agent-browser | 65 ms | 69 ms | 44 KB | 185 ms | 116 KB |
| Chrome DevTools MCP | 185 ms | 71 ms | 34 KB | 199 ms | 78 KB |
| Playwright MCP | 360 ms | 42 ms | 51 KB | 119 ms | 144 KB |

### 5.3 Page.enable / Runtime.enable 的开销

已确证：
- Page.enable 是拿到 Page.loadEventFired / Page.frameNavigated / lifecycle 事件的前提，没有它没法做「等待稳定」。成本主要是每帧 lifecycle 事件上报，iframe 多时线性增长。
- Runtime.enable 会为每个 execution context 发 Runtime.executionContextCreated，并挂钩 console API 产生 Runtime.consoleAPICalled。iframe/worker 多的页面事件量爆炸。
- 通用原则：domain 只在需要时启用，否则事件流本身就是开销。见 chromium-bidi #1080（Network/Fetch 域被错误地在顶层 enable：https://github.com/GoogleChromeLabs/chromium-bidi/issues/1080 ）与 pydoll 文档「Each domain must be explicitly enabled before it will emit events, which helps manage performance」。

可省（推断，需实测）：Runtime.evaluate / Runtime.callFunctionOn 不需要 Runtime.enable。若不需要 console 消息，可以完全不 enable Runtime，只在需要时 Log.enable。可省掉一大批 executionContext 事件。

### 5.4 Network 域的事件洪水与节流

事实：一次普通页面加载，每个请求至少产生 requestWillBeSent(+ExtraInfo)、responseReceived(+ExtraInfo)、dataReceived(可多次)、loadingFinished；重定向/预检/CORS 更多。100 请求约 600–1000 事件。Network.enable 还让 Chrome 保留响应体供 getResponseBody（额外内存）。

节流方案（按性价比排序）：
1. 默认不开 Network 域，只用 in-page PerformanceObserver / performance.getEntriesByType('resource') 拿 URL+耗时+大小（零 CDP 事件）。
2. 工具调用期间临时 Network.enable，取完立刻 Network.disable（browser-control 的 daemon 用 200 条环形缓冲接事件，EVENT_RING_CAP = 200，见 src/daemon.rs）。
3. 只订阅需要的：Target.setAutoAttach{flatten:true, autoAttach:true} 只挂需要的 target。
4. 「网络静默」判定不要靠事件洪流，靠 navigera 的做法：无 fetch/XHR 在飞 500ms、上限 3s、>5s 长连接与轮询不计。

### 5.5 aria snapshot 在大页面上的耗时与体积（公开数据）

| 数据点 | 来源 |
|---|---|
| 34 KB / 18 ms（普通页），41 KB / 38 ms（1000 行列表） | navigera benchmarks |
| 51 KB / 42 ms，1000 行版 144 KB / 119 ms | Playwright MCP |
| 34 KB / 71 ms，1000 行版 78 KB / 199 ms | Chrome DevTools MCP |
| 首次 snapshot 比后续贵约 4 倍（20.5 vs 5.2；43.5 vs 25.1；53.0 vs 24.9 ms） | 同上 snapshot-first 行 |
| Playwright _ariaSnapshotForExpect CPU：256 KiB DOM fixture 约 0.89 s，1 MiB 约 3.70 s | https://github.com/omnigent-ai/omnigent/pull/10828 |
| chrome-devtools-mcp 给 a11y snapshot 硬编码 10 s 超时 | src/TextSnapshot.ts |

结论：snapshot 是唯一会随页面规模爆炸、且 agent 每轮必调的操作。必须：①in-page 生成（一次 RPC）；②只序列化 interesting 节点；③ref 表跨轮复用（backendNodeId+loaderId 做 key）；④对超大页面提供 depth/selector 裁剪 + grep。

### 5.6 用 CDP 实现 Playwright actionability：原语映射

Playwright 检查项（https://playwright.dev/docs/actionability ）：Visible / Stable / Receives Events / Enabled / Editable / Not Inert（click 需要前 4 项 + Not Inert）。

| Playwright 概念 | CDP 原语 | 推荐做法 |
|---|---|---|
| Visible | DOM.getBoxModel 或 DOM.getContentQuads（quad 非空且宽高 >0） | 优先 in-page：el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true}) + getBoundingClientRect()，一次 Runtime.callFunctionOn 全拿到 |
| Stable | 两次 DOM.getBoxModel 间隔至少 2 帧比较 rect | in-page：连续两个 requestAnimationFrame 的 rect 相同（一次 RPC 内 await 两帧，约 33ms；可先查 getAnimations() 跳过等帧） |
| Receives Events（命中测试） | DOM.getNodeForLocation{x,y} → nodeId → DOM.describeNode → backendNodeId；或 in-page document.elementFromPoint(x,y) | 首选 in-page elementFromPoint（Playwright 就这么做，可穿透同源 shadow DOM）；DOM.getNodeForLocation 是 DevTools 用途、要额外两跳、对 iframe/shadow 支持差。跨源 iframe 用 DOM.getContentQuads 拿框再在顶层坐标命中 |
| Enabled/Editable/Not Inert | in-page 读 disabled/aria-disabled、readOnly、closest('[inert]') | 合并进同一个 callFunctionOn |
| 滚动到可见 | DOM.scrollIntoViewIfNeeded 或 in-page scrollIntoView({block:'center'}) | 用 in-page 版本，可同时拿滚动后 rect |
| 真实点击 | Input.dispatchMouseEvent{mouseMoved} → {mousePressed} → {mouseReleased}，button:left，clickCount:1 | 必须先发 mouseMoved（否则 hover 态/hover-only 菜单不对）；按下后校验是否真的投递（navigera 观察到 Chrome 会 ack 不投递），失败重发或退回 DOM 事件 |
| 文本输入 | Input.insertText（最快）、Input.dispatchKeyEvent（需要真实按键语义）、{type:char} | insertText 批量输入，dispatchKeyEvent 处理 Enter/Tab/快捷键 |
| 元素定位/句柄 | Runtime.evaluate / callFunctionOn 返回 objectId，后续 Runtime.callFunctionOn{objectId} | 绕开 DOM 域：不用 DOM.getDocument（大页面会构建整棵树，很贵），全走 objectId |

核心建议：把「一次动作前的所有 actionability 检查 + 取点」压成 1 个 Runtime.callFunctionOn，再 1 次 Input.dispatchMouseEvent 序列。两次 RPC 完成一次点击 —— 这是 navigera 6.4ms/click 的来源，也解释了 Playwright 557ms 的差距。
---

## 6. Windows 特有

### 6.1 Job Object（KILL_ON_JOB_CLOSE）

三种做法（按省事程度）：
1. crate `win32job` 2.1.0（2026-11-10，209 万下载，https://crates.io/crates/win32job ）——安全封装，README 直接演示「主进程退出时强制杀掉子进程」。
2. `windows-sys` 的 `Win32_System_JobObjects` feature —— **agent-browser（56k★）就是这么做的**：`windows-sys 0.52` + features `Win32_System_JobObjects` 等（见 cli/Cargo.toml）。不引第三方封装，`CreateJobObjectW` / `SetInformationJobObject` / `AssignProcessToJobObject` 三个调用。
3. `windows`（完整绑定，体积大）。**不建议**为这点功能引它。

要点：
- 子进程 **spawn 后立刻 assign**，中间不要 await 别的东西（否则孙进程可能已逃逸）。
- `JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`；关掉最后一个 job 句柄 → 整棵树被 TerminateProcess。**这正是 pipe EOF 语义的等价物**（navigera 明确这样说）。
- 坑 1：**Chrome 的 sandbox 会用 `CREATE_BREAKAWAY_FROM_JOB` 逃逸已有 job**（如果父进程已经在某个 job 里且不允许 breakaway，Chrome 可能直接启动失败）。所以 daemon 自己如果被 IDE/服务托管在 job 里，要实测。
- 坑 2：`KILL_ON_JOB_CLOSE` 只对**该 job 直接/间接拥有**的进程生效；Win8+ 支持嵌套 job，但 limit 语义以最外层为准。
- 坑 3：daemon 退出路径必须显式 drop job 句柄（`CloseHandle`），依赖进程退出时内核回收在「被 kill」场景下也成立，但在「优雅退出」时更可控。

### 6.2 Named Pipe IPC（tokio）

- API：`tokio::net::windows::named_pipe::{ServerOptions, ClientOptions, NamedPipeServer, NamedPipeClient}`（`net` feature，Windows 专有）。
- 坑 1：`ServerOptions::create()` **每接受一个连接都要再 create 一个新实例**（一个实例只能服务一个 client）；标准循环是：create → connect().await → 拿到 server → 立刻 create 下一个。
- 坑 2：`first_pipe_instance(true)` 用来保证「只有一个 daemon」（第二个 create 会失败 `ERROR_ACCESS_DENIED`）。
- 坑 3：默认**字节流模式**，必须自己分帧（长度前缀 u32 LE 或 换行/NUL）。也可以 `pipe_mode(PipeMode::Messages)` 用消息模式（自带分帧，但单条上限约 64KB —— 对 snapshot 30–60KB 刚好在边缘，**不推荐**）。
- 坑 4：管道名 `\\.\pipe\<name>`，注意会话隔离（不同登录会话看不到彼此管道）。
- 参考：`interprocess` 2.4.11（2026-11-30，2012 万下载）提供跨平台 named pipe / local socket / 文件锁的统一封装，可省掉平台分支。

### 6.3 单实例守护进程（named mutex）

- 标准做法：`CreateMutexW(null, TRUE, L"Global\\<app>-daemon")` → `GetLastError() == ERROR_ALREADY_EXISTS` 说明已有实例。`Local\` 前缀是每会话，`Global\` 是整机（服务/多用户场景用 Global）。
- **比现在的文件锁好**：当前 Node 版用 `fs.openSync(lockFile,'wx')`（见 playwright-pool-script.js 的 `acquireGlobalLock`），代码里已经写了「等待全局锁超时（可能有崩溃残留的锁文件）」—— 崩溃必留垃圾。mutex 由内核持有，进程死亡自动释放。
- 跨平台可以只用 `interprocess` 的 named lock；或 `std::fs::File::try_lock`（Rust 1.89+ 稳定，Windows 上是 `LockFileEx`，进程死亡也会释放）。

### 6.4 Chrome 子进程管理的坑（Windows 尤其）

1. **`--user-data-dir` 独占锁**：同一 profile 目录启第二个 Chrome 会把命令行转发给已有实例然后**立刻退出**（看起来像崩溃）。每个 agent 必须独立 profile 目录（临时目录 + 退出清理）。
2. **`--remote-debugging-port=0`**：端口由系统分配，从 `<user-data-dir>/DevToolsActivePort` 读（第一行端口，第二行 ws 路径）。**该文件是异步出现的，必须轮询等待**（通常 100–500ms）。
3. **stdout/stderr 必须 `Stdio::null()` 或持续读**：不读的 piped stderr 缓冲满了会**阻塞 Chrome**（经典坑）。browser-control 的 `lifecycle.rs` 就是 `.stdout(Stdio::null()).stderr(Stdio::null())`。
4. **headless**：用 `--headless=new`（旧 `--headless` 已废弃）；Windows 上建议同时 `--disable-gpu` 兜底（推断，视 GPU 驱动）。
5. **crashpad_handler.exe 残留**：Job Object 覆盖。
6. **不要 `taskkill /F /T`**：会误杀同名进程。用 Job Object，或保存 pid + 校验命令行再杀（browser-control 的 `pid_looks_owned` 就是这个思路）。
7. **首启动慢**：Windows Defender 实时扫描 + 首次 profile 初始化，冷启动可能 0.5–2s（观察值，非精确测量）。预热一个「模板 profile」再复制可以缓解（navigera/agent-browser 都有 profile 复制能力）。
8. **`Target.setAutoAttach{flatten:true, waitForDebuggerOnStart:false}`** 要开，否则新 tab / OOPIF 的 session 拿不到；关掉 `waitForDebuggerOnStart` 以免页面卡在暂停。

---

## 7. 推荐方案

### 7.1 库组合（明确到 crate）

| 层次 | 选择 | 理由 |
|---|---|---|
| MCP 服务端 | **rmcp 3.14.x**（`server` + `macros` + `transport-io`，按需 `transport-streamable-http-server`） | 官方、日更、feature 齐全；**必须锁 ≥ 含 #947 修复的版本** |
| CDP 传输 | **tokio-tungstenite 0.2x**（WS），抽象成 `Transport` trait | 生态共识（agent-browser / browser-control / chrome-devtools-cli 全用它）；pipe 后置 |
| CDP 客户端 | **自研 `pool-cdp`（约 600–900 行）** | 见 7.2 |
| CDP 类型 | **不做 60K 行 codegen**：`serde_json::Value` + 20 来个 `#[derive(Deserialize)]` 小 struct；或 build.rs 只从 `browser_protocol.json` 生成用到的 ~40 个命令 | chromiumoxide 的 60K 行绑定是编译期与二进制负担 |
| a11y snapshot | **in-page 生成**（`Runtime.callFunctionOn` 跑一段注入 JS，返回 YAML + ref 表） | 见 §5.5；不要用 `Accessibility.getFullAXTree` |
| actionability | **in-page 一次 `callFunctionOn` 返回 {visible, stable, hit, enabled, point}**，再 `Input.dispatchMouseEvent` | 见 §5.6 |
| Windows 进程 | **windows-sys `Win32_System_JobObjects`**（或 win32job 2.1） | agent-browser 同款 |
| 单实例 | named mutex（`windows-sys`）/ `std::fs::File::try_lock`（跨平台） | 崩溃自动释放，比文件锁好 |
| IPC | **优先不做**：MCP 客户端进程内直接持 Chrome；需要共享时再加 named pipe + u32 长度前缀 | 见 7.3 |
| 日志/可观测 | `tracing` + `tracing-subscriber`（输出 **stderr**） | stdout 被 JSON-RPC 占用 |

### 7.2 自己写什么（明确边界）

要自己写（也是差异化的地方）：
1. **`pool-cdp` 薄客户端**（600–900 行）：`/json/version` 发现或 pipe 连接；id ↔ oneshot 路由；**flatten session**（`Target.attachToTarget{flatten:true}` + 每命令带 `sessionId`）；事件按 session 分发到 `mpsc`；请求超时与取消；`Target.setAutoAttach`。参考实现规模：browser-control 的 `cdp.rs` 551 行。
2. **a11y snapshot + ref 表**（300–500 行 JS + 100 行 Rust）：in-page YAML 生成，ref = 自增整数 ↔ (backendNodeId, loaderId)，跨轮复用；支持 selector/depth 裁剪。
3. **actionability 内核**（200–300 行 JS）：visible/stable/hit/enabled/inert 合成一次调用。
4. **浏览器生命周期**（200–300 行 Rust）：spawn、`DevToolsActivePort` 轮询、Job Object、profile 目录管理、崩溃检测与重启。
5. **池/路由层**：`_agent_id` → (BrowserContext, sessionId)；MCP 工具 schema 与参数校验。

不要自己写：MCP 协议（rmcp）、JSON-RPC 分帧（rmcp/serde）、WS 握手（tungstenite）、Job Object 绑定（windows-sys）、日志。

### 7.3 架构建议：先别做 daemon

当前 Node 版是「每 agent 一个 @playwright/mcp 子进程 + SSE 代理」，痛点其实是**每 agent 一个浏览器进程**。
Rust 版有两条路：

| 方案 | 结构 | 省什么 | 代价 |
|---|---|---|---|
| **A. 无 daemon**（推荐 v1） | 每个 MCP 客户端进程 = 一个 thin stdio 前端 + 自己 spawn 一个 Chrome；进程内用 flatten session 服务该客户端的所有 agent | 干掉 SSE 代理、端口池、跨进程锁、子进程管理复杂度；每进程 8MB 而不是 142MB | 每个 MCP 客户端一个 Chrome（browser+GPU 进程约 60–80MB） |
| **B. 单 daemon**（v2） | 一个 daemon 持一个 Chrome，多个 MCP 前端通过 named pipe 连它，每 agent 一个 BrowserContext | 共享 browser/GPU 进程，理论上省 60–80MB/客户端 | 自建 IPC + 路由 + 单点故障；崩溃域扩大 |

**建议：v1 走 A**（先拿到 17× 内存与 90× 延迟收益，风险最小），**v2 再用实测数据决定是否要 daemon**。注意：Chrome 多 BrowserContext 共享 browser process，但**每个 context 的 renderer 仍是独立进程**，所以 daemon 省的内存没有想象中多，务必先测。

### 7.4 风险最高的三件事

**1. rmcp stdio 在高并发大响应下丢请求（#941 / #947）**
浏览器工具天然返回 30–60KB snapshot，多 agent 并发正是触发条件。必须：锁 ≥ 修复版本；把「200 并发 × 64KiB 响应」做成回归测试；并在工具层限制单次响应体积（大页面强制 selector 裁剪）。
https://github.com/modelcontextprotocol/rust-sdk/issues/941

**2. Windows 上 Chrome 的生命周期与 profile 隔离**
漏杀 Chrome（僵尸进程堆积）、profile 目录被占用导致新 Chrome 静默退出、Job Object breakaway/嵌套、Defender 拖慢冷启动。这类 bug 难复现、CI 里几乎测不出，且是用户体感最差的一类。必须：Job Object + 每 agent 独立 profile + 启动失败时可诊断的错误（打印 Chrome 的 stderr + DevToolsActivePort 状态）。

**3. snapshot 的规模与 ref 失效**
实测：首次 snapshot 20.5ms vs 后续 5.2ms；Playwright 在 1MiB DOM 上要 3.7s；60k 元素页面上 Chrome DevTools MCP 314ms、Playwright MCP 1962ms。若 ref 表每轮全量重建，agent 会「刚拿到的 ref 一点就过期」，且每轮多付 4 倍首次成本。必须抄 chrome-devtools-mcp 的 (backendNodeId, loaderId) → uid 复用策略，并对超大页面默认裁剪。

---

## 8. 参考链接汇总

**Rust CDP 生态**
- https://crates.io/crates/chromiumoxide ／ https://github.com/mattsse/chromiumoxide
- https://crates.io/crates/headless_chrome ／ https://github.com/rust-headless-chrome/rust-headless-chrome
- https://github.com/firefox-devtools/rust-cdp （已死，2019）
- https://github.com/vercel-labs/agent-browser （★56310，Rust，自研 CDP）
- https://github.com/keon/browser-control （★3163，`src/cdp.rs` 551 行自研客户端）
- https://pypi.org/project/navigera/ ／ https://andrey-usa.github.io/navigera/
- https://github.com/aeroxy/chrome-devtools-cli ／ https://github.com/gsd-build/gsd-browser

**协议 / 传输**
- https://chromium.googlesource.com/chromium/src/+/main/content/browser/devtools/devtools_pipe_handler.cc
- https://github.com/chromium/chromium/blob/main/content/browser/devtools/devtools_pipe_handler.cc
- https://github.com/puppeteer/puppeteer/blob/main/packages/puppeteer-core/src/node/PipeTransport.ts
- https://chromedevtools.github.io/devtools-protocol/

**MCP**
- https://crates.io/crates/rmcp ／ https://docs.rs/rmcp/latest/rmcp/ ／ https://docs.rs/rmcp/latest/rmcp/attr.tool.html
- https://github.com/modelcontextprotocol/rust-sdk/issues/941 ／ https://github.com/modelcontextprotocol/rust-sdk/pull/947

**先例**
- https://github.com/ChromeDevTools/chrome-devtools-mcp ／ https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/src/TextSnapshot.ts ／ .../docs/design-principles.md
- https://playwright.dev/docs/aria-snapshots ／ https://playwright.dev/docs/actionability
- https://github.com/openclaw/openclaw/issues/70158 （_snapshotForAI 在 1.59.1 被移除）
- https://www.browserbase.com/blog/what-is-a-browserbase-browser
- https://docs.browser-use.com/

**性能数据**
- https://andrey-usa.github.io/navigera/benchmarks/results.md
- https://andrey-usa.github.io/navigera/benchmarks/operations.md
- https://github.com/omnigent-ai/omnigent/pull/10828 （Playwright aria snapshot CPU：0.89s@256KiB，3.70s@1MiB）
- https://github.com/GoogleChromeLabs/chromium-bidi/issues/1080 （domain 误 enable）

**Windows**
- https://crates.io/crates/win32job ／ https://github.com/ohadravid/win32job-rs
- https://crates.io/crates/interprocess
- https://docs.rs/tokio/latest/tokio/net/windows/named_pipe/index.html

---

## 9. 未验证 / 需实测清单（诚实标注）

1. **Windows 上 Rust 实现 `--remote-debugging-pipe` 的可行性**：Chromium 走 `_get_osfhandle(3/4)`，需要子进程 CRT fd 3/4 有效。Rust `std::process::Stdio` 表达不了；`CreateProcessW` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 能否让 Chrome 的 `_get_osfhandle(3)` 命中，**未实机验证**。所有已知 Rust 项目（navigera、agent-browser、browser-control）在 Windows 上都放弃了 pipe —— 这是很强的反向信号。
2. **`Runtime.enable` 省掉的收益量级**：未实测，只是协议层推断（`Runtime.evaluate` 不依赖 enable）。
3. **daemon vs 无 daemon 的实际内存差**：Chrome 多 BrowserContext 的进程模型需要实测（browser/GPU 共享，但 renderer 独立）。
4. **rmcp 具体修复版本号**：#947 的合并/发布版本未逐一核对，实施时以 `CHANGELOG` 为准。
5. **chromiumoxide 是否有 pipe 的隐藏支持**：只核对了 `src/browser/config.rs` 的端口路径，未全仓搜索（`grep -r remote-debugging-pipe` 值得在实施前跑一次）。
6. **`DOM.getNodeForLocation` 对 shadow DOM / OOPIF 的实际表现**：结论基于 Playwright 选择 in-page `elementFromPoint` 这一事实推断，未做对照实验。
