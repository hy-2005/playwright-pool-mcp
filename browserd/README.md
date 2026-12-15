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
MCP client --stdio(JSON-RPC)--> browserd (Rust) --stdio(NDJSON)--> engine (node + playwright-core) --> Chrome
                                                                  └── BrowserContext per lease
```

- Rust 负责：MCP 协议、工具面、租约路由、摘要装配、超时、错误语义。
- node 引擎负责：Chrome 生命周期、context/page、Playwright 的 aria 快照与可操作性。
- 引擎默认用 Playwright 自带的 chromium（chromium headless shell，启动 ~140 ms）；`BROWSERD_CHANNEL=chrome` 用系统 Chrome。

## 构建

```powershell
$env:RUSTUP_HOME="D:\dev\rustup"; $env:CARGO_HOME="D:\dev\cargo"; $env:Path="D:\dev\cargo\bin;" + $env:Path
cd browserd
cargo build --release
```

产物：`browserd/target/release/browserd.exe`（约 3 MB，自带引擎脚本，不依赖 npm 包位置以外的文件）。

## 接入

```json
{
  "mcpServers": {
    "browser": {
      "command": "C:\\path\\to\\browserd.exe",
      "args": ["mcp"],
      "env": {
        "BROWSERD_PLAYWRIGHT": "C:\\Users\\<you>\\.claude\\mcp\\playwright-pool-mcp\\node_modules"
      }
    }
  }
}
```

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

## 工具（12 个，对比旧池 32 个 / 117 个参数）

`browser_navigate` `browser_snapshot` `browser_click` `browser_fill` `browser_keyboard` `browser_evaluate` `browser_tabs` `browser_modal` `browser_screenshot` `browser_wait_for` `browser_lease` `browser_status`

每个工具都接受可选 `lease`；每个返回都带状态摘要（url / title / tab / dialog / console / inflight）。

## 引擎协议（NDJSON）

```
-> {"id":1,"op":"navigate","lease":"main","args":{"url":"example.com"}}
<- {"id":1,"ok":true,"data":{"page":{...},"snapshot":{"yaml":"...","refs":8},"ms":2443}}
```

op：`hello` `lease.open` `lease.close` `lease.list` `status` `navigate` `snapshot` `click` `fill` `keyboard` `evaluate` `tabs` `modal` `screenshot` `wait`。

## 路线

- M0（当前）：12 工具、租约、摘要、压缩快照、超时。
- M1：`act` 批处理、`read/observe`、冻结/休眠、`browserd status` CLI、Job Object、每租约内存配额。
- M2：把热路径引擎换成直连 CDP（WebSocket + flatten session），用 golden task 套件做 A/B，胜出才切。