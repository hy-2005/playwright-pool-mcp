#!/usr/bin/env node
/**
 * playwright-pool-mcp — 动态浏览器池 MCP 服务器。
 *
 * 包装 @playwright/mcp，让多个 MCP 客户端（Claude Code 会话、subagent 等）
 * 可以并发操作浏览器而互不冲突。
 *
 * 架构：
 *   MCP 客户端 ──stdio──> 本服务器 ──SSE──> @playwright/mcp ──> Chrome
 *
 * 本包装器不直接操作 Chrome，而是按需拉起 @playwright/mcp 实例，
 * 并把工具调用代理给它们。
 *
 * 隔离机制：
 *   每个唯一的 `_agent_id` 参数对应一个独立的浏览器实例。
 *   - 不传 `_agent_id` → 所有调用共享 "default" 实例（向后兼容）。
 *   - 传 `_agent_id`     → 每个唯一值获得一个隔离的浏览器。
 */

const { spawn, execSync } = require('child_process');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { SSEClientTransport } = require('@modelcontextprotocol/sdk/client/sse.js');
const { z } = require('zod');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// 日志 — 全部输出到 stderr（stdout 保留给 MCP 协议通信）。
// 仅当 BROWSER_POOL_DEBUG=1 时才写入 debug.log。
// ---------------------------------------------------------------------------
const LOG_FILE = path.join(__dirname, 'debug.log');
const DEBUG = process.env.BROWSER_POOL_DEBUG === '1';

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  if (DEBUG) fs.appendFileSync(LOG_FILE, line);
  console.error(msg);
}
function warn(msg) {
  const line = `[${new Date().toISOString()}] [WARN] ${msg}\n`;
  if (DEBUG) fs.appendFileSync(LOG_FILE, line);
  console.error(line.trim());
}

// ---------------------------------------------------------------------------
// 配置 — 全部可通过环境变量调整（在 ~/.claude.json 中配置）。
// ---------------------------------------------------------------------------
const BASE_PORT           = parseInt(process.env.BROWSER_POOL_BASE_PORT, 10) || 9000;
const MAX_INSTANCES       = parseInt(process.env.BROWSER_POOL_MAX_INSTANCES, 10) || 10;
const INSTANCE_TIMEOUT_MS = parseInt(process.env.BROWSER_POOL_INSTANCE_TIMEOUT_MS, 10) || (30 * 60 * 1000);
// 全局实例上限：跨所有 wrapper 会话共享（0 或未设置 = 不启用全局限制）
const GLOBAL_MAX = parseInt(process.env.BROWSER_POOL_GLOBAL_MAX, 10) || 0;

// 全局计数状态文件目录（跨会话共享）
const STATE_DIR = path.join(os.homedir(), '.browser-pool');
const GLOBAL_COUNT_FILE = path.join(STATE_DIR, 'global-count');
const GLOBAL_LOCK_FILE = path.join(STATE_DIR, 'global.lock');

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------
/** 端口 → { process, client, lastUsed, agentId, busy } */
const instances = new Map();
/** agentId → { port, client, hasActivePage, lastUsed } */
const agentAssignments = new Map();
let nextPort = BASE_PORT;
const HOST_SESSION_ID = `session-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

/** 从工具参数中提取池路由键；缺省时回落到共享实例。 */
const getAgentId = (args) => (args && args._agent_id) || 'default';

/** 转发参数给 @playwright/mcp 之前，剔除 `_agent_id` 字段。 */
const stripAgentId = (args) => {
  if (!args) return {};
  const { _agent_id, ...rest } = args;
  return rest;
};

// ---------------------------------------------------------------------------
// 全局实例计数（跨会话共享上限）
// ---------------------------------------------------------------------------

/**
 * 获取全局互斥锁（通过独占创建锁文件实现跨进程原子性）。
 * 最多等待 10 秒，超时抛错。
 */
async function acquireGlobalLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const deadline = Date.now() + 10000;
  while (true) {
    try {
      const fd = fs.openSync(GLOBAL_LOCK_FILE, 'wx'); // 独占创建，已存在则抛错
      fs.closeSync(fd);
      return;
    } catch (e) {
      if (Date.now() > deadline) {
        throw new Error('等待全局锁超时（可能有崩溃残留的锁文件）');
      }
      await new Promise(r => setTimeout(r, 50));
    }
  }
}

/** 释放全局互斥锁。 */
function releaseGlobalLock() {
  try { fs.unlinkSync(GLOBAL_LOCK_FILE); } catch (e) { /* 锁已不存在 */ }
}

/** 读取全局已使用实例数。 */
function readGlobalCount() {
  try {
    const raw = fs.readFileSync(GLOBAL_COUNT_FILE, 'utf8').trim();
    return parseInt(raw, 10) || 0;
  } catch (e) {
    return 0; // 文件不存在 → 0
  }
}

/** 写入全局已使用实例数。 */
function writeGlobalCount(count) {
  fs.writeFileSync(GLOBAL_COUNT_FILE, String(count), 'utf8');
}

/**
 * 尝试占用一个全局实例槽位。
 * 未启用全局上限时直接返回 true。
 * @returns {boolean} 是否成功占用（false = 已达到全局上限）
 */
async function tryAcquireGlobalSlot() {
  if (!GLOBAL_MAX) return true;
  await acquireGlobalLock();
  try {
    const count = readGlobalCount();
    if (count >= GLOBAL_MAX) return false;
    writeGlobalCount(count + 1);
    return true;
  } finally {
    releaseGlobalLock();
  }
}

/** 归还一个全局实例槽位（启动时/退出时都要调用）。 */
async function releaseGlobalSlot() {
  if (!GLOBAL_MAX) return;
  await acquireGlobalLock();
  try {
    const count = readGlobalCount();
    writeGlobalCount(Math.max(0, count - 1));
  } finally {
    releaseGlobalLock();
  }
}

/** 检查指定 TCP 端口是否已被占用。 */
function isPortInUse(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(true));
    s.once('listening', () => { s.close(); resolve(false); });
    s.listen(port, '127.0.0.1');
  });
}

/** 轮询等待拉起的 @playwright/mcp 的 SSE 端点可用。 */
function waitForServer(port, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const http = require('http');
    const check = () => {
      const req = http.request(
        { hostname: 'localhost', port, path: '/sse', method: 'GET', timeout: 2000 },
        (res) => { res.destroy(); resolve(); }
      );
      req.on('error', () => {
        if (Date.now() - start > timeout) reject(new Error(`Timeout waiting on port ${port}`));
        else setTimeout(check, 1000);
      });
      req.end();
    };
    // 先给子进程留出启动时间，再进行探测。
    setTimeout(check, 5000);
  });
}

/** 建立到已拉起 @playwright/mcp 实例的 MCP 客户端连接。 */
async function createMcpClient(port) {
  const transport = new SSEClientTransport(
    new URL(`http://localhost:${port}/sse`),
    { requestTimeout: 30000 }
  );
  const client = new Client({ name: 'playwright-pool', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------
// 注意：schema 必须是裸的 ZodRawShape 对象（{ 字段: zod类型 }）。
//
// MCP SDK 1.25.2 的 server.tool() 重载解析依赖 `isZodRawShapeCompat()`：
// 只有当至少一个属性值是 Zod 类型时才返回 true。其他对象形态会被当作
// 工具注解（annotations）处理，导致 inputSchema 为空 —— 客户端看到空 schema，
// 所有参数都会被丢弃。
//
// 因此：请使用 zod 类型的裸对象。不要用 z.object() 包装，也不要传纯 JSON Schema。

/**
 * 给工具 schema 追加 `_agent_id` 路由参数。
 * 必须显式声明（不能只靠宽松校验），这样客户端才能在 schema 里看到它。
 */
const withAgent = (props = {}) => ({
  ...props,
  _agent_id: z.string().optional()
    .describe('隔离键：同一 agent 的所有调用传相同的值以保持其浏览器；不同 agent 传不同的值以获取独立浏览器。省略则共享默认浏览器。')
});

const _str  = (desc) => z.string().describe(desc);
const _num  = (desc) => z.number().describe(desc);
const _bool = (desc) => z.boolean().describe(desc);
const _arr  = (desc) => z.array(z.string()).describe(desc);

const TOOL_DEFS = [
  // 导航
  { name: 'browser_navigate',         description: '导航到 URL',                                             props: { url: _str('目标 URL') } },
  { name: 'browser_navigate_back',    description: '后退',                                                   props: {} },
  { name: 'browser_navigate_forward', description: '前进',                                                   props: {} },

  // 读取 / 快照
  { name: 'browser_snapshot',         description: '获取页面可访问性快照（结构化，适合 LLM 阅读）',          props: {} },
  { name: 'browser_take_screenshot',  description: '截图（默认 fullPage=false）',                            props: { fullPage: _bool('是否整页截图（默认 false）') } },
  { name: 'browser_screenshot',       description: '截图（别名）',                                           props: { fullPage: _bool('是否整页截图（默认 false）') } },
  { name: 'browser_console_messages', description: '获取控制台消息',                                         props: { level: _str('日志级别过滤') } },
  { name: 'browser_network_requests', description: '获取网络请求活动',                                       props: {} },
  { name: 'browser_get_url',          description: '获取当前页面 URL',                                       props: {} },

  // 交互
  { name: 'browser_click',            description: '点击元素（element = a11y 引用，ref = CSS 选择器）',       props: { element: _str('可访问性树中的元素 id'), ref: _str('CSS 选择器兜底') } },
  { name: 'browser_type',             description: '向元素输入文本',                                         props: { element: _str('元素'), ref: _str('CSS 选择器'), text: _str('要输入的文本'), submit: _bool('输入后按回车') } },
  { name: 'browser_press_key',        description: '按下键盘按键',                                           props: { key: _str('键名，如 Enter') } },
  { name: 'browser_hover',            description: '悬停在元素上',                                           props: { element: _str('元素'), ref: _str('CSS 选择器') } },
  { name: 'browser_select_option',    description: '在下拉框中选择选项',                                     props: { element: _str('元素'), ref: _str('CSS 选择器'), values: _arr('要选中的值') } },
  { name: 'browser_drag',             description: '把元素 A 拖到元素 B',                                    props: { start_selector: _str('起点 CSS 选择器'), end_selector: _str('终点 CSS 选择器') } },
  { name: 'browser_drop',             description: '放下被拖拽的元素',                                       props: { selector: _str('CSS 选择器') } },

  // JS / 等待
  { name: 'browser_evaluate',         description: '在页面中执行 JavaScript（函数字符串）',                  props: { function: _str('要执行的 JS 函数/表达式') } },
  { name: 'browser_wait_for',         description: '等待条件',                                               props: { time: _num('等待毫秒数'), text: _str('等待文本出现'), textGone: _str('等待文本消失') } },

  // 标签页 / 窗口
  { name: 'browser_tabs',             description: '管理标签页（action: list|new|close|select）',            props: { action: _str('list|new|close|select'), index: _num('标签页索引') } },
  { name: 'browser_resize',           description: '调整浏览器窗口大小',                                     props: { width: _num('宽度'), height: _num('高度') } },
  { name: 'browser_handle_dialog',    description: '处理 alert/confirm 弹窗',                                props: { accept: _bool('接受或拒绝'), promptText: _str('prompt 弹窗的输入文本') } },
  { name: 'browser_file_upload',      description: '上传文件',                                               props: { paths: _arr('要上传的文件路径') } },

  // 生命周期
  { name: 'browser_close',            description: '关闭该 agent 的浏览器',                                  props: {} },
];

/** 会创建页面的工具（跳过"需有活动页面"的前置检查）。 */
const PAGE_CREATORS = new Set(['browser_navigate']);
/** 会销毁页面状态的工具。 */
const PAGE_DESTROYERS = new Set(['browser_close']);

// ---------------------------------------------------------------------------
// 池核心逻辑
// ---------------------------------------------------------------------------

/**
 * 获取（或按需创建）分配给某 agent 的浏览器实例。
 *
 * 池满时的驱逐策略：只驱逐「空闲」实例（最久未用优先）。
 * 绝不驱逐「忙碌」实例 —— 正在运行的 agent 的浏览器不能被抢走。
 * 如果所有实例都忙碌，则最多等待 60 秒。
 */
async function getOrCreateInstance(agentId) {
  // 若该 agent 已有存活实例，直接复用。
  const existing = agentAssignments.get(agentId);
  if (existing && instances.has(existing.port)) {
    const now = Date.now();
    instances.get(existing.port).lastUsed = now;
    existing.lastUsed = now;
    return existing;
  }
  if (existing) agentAssignments.delete(agentId); // 实例已死

  // 池已满 → 驱逐最旧的空闲实例；若全部忙碌则等待腾位。
  if (instances.size >= MAX_INSTANCES) {
    const waitUntil = Date.now() + 60000;
    while (true) {
      let idlePort = null;
      let idleTime = Infinity;
      for (const [port, inst] of instances) {
        if (inst.busy > 0) continue; // 调用进行中，跳过
        if (inst.lastUsed < idleTime) { idleTime = inst.lastUsed; idlePort = port; }
      }
      if (idlePort) {
        log(`[pool] 驱逐空闲实例端口 ${idlePort}`);
        await killInstance(idlePort);
        break;
      }
      if (Date.now() > waitUntil) {
        throw new Error(`池已满（${MAX_INSTANCES}）且所有实例忙碌。请稍后重试，或调大 BROWSER_POOL_MAX_INSTANCES。`);
      }
      await new Promise(r => setTimeout(r, 500));
    }
  }

  // 寻找空闲端口。
  let port = nextPort;
  let attempts = 0;
  while (attempts < 100) {
    if (!instances.has(port) && !(await isPortInUse(port))) break;
    port++;
    if (port > BASE_PORT + 100) port = BASE_PORT;
    attempts++;
  }
  if (attempts >= 100) throw new Error('范围内无可用端口');
  nextPort = port + 1;

  // 全局上限检查：跨所有 wrapper 会话共享。达到上限则拒绝拉起。
  const slotOk = await tryAcquireGlobalSlot();
  if (!slotOk) {
    throw new Error(`全局浏览器实例已达上限（${GLOBAL_MAX}）。请稍后重试，或调大 BROWSER_POOL_GLOBAL_MAX。`);
  }

  log(`[pool] 为 agent "${agentId}" 在端口 ${port} 拉起 Playwright`);

  // 启动本地安装的 @playwright/mcp CLI。使用本地二进制（而非
  // `npx @playwright/mcp@latest`）可避免 registry 查询，约 1 秒启动。
  const pwCli = path.join(__dirname, 'node_modules', '@playwright', 'mcp', 'cli.js');
  const proc = spawn(process.execPath, [pwCli, '--port', String(port), '--isolated', '--caps', 'vision'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: false
  });

  proc.stdout.on('data', d => console.error(`[pw:${port}:out] ${d.toString().trim()}`));
  proc.stderr.on('data', d => console.error(`[pw:${port}:err] ${d.toString().trim()}`));
  proc.on('exit', code => {
    console.error(`[pool] 端口 ${port} 已退出 (code=${code})`);
    const inst = instances.get(port);
    if (inst && !inst.slotReturned) {
      inst.slotReturned = true;
      releaseGlobalSlot(); // 归还全局槽位
    }
    instances.delete(port);
    for (const [aid, a] of agentAssignments) {
      if (a.port === port) agentAssignments.delete(aid);
    }
  });

  await waitForServer(port);
  const client = await createMcpClient(port);

  instances.set(port, { process: proc, client, lastUsed: Date.now(), agentId, busy: 0, slotReturned: false });
  const assignment = { port, client, hasActivePage: false, lastUsed: Date.now() };
  agentAssignments.set(agentId, assignment);
  return assignment;
}

/** 关闭浏览器实例并清理其簿记。 */
async function killInstance(port) {
  const inst = instances.get(port);
  if (!inst) return;
  log(`[pool] 关闭端口 ${port}（agent "${inst.agentId}"）`);
  try { await inst.client.close(); } catch (e) { /* 已关闭 */ }
  try { inst.process.kill(); } catch (e) { /* 已退出 */ }
  if (!inst.slotReturned) {
    inst.slotReturned = true;
    releaseGlobalSlot(); // 归还全局槽位
  }
  instances.delete(port);
}

/**
 * 把工具调用转发给该 agent 的浏览器实例。
 * 调用期间将实例标记为 `busy`，确保驱逐逻辑不会在调用中途杀死它。
 */
async function proxyToolCall(toolName, args, agentId) {
  const assignment = await getOrCreateInstance(agentId);
  const inst = instances.get(assignment.port);
  if (inst) inst.busy = (inst.busy || 0) + 1;
  log(`[proxy] agent="${agentId}" → ${toolName}`);
  try {
    const result = await assignment.client.callTool({ name: toolName, arguments: args || {} });
    return (result && result.content) ? result : { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    log(`[proxy] 出错 agent="${agentId}" ${toolName}: ${error.message}`);
    return { content: [{ type: 'text', text: `错误: ${error.message}` }], isError: true };
  } finally {
    if (inst) inst.busy = Math.max(0, (inst.busy || 1) - 1);
  }
}

/** 若该 agent 尚未导航到任何页面，返回错误响应。 */
function requireActivePage(agentId) {
  const a = agentAssignments.get(agentId);
  if (!a || !a.hasActivePage) {
    return {
      content: [{ type: 'text', text: `agent "${agentId}" 没有活动页面。请先调用 browser_navigate。` }],
      isError: true
    };
  }
  return null;
}

/** 供 pool_status 工具使用的池状态快照。 */
function getPoolStatus() {
  const agents = [];
  for (const [agentId, a] of agentAssignments) {
    agents.push({
      agentId,
      port: a.port,
      hasActivePage: a.hasActivePage,
      idleMinutes: Math.round((Date.now() - a.lastUsed) / 60000)
    });
  }
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        sessionId: HOST_SESSION_ID,
        totalInstances: instances.size,
        maxInstances: MAX_INSTANCES,
        globalUsed: GLOBAL_MAX ? readGlobalCount() : null, // 全局已用（未启用时为 null）
        globalMax: GLOBAL_MAX || null,                      // 全局上限（未启用时为 null）
        agents
      }, null, 2)
    }]
  };
}

// 定时回收空闲实例（跳过忙碌的）。
setInterval(() => {
  const now = Date.now();
  for (const [port, inst] of instances) {
    if (inst.busy > 0) continue; // 绝不杀死进行中的调用
    if (now - inst.lastUsed > INSTANCE_TIMEOUT_MS) {
      log(`[pool] 端口 ${port}（agent "${inst.agentId}"）空闲超时`);
      killInstance(port);
    }
  }
}, 60000);

// ---------------------------------------------------------------------------
// 启动清理
// ---------------------------------------------------------------------------

/**
 * 清理 wrapper 崩溃后遗留的孤儿 @playwright/mcp 进程。
 *
 * 跨会话安全：只杀「父进程已死」的真孤儿。
 * 通过 PPID 判断 —— 若进程的父进程仍是活着的 node.exe（另一个活着的
 * Claude Code 会话的 wrapper），则跳过，绝不误杀其他会话的浏览器。
 *
 * 在 MCP 握手完成后于后台执行，避免阻塞启动。
 */
function cleanupStaleInstances() {
  const portStart = BASE_PORT;
  const portEnd = BASE_PORT + 100;
  try {
    const out = execSync('netstat -ano', { encoding: 'utf8', windowsHide: true });
    const pids = new Set();
    for (const line of out.split('\n')) {
      if (!line.includes('LISTENING')) continue;
      // 匹配 IPv6 [::1]:PORT 或 IPv4 127.0.0.1:PORT
      const m = line.match(/\[::1\]:(\d+)\s|127\.0\.0\.1:(\d+)\s|0\.0\.0\.0:(\d+)\s/);
      if (!m) continue;
      const port = parseInt(m[1] || m[2] || m[3], 10);
      if (port >= portStart && port <= portEnd) {
        const parts = line.trim().split(/\s+/);
        const pid = parseInt(parts[parts.length - 1], 10);
        if (pid) pids.add(pid);
      }
    }
    for (const pid of pids) {
      try {
        // 只处理 node.exe（playwright 实例都是 node 进程）
        const cl = execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { encoding: 'utf8', windowsHide: true });
        if (!/node\.exe/i.test(cl)) continue;

        // 查询父进程 PID（wmic 查询失败时保守处理：不杀，避免误杀活跃实例）
        let ppid = null;
        try {
          const wmicOut = execSync(
            `wmic process where "processid=${pid}" get parentprocessid /value`,
            { encoding: 'utf8', windowsHide: true }
          );
          const m = wmicOut.match(/ParentProcessId=(\d+)/i);
          if (m) ppid = parseInt(m[1], 10);
        } catch (e) {
          warn(`无法查询 PID ${pid} 的父进程，跳过`);
          continue;
        }

        // 父进程还活着且是 node.exe → 属于另一个活跃的 wrapper 会话，跳过
        if (ppid) {
          try {
            const parent = execSync(`tasklist /FI "PID eq ${ppid}" /FO CSV /NH`, { encoding: 'utf8', windowsHide: true });
            if (/node\.exe/i.test(parent)) continue;
          } catch (e) { /* 父进程已消失 → 是孤儿，继续往下杀 */ }
        }

        console.error(`[pool] 清理孤儿 playwright 进程 PID ${pid}（端口范围 ${portStart}-${portEnd}）`);
        execSync(`taskkill /F /PID ${pid}`, { windowsHide: true, stdio: 'ignore' });
      } catch (e) { /* 进程已消失 */ }
    }
  } catch (e) {
    warn(`孤儿进程清理扫描失败: ${e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

async function main() {
  const server = new McpServer({ name: 'playwright-pool', version: '1.0.0' });

  log(`[init] 注册 ${TOOL_DEFS.length} 个工具`);

  for (const def of TOOL_DEFS) {
    const tName = def.name;

    server.tool(tName, def.description, withAgent(def.props), async (args) => {
      const agentId = getAgentId(args);
      const pwArgs = stripAgentId(args);

      // @playwright/mcp 要求 fullPage 必须存在，这里默认补 false。
      if ((tName === 'browser_take_screenshot' || tName === 'browser_screenshot')
          && pwArgs.fullPage === undefined) {
        pwArgs.fullPage = false;
      }

      const isCreator = PAGE_CREATORS.has(tName);
      const isDestroyer = PAGE_DESTROYERS.has(tName);

      // 除非工具本身会创建/销毁页面，否则要求先有活动页面。
      if (!isCreator && !isDestroyer) {
        if (tName !== 'browser_tabs' || args.action !== 'new') {
          const check = requireActivePage(agentId);
          if (check) return check;
        }
      }

      try {
        const result = await proxyToolCall(tName, pwArgs, agentId);
        if (!result.isError) {
          if (isCreator || (tName === 'browser_tabs' && args.action === 'new')) {
            const a = agentAssignments.get(agentId);
            if (a) a.hasActivePage = true;
          } else if (isDestroyer) {
            const a = agentAssignments.get(agentId);
            if (a) a.hasActivePage = false;
          }
        }
        return result;
      } catch (err) {
        return { content: [{ type: 'text', text: `错误: ${err.message}` }], isError: true };
      }
    });
    log(`[init]   已注册: ${tName}`);
  }

  // 池管理工具。
  server.tool('pool_status', '查看浏览器池状态（按 agent）', {}, async () => getPoolStatus());
  server.tool('pool_test', '测试异步响应', { message: z.string() }, async (args) => {
    await new Promise(r => setTimeout(r, 100));
    return { content: [{ type: 'text', text: `收到: ${args.message}` }] };
  });

  log(`[init] 共 ${TOOL_DEFS.length} 个浏览器工具 + 2 个池管理工具`);

  // 优雅退出：关闭所有拉起的浏览器。
  const cleanup = () => {
    console.error('[pool] 正在关闭...');
    for (const [port] of instances) killInstance(port);
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  // 必须先连接 transport —— MCP 握手必须立即完成，
  // 否则 Claude Code 会超时并丢弃该服务器。
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`[pool] 服务器就绪。会话: ${HOST_SESSION_ID}`);
  log(`[pool] 提示：传 _agent_id 隔离；省略则共享默认实例。`);

  // 后台清理残留 playwright 实例（不阻塞握手）。
  setTimeout(cleanupStaleInstances, 2000);
}

main().catch(err => {
  console.error('[pool] 致命错误:', err);
  process.exit(1);
});
