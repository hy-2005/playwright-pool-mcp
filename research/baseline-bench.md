# playwright-pool-mcp 基线基准（只读，2026-12-15 17:29–17:47）

环境：Windows，Node **v26.13.0**，安装位置 `C:\Users\zktt\.claude\mcp\playwright-pool-mcp`（已 npm install）。
依赖版本：`@playwright/mcp` **0.0.78**，`playwright-core` **1.62.0-alpha-1783623505000**，浏览器 `chromium-1232` = Chromium **151.0.7922.10**（`%LOCALAPPDATA%\ms-playwright\chromium-1232\chrome-win64\chrome.exe`，headless shell = `chromium_headless_shell-1232\chrome-headless-shell.exe`）。
测试机不空闲：用户 Edge / DSH / Claude Code 等常驻，没有任何既有 node/chrome 进程被 kill，所有数值含系统噪声。

所有脚本在 `bench/`，原始 JSON 在 `bench/out/`：`a-headed.json`、`a-headless.json`、`c-fast.json`、`c-fast2.json`、`d-latency.json`。

---

## A. 冷启动：`node cli.js --port <随机> --isolated --caps vision`（与 wrapper 完全一致）

计时拆分：`t0` = spawn 返回；`/sse 就绪` = 并发 50ms 轮询到 `GET /sse` 首次返回响应头；`wrapper` = 复刻 `playwright-pool-script.js` 的 `waitForServer()`（先 `setTimeout(5000)` 再每 1000ms 轮询）resolve 的时刻；`overhead` = wrapper − sse 就绪；`navigate` = MCP `browser_navigate(http://example.com)` 往返（即首次浏览器启动 lazy 发生在这里）。

| 模式 | # | 端口 | spawn→/sse 就绪 (ms) | wrapper 就绪 (ms) | wrapper 额外延迟 (ms) | SSE 连接 (ms) | browser_navigate (ms) | spawn→导航完成 (ms) |
|---|---|---|---|---|---|---|---|---|
| headed | 1 | 55036 | 990.8 | 5038.2 | 4047.4 | 96.9 | 7650.6 | 12785.8 |
| headed | 2 | 53049 | 1650.2 | 5042.6 | 3392.4 | 37.4 | 5182.8 | 10263.1 |
| headed | 3 | 54767 | 723.1 | 5028.9 | 4305.8 | 21.2 | 5964.2 | 11014.4 |
| headed | 4 | 55334 | 376.3 | 5010.6 | 4634.3 | 17.7 | 3309.7 | 8338.1 |
| headless | 1 | 52624 | 1564.1 | 5050.2 | 3486.1 | 108.7 | 5594.4 | 10753.4 |
| headless | 2 | 50327 | 824.6 | 5033.4 | 4208.8 | 23.5 | 3888.5 | 8945.5 |
| headless | 3 | 51631 | 448.5 | 5022.5 | 4574.0 | 15.8 | 4209.2 | 9247.6 |
| headless | 4 | 52000 | 383.8 | 5008.9 | 4625.1 | 16.6 | 4196.8 | 9222.3 |

结论：

- **`/sse` 本身很快**（中位 723ms headed / 448ms headless），因为 @playwright/mcp 是 lazy 启动浏览器；**“服务器可连” ≠ “可执行工具”**。
- **wrapper 的固定 5s sleep 是最大可回收成本**：它 resolve 的时刻中位 5.03s，比真实 `/sse` 就绪晚 **3.4–4.6s（中位约 4.1s）**，占总冷启动 30–40%。把固定 sleep 改成 100–200ms 轮询即可几乎全部回收。
- 首次 `browser_navigate` 3.3–7.7s（含启动浏览器 + 打开 example.com），是冷启动第二大头；`spawn→首屏可交互` 中位 **10.3s（headed）/ 9.2s（headless）**。

---

## B. 单实例内存（跑完 example.com 后，node 主进程 + 全部 chrome 子进程）

口径：从被 spawn 的 node PID 起，用 `Win32_Process.ParentProcessId` 递归取全部后代；内存取 `Get-Process` 的 `WorkingSet64` / `PrivateMemorySize64` 求和。采样点 = navigate 完成后 +400ms。

| 模式 | 进程数 | WorkingSet 合计 (MB) | PrivateBytes 合计 (MB) | node WS (MB) | chrome WS (MB) | chrome Private (MB) |
|---|---|---|---|---|---|---|
| headed（与 wrapper 一致） | 9（1 node + 8 chrome.exe） | **553.9**（541.6–574.0） | **379.3**（361.6–380.8） | 108.6 | 445.3 | 260.0 |
| headless | 9（1 node + 8 chrome.exe） | 567.6（567.3–569.7） | 376.6（376.5–378.8） | 119.7 | 447.6 | 257.1 |

注意：`--headless` 下 @playwright/mcp 仍拉全量 `chrome.exe`（不是 headless shell），所以内存几乎不降；单实例 ≈ **550MB WS / 380MB 私有**。

---

## C. 对比基线：playwright-core 直接启动 chromium（headless），1/3/5 个隔离 BrowserContext（每 context 1 页 example.com）

启动：`chromium.launch({ headless: true })`（→ `chrome-headless-shell.exe`，launch 93–147ms，Chromium 151.0.7922.10）；`browser.newContext({viewport:1280x800})` + `newPage()` + `goto('https://example.com')`。两次重复（rep1/rep2），下表为两次的中位数，口径同 B（node + chrome 后代）。

| contexts | 进程数 | WorkingSet 合计 (MB) | PrivateBytes (MB) | chrome WS (MB) | 相对上一档增量 WS (MB) |
|---|---|---|---|---|---|
| 0 | 6 | 280.7 | 218.9 | 0 | — |
| **1** | 7 | **378.3** | 252.5 | 188.3 | +97.6 |
| 2 | 8 | 460.8 | 282.0 | 270.8 | +82.5 |
| **3** | 9 | **541.0** | 312.7 | 349.7 | +80.2 |
| 4 | 10 | 621.3 | 343.6 | 428.6 | +80.4 |
| **5** | 11 | **704.1** | 375.5 | 509.7 | +82.8 |

边际成本（1→5 线性拟合）：**每新增 1 个隔离 context（含 1 个 example.com 页面）≈ +81.5MB WorkingSet / +30.8MB PrivateBytes**；每个 context 净增 1 个 renderer 进程。浏览器空转（0 context）280.7MB WS 是固定底座。

对比 B：MCP 单实例（1 页）553.9MB WS / 379.3MB 私有 明显高于 playwright-core 直连（378.3MB WS / 252.5MB 私有）。差异主要不是多上下文，而是**二进制/模式不同**（全量 headed `chrome.exe` 8 进程 vs headless shell 4 进程）＋ @playwright/mcp 服务端额外开销。**按 context 数估算池容量时不要用 MCP 的绝对值反推，要用边际值 81MB WS/context。**

---

## D. 调用延迟（playwright-core 直连，headless，1 context / 1 page，viewport 1280x800）

| 指标 | 结果 |
|---|---|
| `Runtime.evaluate('1')` CDP 往返（n=100，pre-warm 5 次） | **median 0.5ms / p95 1.0ms / max 2.4ms**（mean 0.57ms） |
| `page.goto` example.com 冷（新 context，3 次） | 4005.5 / 2939.9 / 2063.0 ms（首次进入场景另测 3205.4ms） |
| `page.goto` example.com 热（同 context 重复 5 次） | 23.4 / 13.1 / 23.6 / 19.8 / 20.9 ms |
| `page.goto` github.com 冷（新 context，3 次） | 8159.3 / 8021.2 / 9476.4 ms |
| `page.goto` github.com 热（同 context 重复 5 次） | 7931.1 / 1157.9 / 1116.0 / 1278.3 / 1169.1 ms |
| `locator('body').ariaSnapshot()` example.com | 1431 B（1047 字符），53.6 / 13.2 / 9.7 ms |
| `locator('body').ariaSnapshot()` github.com | 14404 B，351.9 / 537.8 / 681.5 ms |
| `page.screenshot()` viewport PNG example.com | 39544 B，50.6 / 57.8 / 49.8 ms |
| `page.screenshot()` viewport PNG github.com | 32909 / 61465 / 71373 B（懒加载中变化），962 / 990.1 / 690.7 ms |
| CSS 尺寸（viewport 1280x800） | `innerWidth/innerHeight=1280/800`，`documentElement.client=1280/800`，`dpr=1`，`visualViewport=1280x800`；example.com `body.clientWidth=480`、`scrollHeight=800`；github.com `scrollHeight=8515` |

解读：CDP 本身是 0.5ms 级（本地管道，不是瓶颈）；**大头的开销全在网络与页面复杂度**：ariaSnapshot 在 github 上是 example.com 的 10 倍字节、~30–70 倍耗时（350–680ms）；screenshot 在 github 上 ~0.7–1.0s。快照/screenshot 的成本随 DOM 规模线性放大，不是固定协议开销。

---

## E. MCP 端到端 `browser_snapshot`（`@modelcontextprotocol/sdk` 1.25.2 Client + SSEClientTransport）

最小客户端：`createRequire` 指向安装目录后 `require('@modelcontextprotocol/sdk/client/index.js'|'client/sse.js')`，连 `http://localhost:<port>/sse`，`client.callTool({name:'browser_snapshot'})`。每个实例 navigate 后连续 8 次 × 4 轮 = 32 次。

| 模式 | 中位 (ms) | p95 (ms) | max (ms) | 返回字节 |
|---|---|---|---|---|
| headed | **19.4** | 79.7 | 288.9（离群，1 次） | 1656 |
| headless | **9.1** | 15.5 | 16.9 | 1656 |

含 MCP/SSE 协议 + JSON 序列化的端到端开销约 **9–20ms（中位）**，相对 CDP 的 0.5ms 多 ~10–20ms，这是 SSE/协议层成本；**不含**浏览器启动与初次导航。

---

## 方法与端口

- 脚本：`bench/lib.cjs`（进程树内存采样 / 统计）、`bench/a_mcp_cold.cjs`（A+B+E）、`bench/c_fast.cjs`（C，最终采用）、`bench/d_latency.cjs`（D）、`bench/c_baseline.cjs`（C 的初版，见下）。
- 端口：A 每次用随机空闲端口（先 bind 试探再释放），实际使用 50327 / 51631 / 52000 / 52624 / 53049 / 54767 / 55036 / 55334；没有扫描、占用或清理任何非本次测试的端口。
- 清理：每个用例结束时按记录的 PID 关闭 MCP client / `browser.close()`，再对残留 PID（都是本次 spawn 的）逐个 `process.kill`/`taskkill /T`；测试前基线中**没有任何 chrome.exe**（只有用户的 msedge），测试后复查 `chrome*` 进程为 0，没有残留 node。全部 benchmark 进程均由本次测试启动并按 PID 清理。

## 哪些数字不可靠 / 不能外推

1. **站点侧限流**：`http://example.com` 在压测后期开始返回 503（同 IP 高频访问被限），C 的两轮改用 `https://example.com`（200）；B 用的是 `http://example.com`。两者页面内容相同，但**B/C 的 URL 协议和浏览器二进制都不同**，绝对值不能严格对齐。
2. **网络主导的延迟**：goto 数字受网络抖动影响极大（同一 URL 冷导航 2.0–4.0s 波动；github 热导航第一次仍 7.9s）。这些数只适合当量级，不是 SLA。
3. **WorkingSet 合计重复计共享页**：8 个 chrome 进程各自计一份共享 DLL/PAK 页，WS 合计 > 真实物理占用；PrivateBytes 更接近真实，但也不含共享段。两者都不能直接换算成“机器还能再跑几个实例”。
4. **采样时机**：内存采样固定在 goto 完成后 +400/500ms，chrome 仍可能在初始化/GC，重复测量间有 ±5–10% 漂移（B 的 WS 541.6–574.0、C 的 rep1/rep2 相差 1–6MB）。
5. **机器不空闲**：用户 Edge/DSH/Claude Code 常驻，CPU 竞争使 A 的 `/sse` 就绪（376–1650ms）和导航时间方差很大；headless vs headed 的差异被负载掩盖，不能据此认为 headless 更快。
6. **`--headless` 的 MCP 并非 headless shell**：仍启动全量 `chrome.exe`，所以 B 的 headless 行 ≈ headed 行；若要省内存应显式指定浏览器可执行文件（headless shell）。
7. **E 的 288.9ms 离群值**：32 次里 1 次，疑似首次快照/GC；p95 79.7ms 也比中位高，说明尾部有抖动。
8. **初版 C 脚本失败**：`bench/c_baseline.cjs` 在本环境里出现过静默 `exit 1`（无 stderr）且留下过一次 chrome-headless-shell 孤儿进程；未定位到原因（疑似与 shell/子进程创建上下文有关），最终用等价的 `bench/c_fast.cjs`（硬编码 URL、单浏览器内递进 0→5 context）完成测量，两轮结果一致（见 `c-fast.json`/`c-fast2.json`）。C 的 full-chromium 变体（`channel:'chromium'`，与 MCP 的 `chrome.exe` 同二进制）因时间/限流未跑出有效数据，故 B↔C 的绝对值比较留有余量。
9. **未测**：多实例并发内存、长时间运行的泄漏/增长、wrapper 自身 stdio 转发的额外延迟、`browser_snapshot` 以外工具的端到端延迟。