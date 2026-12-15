# DSH 已安装版本里 MCP server 的生命周期与能力边界

调研对象（只读）：`D:\software\DSH\dsh\resources\app.asar\dsh\`（asar 内是明文源码，含 `src/*.ts`）。
路径前缀约定：下文 `dsh/...` 均指 `D:\software\DSH\dsh\resources\app.asar\dsh\...`。
版本线索：`dsh/node_modules/@deepseek-ai/dsh-mcp-client/package.json:4` = 0.3.0-rc.2；MCP 客户端 SDK = `@modelcontextprotocol/client` 2.2.0（同文件 :58）。
profile：`C:\Users\zktt\.dsh\profiles\desktop`（`DSH_PROFILE=desktop`）。

## 1. MCP server 配置从哪里来

四种来源，全部最终都变成一个 `@deepseek-ai/dsh-mcp-client` 插件实例（每个实例连一个 server）：

1. **profile 的 cordis.yml / cordis.patch.yml**（Loader 配置）。本机 `C:\Users\zktt\.dsh\profiles\desktop\cordis.yml:1-4` 是空数组 `[]`，注释明确“改 cordis.patch.yml 而不是这个文件”；`cordis.patch.yml` 目前没有任何 mcp 条目。
2. **bundle 的 cordis.patch.yml**（安装的插件包）。`dsh/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml:167-173` 挂了 `mcp-manager`（`@deepseek-ai/dsh-mcp-manager`），注释写着“One shared MCP server fleet: Settings-configured servers plus servers that installed plugins register”；`dsh-base/cordis.patch.yml:535-536` 挂 `mcp-resources`。
3. **Settings/管理器的持久化条目**：`dsh-mcp-manager` 的 Config 是 `servers: Record<serverName, entry>`（`dsh/node_modules/@deepseek-ai/dsh-mcp-manager/src/index.ts:43-51`），条目由 Settings 写回 Loader 配置并 `/loader/volatile-update` 热协调（同文件 :2-12、:146）。插件也可以用 `ctx.mcpManager.register()` 贡献条目（同文件 :97、:140）。
4. **agent preset**：preset 的 `plugins` 列表可以包含任意插件行（`dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/compositions.md:59-61、:73`），因此可以把 `mcp-client` 作为 preset 行挂载；但“Preset revisions are eagerly activated once and shared by their selecting Agents”（同文件 :73），见第 2 节结论。

stdio server 的声明形式（最小可运行，来自 `dsh/node_modules/@deepseek-ai/dsh-mcp-client/README.md:34-44`）：

```yaml
- id: mcp-github
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: github
    transport: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-github']
    env:
      GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN
```

其余可选字段（`dsh/node_modules/@deepseek-ai/dsh-mcp-client/src/index.ts:61-97`）：`cwd`、`toolCallTimeoutMs`、`startupTimeoutMs`、`closeTimeoutMs`、`failOnStartupError`、`reconnect{initialDelayMs,maxDelayMs,maxAttempts}`、`toolLoading: eager|on-demand`、`maxInstructionBytes`。streamable-http 用 `url` + `headers`（同文件 :100-133）。配置式插件模板见 `dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/templates/mcp/cordis.patch.yml:3`。

## 2. 进程模型：全局一个，不是每 session / 每 agent 一个

- 每个 `mcp-client` 实例 = 一条连接。stdio 时由 MCP SDK 的 `StdioClientTransport` fork 一个子进程（`dsh/node_modules/@deepseek-ai/dsh-mcp-client/src/transport.ts:33-41`）。实例由 Loader 行/管理器条目决定，与 session 无关。
- 常驻部署（桌面/Web）里这些实例挂在 **Host 根作用域的单例管理器** 下：`dsh-mcp-manager` 在 web-app bundle 里挂一次（`dsh/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml:167-173`），它的 `mount()` 把每个条目的实例挂在自己的 fiber 下（`dsh/node_modules/@deepseek-ai/dsh-mcp-manager/src/index.ts:483-488`），注释为“one fleet of `dsh-mcp-client` entries”（同文件 :2）。⇒ **整个 DSH Host 内每个 server 只有一个进程**，所有 session/agent 共享。
- **子代理不新起进程**：subagent 是在同一 Host 进程内创建的 Agent（`dsh/node_modules/@deepseek-ai/dsh-subagent/README.md:34-45`、`dsh/node_modules/@deepseek-ai/dsh-scope/README.md:27`「a tool registered through `agent.ctx` is visible only to that agent」）。根作用域注册的 MCP 工具对子代理可见，用的是同一条连接、同一个子进程。唯一“按 agent 隔离”的手段是 preset 行 + scope：`dsh/node_modules/@deepseek-ai/dsh-mcp-client/src/index.ts:52-57` 说明命名空间唯一性按“注册 scope”校验、不同 Agent 之间可复用同名；但 preset 修订是“激活一次、被选用它的 Agent 共享”（compositions.md:73），所以**也不能得到每 session 一个进程**。
- **没有把 sessionId / agent 名 / cwd 传给子进程**：stdio 的 env = `scrubbedParentEnv()` + 配置里显式写的 `env`（`dsh/node_modules/@deepseek-ai/dsh-mcp-client/src/transport.ts:21-23、:36-41`）；`scrubbedParentEnv()` 会删掉凭证形状变量和全部 `DSH_*`（`dsh/node_modules/@deepseek-ai/dsh-subprocess/src/index.ts:58-76`）。args/cmd 来自静态配置，不注入任何运行时身份。

## 3. 握手：clientInfo、capabilities

- 正式连接：`new Client({ name: 'dsh-mcp-client', version: '0.0.1' }, { capabilities: {}, versionNegotiation: { mode: 'auto' }, listChanged: { tools: {...} } })`（`dsh/node_modules/@deepseek-ai/dsh-mcp-client/src/connection.ts:385-388`）。
- 启动前的连通性探测是一个**独立临时进程**，其 clientInfo 是 `dsh-mcp-probe` / `0.0.1`（`dsh/node_modules/@deepseek-ai/dsh-mcp-client/src/probe.ts:69`），capabilities 同样为空。
- 因此：`capabilities: {}` ⇒ **不声明 roots、sampling、elicitation**；没有自定义 `experimental`；HTTP 只带配置里静态写的 headers（transport.ts:42-49）。**没有任何字段能识别“是哪个 session / agent 在调用”**。
- 协议层附带信息（服务端可读但无用）：SDK 会协商 2026-07-28 协议（mcp-client README.md:12、:28），该方言把 clientInfo/clientCapabilities 放进每个请求的 `_meta` 信封（`dsh/node_modules/@modelcontextprotocol/client/dist/src-xKF0PJN-.mjs:3884、:3925-3926`）——内容仍是同一个 `dsh-mcp-client`，不含 agent/session。

## 4. 工具路由、并发、取消

- 命名：`mcp__<serverName>__<rawName>`（`dsh/node_modules/@deepseek-ai/dsh-mcp-client/src/index.ts:3-4`；拼装在 `src/tools.ts:208`）。总长上限 64 字符，超长时截断并加 `_<hash>` 后缀（`src/tools.ts:122、:146-160`），以满足 DeepSeek function-name 约定。on-demand 模式下不直接注册，而是在系统提示里列目录、由 agent 加载（`src/index.ts:93-96`）。
- 并发：DSH 工具管线里 **只有显式声明 `isConcurrencySafe` 且返回 true 的调用才算 parallel，其它（未声明/未知/异常的）一律 exclusive**（`dsh/node_modules/@deepseek-ai/dsh-tools/src/pipeline.ts:162-180`）。mcp-client 生成的工具定义从不声明它（`src/tools.ts:425-451` 无该字段） ⇒ **同一连接上的 MCP 工具调用在 DSH 侧是串行的**。与之相对，resources 工具显式声明了 `isConcurrencySafe: () => true`（`dsh/node_modules/@deepseek-ai/dsh-mcp-resources/src/tools.ts:32-39`），所以资源读取是并行分发的。
- 取消：DSH 把 agent 的取消信号与连接代际信号合并后交给 SDK：`client.callTool({name, arguments: args}, { signal: AbortSignal.any([execution.signal, opts.signal]), timeout, toolDefinition })`（`src/tools.ts:236-246`）。**DSH 不发送 `notifications/cancelled`**：本版本 SDK 对 2026 代连接是“abort 这一请求的流”作为取消信号，而不是 POST `notifications/cancelled`（`dsh/node_modules/@modelcontextprotocol/client/dist/index.mjs:5321-5327`），取消只通过 `requestSignal` 传给传输层（`dist/src-xKF0PJN-.mjs:6239`）；唯一真正发 `notifications/cancelled` 的地方是 `subscriptions/listen` 的收尾（`dist/index.mjs:4006-4011`）。⇒ 浏览器 server 侧要自己把“连接/请求被 abort”当成取消。
- 另有 note：工具列表变化会自动重同步（`connection.ts:387`、`:426-430`），断线按指数退避重连（`connection.ts:39-57`）。

## 5. 结果能力：image 支持、structuredContent、大小限制

- **image 支持**：是。MCP `content` 里的 `type:'image'` 块会被转成 DSH 的持久图像附件（`src/tools.ts:111-135` 的 `IMAGE_MEDIA_TYPES` 只接受 png/jpeg/webp/gif；`src/tools.ts:512-541` 的 `prepareImageProjection` 解码 base64 → attachment；`:581` 若取消则放弃落盘）。模型侧看到的是图片 + attachment 引用，不是 base64 文本。
- **structuredContent**：是。输出 schema 里保留 `structuredContent`，并用 Ajv 按 server 的 `outputSchema` 校验，不合格报 `MCP_INVALID_RESULT`（`src/tools.ts:206、:218-225、:249-251、:455-465`）。
- **resource_link / embedded resources**：没有专门处理，但不会被丢——`content` 项 schema 是 `items: {}`（`src/tools.ts:460`），原样透传给模型/程序；`isError` 结果只抽取 text（`:253-254`、`:466-469`）。
- **大小/截断**：mcp-client 侧**没有**任何结果大小上限或截断（全文无 maxBytes/truncate 逻辑）；文本投影 = 把 text 块拼起来（`createOutput().render`，`src/tools.ts:466-469`）。大输出会直接进上下文；DSH 是否有更上层的通用截断未在本包内体现。图片受 `dsh-attachment` 的 `imageLimits` 约束（`dsh/node_modules/@deepseek-ai/dsh-attachment/src/index.ts:83、:102`）。

## 6. resources / prompts

- **resources：支持**。连接拿到 `resources` 能力后（`src/connection.ts:510`）注册 provider，`@deepseek-ai/dsh-mcp-resources` 在按 scope 暴露三个模型可用工具：`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`，都带 `server` 参数（`dsh/node_modules/@deepseek-ai/dsh-mcp-resources/src/tools.ts:31-68`）；只在某 scope 有 provider 时才注册，并在系统提示里插入 “## MCP resource servers” 段列出可用 server 名（`src/index.ts:61-74`）。URI 参数来自 server 自己返回的 cursor/uri（`src/index.ts:20-35`）。
- **prompts：不支持**。“MCP prompt templates are unsupported”（`dsh/node_modules/@deepseek-ai/dsh-mcp-client/README.md:12`）；至于 server 的 instructions 会作为 system prompt 文本进入日志（同处）。

## 7. 本机 desktop profile 现在跑着哪些 MCP server

**零个。** 证据：
- `C:\Users\zktt\.dsh\profiles\desktop\cordis.yml:1-4` 是空数组；`cordis.patch.yml` 全篇无 mcp 条目（只有模型、UI、cua、plugin-market 等调整）。
- `C:\Users\zktt\.dsh\profiles\desktop\package.json:11-25` 的 bundles 列表没有 MCP 连接器（无 notion/linear/connector 类）；在 profile `node_modules` 中检索 `mcpManager` 命中 0。
- 进程树核对：DSH Host 主进程 PID 27000（`DeepSeek Harness.exe ... dsh-desktop-host\lib\index.js`）的子进程只有 `dsh-cua-windows.exe --serve`、`dsh-cua-animator.exe`、两个 `dsh-ptc-runtime-node`，**没有任何 stdio MCP server**。机器上能看到 `playwright-pool-mcp`、`ssh-mcp-server` 等 node 进程，但其父进程是 `codex.exe`(PID 22256)/`.claude` 那套，不属于 DSH。

## 8. 结论：自研浏览器 MCP server 能不能自动拿到调用方身份

**不能。** 逐项排除：
- 握手：clientInfo 固定 `dsh-mcp-client`/`0.0.1`，capabilities 为空，无 headers（除静态配置）、无 roots、无 `_meta`（`src/connection.ts:385-388`、`src/transport.ts:42-49`）。
- 调用：`callTool` 只传 `{name, arguments}`，没有任何附加身份字段（`src/tools.ts:236-240`）；2026 代 `_meta` 信封里也只有 client 级信息。
- 进程/环境：env 被清洗掉 `DSH_*` 与凭证，配置的 `env/cwd/args` 是静态字符串（`src/transport.ts:21-23`、`dsh-subprocess/src/index.ts:73-76`）。
- 进程粒度：一个 server 一个进程、Host 全局共享，session/subagent 全部复用（web-app cordis.patch.yml:167-173 + mcp-manager/src/index.ts:483-488）。

### DSH 侧仍然可用的信号（可用于替代 `_agent_id`）
1. **按 server 条目隔离**：每个 `serverName` 都是独立进程/连接，因此可以给不同 agent 角色/团队各配一个条目（不同 serverName、不同 env，如 `BROWSER_POOL_ROLE=lead`、独立 profile 目录、独立 cwd），服务端靠“连的是哪个进程 + 该进程 env”区分。这是唯一能在不改 DSH 的前提下做到“进程级身份”的办法。
2. **配置模板变量**：`env/args/command/url/headers` 支持 `!!js` 与 `${credential:...}` 模板（`src/index.ts:85-86、:121`；`src/templates.ts`、`src/credentials.ts`），可在加载期注入静态标识，但仍是进程级、非调用级。
3. **agent preset 行**：把 `mcp-client` 写进某个 preset 的 `plugins`，可实现“选该 preset 的 agent 才有这套工具”（compositions.md:73）。仍是“每 preset 修订一个实例”，不是每 session/每 subagent。
4. **工具名前缀**：模型看到的是 `mcp__<server>__<tool>`，agent 可以据此自报身份，但那是模型口头声明，服务端不能信任。

⇒ 设计建议：**保留一个可选的显式身份参数**（如 `agent_id`/`lease_id`），或在 server 侧实现“租约（lease）”语义：进程级 env 给出默认身份，工具参数可覆盖/细化。若强行假设能自动识别调用方，多 agent 并发时会把浏览器上下文串台。