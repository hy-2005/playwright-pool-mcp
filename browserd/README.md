# browserd

单进程浏览器 MCP 引擎：**一个 Chrome + 每个租约一个 BrowserContext**，取代原来「每个 agent 一个 @playwright/mcp 子进程 + SSE 代理」的池。

## 为什么

| | 旧池（每 agent 一个 @playwright/mcp） | browserd |
|---|---|---|
| 每 agent 内存 | 567 MB（node 120 + 8 个 chrome 进程 448） | +82 MB（共享 Chrome，每租约一个 context） |
| 首调用 | 9.2–10.6 s（其中 5.0 s 是盲等） | ~0.3 s（引擎预热 + 常驻浏览器） |
| 每次动作返回 | 全量 aria 快照（github 27.6 KB） | 状态摘要 + 可选紧凑快照（默认只留可交互节点） |
| 身份 | `_agent_id` 手抄参数，漏传静默共享 | `lease` 一等公民，默认 `main`，严格模式报错 |
| 进程回收 | netstat + tasklist + wmic 扫描 | 子进程随引擎退出，浏览器关闭 context 释放 |

## 架构

```
MCP client --stdio(JSON-RPC)--> browserd shim (Rust) --tcp(127.0.0.1, token)--> browserd daemon (Rust)
                                                                                       |--stdio(NDJSON)--> engine (node + playwright-core) --> Chrome
                                                                                       └── BrowserContext per lease
```

- 第一次启动会自动拉起常驻 daemon（端口和 token 写在 `%LOCALAPPDATA%\browserd\daemon.json`），之后每个 MCP 会话只是一个几 MB 的 shim，共享同一个 node 引擎和同一个 Chrome。
- daemon 以 `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP` 启动，并用 `daemon.lock` 做单实例互斥（并发拉起只有一个活下来），shim 退出/重启不影响它。
- Windows 上不弹 console 窗口：node 引擎用 `CREATE_NO_WINDOW` 启动；stdio shim 被客户端用管道拉起时 `ShowWindow(SW_HIDE)` 隐藏继承的控制台（在终端里手动 `browserd mcp` 时 stdin 是字符设备，不隐藏，CLI 照常用）。
- 客户端断开时 daemon 关闭该客户端的租约；长时间无客户端（默认 15 分钟）自动退出并回收浏览器。
- 空闲分级回收：5 分钟冻结 → 30 分钟休眠租约（释放 context）→ 10 分钟没有活跃租约就关闭 Chrome → 5 分钟没有租约和请求就停掉 node 引擎（只剩 daemon，约 3 MB，连接不断开也会停）；下一个请求自动重启引擎和浏览器。
- 引擎进程崩溃或 daemon 被重启时自动恢复：daemon 检测到引擎退出会重启并重试当前请求，shim 检测到连接断开会重连新 daemon；返回里带 `note:` 提示租约状态已重置。
- `BROWSERD_NO_DAEMON=1` 可回退到“每个 MCP 进程自带引擎”的模式。

- Rust 负责：MCP 协议、工具面、租约路由、摘要装配、超时、错误语义。
- node 引擎负责：Chrome 生命周期、context/page、Playwright 的 aria 快照与可操作性。
- 引擎默认用 Playwright 自带的 chromium（chromium headless shell，启动 ~140 ms）；`BROWSERD_CHANNEL=chrome` 用系统 Chrome。

## 构建

```powershell
$env:RUSTUP_HOME="D:\dev\rustup"; $env:CARGO_HOME="D:\dev\cargo"; $env:Path="D:\dev\cargo\bin;" + $env:Path
cd browserd
cargo build --release
```

产物：`browserd/target/release/browserd.exe`（约 0.8 MB，自带引擎脚本，不依赖 npm 包位置以外的文件）。

## 命令行

```powershell
browserd.exe status          # 守护进程、Chrome、各租约状态（client/state/pages/console/net/url）
browserd.exe status --json   # 同一份数据的完整 JSON（含 stats）
browserd.exe stop            # 停止守护进程并回收浏览器
browserd.exe doctor          # 自检：引擎脚本、node、playwright 搜索路径
browserd.exe version
```

`status` 末尾附延迟统计（daemon 侧按 op 聚合，最多保留最近 256 个样本）：

```
limit   maxLeases=2
stats   requests=4 uptime=0h0m
  navigate     n=3     p50=1755   p95=3053   max=3053   avg=2108 ms
  status       n=1     p50=3      p95=3      max=3      avg=3 ms
```

## 接入

```json
{
  "mcpServers": {
    "browser": {
      "command": "C:\\path\\to\\browserd.exe",
      "args": ["mcp"],
      "env": {
        "BROWSERD_PLAYWRIGHT": "C:\\Users\\<you>\\.claude\\mcp\\browserd\\node_modules"
      }
    }
  }
}
```

`playwright-core` 放在 `~/.claude/mcp/<任意目录>/node_modules/` 下会被自动探测，这时 `BROWSERD_PLAYWRIGHT` 可以不填。

多 agent 隔离（可选，零参数方案）：每个 worker 一个条目，连接级钉死租约：

```json
"browser-w1": { "command": "...browserd.exe", "args": ["mcp"], "env": { "BROWSERD_LEASE": "w1" } }
```

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `BROWSERD_PLAYWRIGHT` | 自动探测 | playwright-core 所在的 node_modules 目录 |
| `BROWSERD_LEASE` | `main` | 隐式租约名 |
| `BROWSERD_STRICT` | `0` | 1 = 多租约时无 `lease` 参数直接报错 |
| `BROWSERD_HEADLESS` | `1` | 0 = 有头浏览器 |
| `BROWSERD_CHANNEL` | 内置 chromium | `chrome` / `msedge` 用系统浏览器 |
| `BROWSERD_NODE` | `node` | node 可执行文件 |
| `BROWSERD_OP_TIMEOUT_MS` | `60000` | 单次引擎操作超时 |
| `BROWSERD_PREWARM` | `1` | 0 = 不在启动时预热浏览器 |
| `BROWSERD_IDLE_FREEZE_MS` | `300000` | 空闲多久后冻结页面（暂停 JS，内存不释放） |
| `BROWSERD_IDLE_HIBERNATE_MS` | `1800000` | 空闲多久后休眠租约（导出 storage state 并关闭 context，释放约 70MB） |
| `BROWSERD_LIFECYCLE_TICK_MS` | `15000` | 空闲检查间隔 |
| `BROWSERD_CHROME_ARGS` | 空 | 追加 Chrome 启动参数 |
| `BROWSERD_NO_DAEMON` | `0` | 1 = 不使用共享守护进程，每个 MCP 进程自带引擎 |
| `BROWSERD_DAEMON_IDLE_MS` | `900000` | 无客户端多久后守护进程退出 |
| `BROWSERD_ENGINE_IDLE_MS` | `300000` | 无客户端且无租约时，多久后停掉 node 引擎（daemon 保留，下次请求自动重启） |
| `BROWSERD_BROWSER_IDLE_MS` | `600000` | 没有活跃租约时，多久后关闭 Chrome 释放内存 |
| `BROWSERD_MAX_LEASES` | `0`（不限） | 全局活跃租约上限；满了就休眠最久未用的租约（2 秒内用过的视为忙，拒绝并提示） |

## 工具（14 个，对比旧池 32 个 / 117 个参数）

`browser_navigate` `browser_snapshot` `browser_act` `browser_click` `browser_fill` `browser_keyboard` `browser_evaluate` `browser_tabs` `browser_modal` `browser_screenshot` `browser_wait_for` `browser_observe` `browser_lease` `browser_status`

每个工具都接受可选 `lease`；每个返回都带状态摘要（url / title / tab / dialog / console / inflight）。

tools/list 的 JSON 为 **10.1 KB**（旧池 32 个工具 15.0 KB）；描述按最短可懂原则压缩过。若客户端支持按需加载（DSH: `toolLoading: on-demand`），还能把这份常驻成本再降下来。

- `browser_act`：一次调用按顺序执行多个动作，逐步返回耗时与失败定位，省掉 N-1 次往返。
- `browser_snapshot`：`compact`（默认，视口内可交互节点）、`page`（全部可交互节点）、`full`（整棵树）、`diff`（只回上次以来的变化）。页面没变时返回 `unchanged`，只有 225 字节。
- `browser_observe`：读取缓存的 console / pageerror / network / downloads，不用再写 evaluate 取日志。
- 对话框：click 触发 alert/confirm/prompt 时立即返回 `DIALOG alert: "..." -> call browser_modal`（不再等 click 超时）；期间其它调用 fail-fast，`browser_modal` 绕过串行队列直接处理。
- 快照尺寸：github trending 的 compact 为 4963 字节（121 行 / 120 refs），去掉了 Playwright 的 `[cursor=pointer]` 样式噪声；`mode=page` 默认 600 行、返回全部 391 个可交互节点；`unchanged` 只在同一 mode 下才成立。

## 引擎协议（NDJSON）

```
-> {"id":1,"op":"navigate","lease":"main","args":{"url":"example.com"}}
<- {"id":1,"ok":true,"data":{"page":{...},"snapshot":{"yaml":"...","refs":8},"ms":2443}}
```

op：`hello` `lease.open|close|list|freeze|hibernate|wake|reset` `status` `navigate` `snapshot` `act` `click` `fill` `keyboard` `evaluate` `tabs` `modal` `screenshot` `wait` `scroll` `observe`。

## 测试

`bench/` 下是回归套件，均以 `node bench/<file>.mjs <browserd.exe>` 运行（`2>$null` 可滤掉引擎日志）：

| 脚本 | 覆盖 |
|---|---|
| `golden_tasks.mjs` | 14 个本地夹具端到端任务：表单/act/对话框/标签页/表格/SPA/历史/滚动/键盘/截图/视口/observe/evaluate/ref 点击，当前 14/14 |
| `dialog_test.mjs` | alert / confirm / prompt / dismiss 与对话框期间 fail-fast |
| `policy_test.mjs` | 租约上限 LRU 淘汰、引擎被杀自愈、daemon 重启后 shim 重连 |
| `lifecycle_test.mjs` | 冻结/休眠/唤醒（进程内模式） |
| `browser_idle_test.mjs` / `engine_idle_test.mjs` / `engine_idle_connected_test.mjs` | Chrome 空闲关闭、引擎空闲停/重启（含保持连接的会话） |
| `snapshot_audit.mjs` / `snapshot_patterns.mjs` / `snapshot_mode_test.mjs` | 快照字节构成、噪声统计、mode/unchanged 行为 |
| `schema_size.mjs` | tools/list 字节数（当前 10059） |

## 路线

- M0：14 工具、租约、摘要、压缩快照、超时、`act` 批处理、observe、冻结/休眠。
- M1（当前）：常驻 daemon + 多会话共享、生命周期、状态 CLI、租约上限 LRU、崩溃自愈、延迟统计、schema 压缩、对话框即时返回。
- M2：golden task 套件做质量闸门；直连 CDP 引擎（WebSocket + flatten session），用套件 A/B，胜出才切。