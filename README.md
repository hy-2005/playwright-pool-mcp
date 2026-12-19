# browserd

单进程浏览器 MCP 引擎：Rust shim + 常驻 daemon + node（playwright-core）引擎 + 共享 Chrome，每个租约一个 BrowserContext。

- 完整说明（架构、配置、工具、引擎协议、回归套件）：[browserd/README.md](browserd/README.md)
- 源码：`browserd/src/`（Rust）、`browserd/engine/browserd-engine.mjs`（node 引擎）
- 回归套件：`bench/`，例如 `node bench/golden_tasks.mjs <browserd.exe>`

```powershell
cd browserd
cargo build --release
.\target\release\browserd.exe status
```

MCP 接入示例见 [browserd/mcp.example.json](browserd/mcp.example.json)。
