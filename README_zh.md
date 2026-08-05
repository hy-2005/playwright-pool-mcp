# 🖥️ Browser Pool MCP

> 动态浏览器池 MCP 服务器——每个 agent 拥有独立隔离的浏览器实例。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-green)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Server-blue)](https://modelcontextprotocol.io/)

[English](./README.md) | **中文文档**

一个基于 [Model Context Protocol](https://modelcontextprotocol.io/) 的服务器，包装
[微软官方 `@playwright/mcp`](https://github.com/microsoft/playwright-mcp)，将其变为
**动态浏览器池**：每个独立的调用方（Claude Code 会话 / subagent / 任意 MCP 客户端）
都获得一个独立隔离的 Chrome 实例，实现**并发浏览器自动化而互不冲突**。

## ✨ 特性

- 🧩 **按 agent 隔离** — 每个唯一的 `_agent_id` 拥有独立浏览器。多个 agent 同时操作
  浏览器时，不再出现 `"Browser is already in use"` 报错。
- 🚀 **按需启动** — 浏览器在首次使用时才启动（本地 CLI，约 1 秒），不做预分配。
- 🧹 **自动清理** — 空闲实例 30 分钟后自动关闭；wrapper 崩溃遗留的孤儿实例
  会在启动时自动扫描清理。
- 🛡️ **绝不杀活跃 agent** — 池满时只驱逐**空闲**实例；如果全部忙碌则等待，
  正在运行的 agent 的浏览器永远不会被抢走。
- 🔁 **向后兼容** — 不传 `_agent_id` 时所有调用共享一个 `default` 浏览器，
  保留原有的单会话行为。
- 🌐 **完整 Playwright 工具集** — navigate、click、type、screenshot、evaluate、
  tabs、network 等全部支持，无功能损失。

## 🧠 架构

```
Claude Code 主会话 ──stdio──> playwright-pool-mcp（本服务器）
                                  │
                                  ├── agent "A" ──SSE──> @playwright/mcp :9000 ──> Chrome A
                                  ├── agent "B" ──SSE──> @playwright/mcp :9001 ──> Chrome B
                                  ├── agent "C" ──SSE──> @playwright/mcp :9002 ──> Chrome C
                                  └── "default" ──SSE──> @playwright/mcp :9003 ──> Chrome D
```

wrapper 本身**不直接操作 Chrome**，它按需拉起 `@playwright/mcp` 实例，把工具调用
代理过去，并加上按 agent 路由的隔离逻辑。

## 🚀 快速开始

### 前置条件

- Node.js ≥ 18
- npm

### 安装

```bash
git clone <你的仓库地址> playwright-pool-mcp
cd playwright-pool-mcp
npm install
# 首次使用需要下载 Chromium（如未安装）：
npx playwright install chromium
```

### 配置 Claude Code

**用户级全局配置**（`~/.claude.json`）：

```json
{
  "mcpServers": {
    "playwright-pool": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/playwright-pool-mcp/playwright-pool-script.js"],
      "env": {
        "BROWSER_POOL_BASE_PORT": "9000",
        "BROWSER_POOL_MAX_INSTANCES": "10",
        "BROWSER_POOL_GLOBAL_MAX": "12",
        "BROWSER_POOL_INSTANCE_TIMEOUT_MS": "1800000",
        "BROWSER_POOL_DEBUG": "0"
      }
    }
  }
}
```

重启 Claude Code 后，工具前缀为 `mcp__playwright-pool__*`。

## 💡 用法

### 模式 1：共享模式（向后兼容）

不传 `_agent_id` —— 所有调用共享一个 `default` 浏览器：

```json
mcp__playwright-pool__browser_navigate(url="https://example.com")
mcp__playwright-pool__browser_snapshot()
```

### 模式 2：按 agent 隔离（推荐）

传 `_agent_id` —— 每个唯一的值获得**独立**浏览器：

```json
subagent A: mcp__playwright-pool__browser_navigate(url="https://news.ycombinator.com", _agent_id="agent-a")
subagent B: mcp__playwright-pool__browser_navigate(url="https://github.com/trending",   _agent_id="agent-b")
subagent C: mcp__playwright-pool__browser_navigate(url="https://www.baidu.com",         _agent_id="agent-c")
```

> ⚠️ **重要**：同一 agent 的所有调用必须传**相同**的 `_agent_id`，以保持浏览器状态
> （cookie、登录态、页面导航）。不同 agent 用不同值。

### Subagent 模板

创建 `.claude/agents/web-worker.md`：

```markdown
---
name: web-worker
description: 执行浏览器任务（爬虫/调研/测试/自动化）
tools: mcp__playwright-pool__*, Read, Bash
---

使用 mcp__playwright-pool__browser_navigate 等工具操作浏览器。

**关键规则：每次浏览器工具调用都要传 `_agent_id` 参数。**
主对话可能同时派发多个 web-worker，不同 worker 传不同的 `_agent_id`
确保各自有独立浏览器，互不干扰。

示例：
- mcp__playwright-pool__browser_navigate(url="...", _agent_id="worker-1")
- mcp__playwright-pool__browser_evaluate(function="...", _agent_id="worker-1")

同一个 worker 内部所有调用用同一个 `_agent_id`。
```

## 🛠️ 工具列表

所有工具都支持可选的 `_agent_id` 参数。与 `@playwright/mcp` v0.0.78 完全对齐。

> ℹ️ **元素定位**：交互类工具使用 `target`（快照 ref 或 CSS 选择器）。
> `ref` 参数作为 `target` 的别名被接受（Claude Code 客户端会映射为 ref 调用）。

| 工具 | 说明 |
|------|------|
| `browser_navigate` | 导航到 URL |
| `browser_navigate_back` | 后退 |
| `browser_snapshot` | 页面可访问性快照（结构化，适合 LLM 阅读） |
| `browser_take_screenshot` | 截图（PNG/JPEG） |
| `browser_click` | 点击元素 |
| `browser_type` | 输入文本 |
| `browser_press_key` | 按键 |
| `browser_hover` | 悬停元素 |
| `browser_select_option` | 下拉选择 |
| `browser_drag` / `browser_drop` | 拖拽 / 放下 |
| `browser_evaluate` | 执行 JavaScript |
| `browser_wait_for` | 等待条件 |
| `browser_find` | 在页面快照中查找文本 |
| `browser_fill_form` | 批量填写表单（JSON 数组：`{name, target, type, value}`） |
| `browser_tabs` | 标签页管理 |
| `browser_resize` | 调整窗口大小 |
| `browser_handle_dialog` | 处理 alert/confirm 弹窗 |
| `browser_file_upload` | 上传文件 |
| `browser_console_messages` | 获取控制台日志 |
| `browser_network_requests` / `browser_network_request` | 网络请求 |
| `browser_mouse_move_xy` / `browser_mouse_click_xy` / `browser_mouse_drag_xy` / `browser_mouse_down` / `browser_mouse_up` / `browser_mouse_wheel` | 鼠标控制（屏幕坐标） |
| `browser_run_code_unsafe` | 执行任意代码（危险） |
| `browser_close` | 关闭该 agent 的浏览器 |
| `pool_status` | 查看池状态（按 agent） |

## ⚙️ 配置

全部配置通过 `~/.claude.json` 的环境变量完成——**无需改代码**：

| 环境变量 | 默认值 | 说明 |
|---------|--------|------|
| `BROWSER_POOL_BASE_PORT` | `9000` | 浏览器实例起始端口 |
| `BROWSER_POOL_MAX_INSTANCES` | `10` | **每个 wrapper** 的最大并发浏览器实例数（每个约占用 300MB 内存） |
| `BROWSER_POOL_GLOBAL_MAX` | `0`（不启用） | **跨所有会话**的全局浏览器实例上限（多个 Claude Code 窗口共享）。基于文件锁计数器（`~/.browser-pool/`）。例如设为 `12` 可限制所有会话合计最多 12 个实例。 |
| `BROWSER_POOL_INSTANCE_TIMEOUT_MS` | `1800000` | 空闲回收时间（毫秒），默认 30 分钟 |
| `BROWSER_POOL_DEBUG` | `0` | 设为 `1` 开启调试日志（写入 `debug.log`） |

修改后重启 Claude Code 生效。

> 💡 **全局上限**（`BROWSER_POOL_GLOBAL_MAX`）：每个 Claude Code 窗口运行独立的 wrapper，
> 而 `BROWSER_POOL_MAX_INSTANCES` 只限制该 wrapper。若要在**所有会话**间限制浏览器总数
> （例如两个窗口合计最多 12 个），在每个会话的配置里都设置相同的 `BROWSER_POOL_GLOBAL_MAX`。
> 槽位通过带锁保护的计数器文件（`~/.browser-pool/global-count`）统计，实例关闭或
> wrapper 优雅退出时会自动归还。

## 🔍 工作原理

1. 收到任何浏览器工具调用 → wrapper 提取 `_agent_id`（默认 `"default"`）
2. 查按 agent 的分配表 → 实例存活则复用
3. 没有则：检查全局上限（`BROWSER_POOL_GLOBAL_MAX`）→ 找空闲端口 → 启动本地 `@playwright/mcp` CLI（`node cli.js --port X --isolated`）
4. 调用期间将实例标记为 `busy`，驱逐逻辑不会杀掉正在执行的调用
5. 池满了？只驱逐**空闲**实例（最旧优先）；全部忙碌则最多等待 60 秒
6. 空闲超过 30 分钟 → 自动关闭；wrapper 启动时扫描清理孤儿实例（带 PPID 保护，不会误杀其他存活会话的浏览器）
7. 全局槽位：拉起前占用、实例关闭或 wrapper 优雅退出时归还

## 📦 依赖

- [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk) — MCP 协议
- [`@playwright/mcp`](https://github.com/microsoft/playwright-mcp) — 浏览器自动化引擎
- [`zod`](https://zod.dev/) — 参数校验

## 📄 许可证

[MIT](LICENSE)
