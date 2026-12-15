# @playwright/mcp 0.0.78 真实功能面 & 裸 CDP 复刻成本调研

> 只读调研。所有结论均来自本机已安装产物，不依赖外部文档。
> 生成时间：2026-12-15。

## 0. 调研基线

| 项 | 值 |
| --- | --- |
| `@playwright/mcp` | **0.0.78**（`node_modules/@playwright/mcp/package.json`） |
| `playwright-core` / `playwright` | **1.62.0-alpha-1783623505000** |
| MCP 包内容 | 只有 `cli.js`(1.2KB) + `index.js`(747B) + `README.md`(61KB) + `config.d.ts`。**全部实现都在 `playwright-core/lib/coreBundle.js`（3.41MB，esbuild 单文件包）** |
| 入口链 | `cli.js` → `require("playwright-core/lib/coreBundle").tools.decorateMCPCommand` |
| 源码可读性 | 极好。bundle 用 `// packages/<pkg>/src/.../x.ts` 注释保留了原始模块边界，**所有工具实现都能按行号定位** |

### 0.1 源码定位约定

- 下文一切 `coreBundle.js:NNNN` 均指 **物理行号**（`node_modules\playwright-core\lib\coreBundle.js`，共约 90k 行）。
- 注入脚本（跑在页面里的 `injected/src/*.ts`）被打包成 **单个物理行**：`coreBundle.js:19116`（长 1.4MB）。引用这类代码时给出 **字符偏移 char≈NNNN**，可用 `IndexOf` 精确复现：

```text
char 830400  function distillAriaSnapshot      // 蒸馏插件调度
char 835537  var aiPlugins = [...]               // mode:"ai" 的 6 个插件
char 849369  function getAriaRole                 // ARIA role 计算
char 856415  function getElementAccessibleName     // accessible name 计算
char 883915  function toInternalOptions            // mode 语义映射
char 889262  function computeAriaRef               // ref 分配
char 896840  function renderAriaTree               // YAML 渲染器
char 937431  function createRoleEngine             // internal:role 选择器
char 1002573 ._engines.set("aria-ref", ...)        // aria-ref 选择器注册
char 1019282 _createAriaRefEngine() {              // ref→element 解析
```

---

## 1. 工具面总览：78 个 schema，默认只暴露 24 个

### 1.1 暴露规则（关键，容易看漏）

```js
// coreBundle.js:67172  packages/playwright-core/src/tools/backend/tools.ts
function filteredTools(config) {
  return browserTools
    .filter(tool => tool.capability.startsWith("core") || config.capabilities?.includes(tool.capability))
    .filter(tool => !tool.skillOnly)
    .map(tool => ({ ...tool, schema: { ...tool.schema, inputSchema: /* 追加再 omit selector/startSelector/endSelector */ } }));
}
```

推论：

1. **默认集合 = 所有 `capability` 以 `core` 开头的工具**，即 `core` / `core-input` / `core-navigation` / `core-tabs` 四组。
2. `skillOnly: true` 的工具 **在 MCP 模式下永远不暴露**（它们是给 playwright CLI 的 skill 模式用的）。
   这一点与旧版本直觉相反：**`browser_check` / `browser_uncheck` / `browser_reload` / `browser_navigate_forward` / `browser_console_clear` / `browser_network_clear` / `browser_keydown` / `browser_keyup` / `browser_press_sequentially` 在 0.0.78 的 MCP 里都不可用**。
3. 其余能力组（`config`/`network`/`storage`/`pdf`/`testing`/`devtools`/`vision`）需要 `--caps=<name>`。

### 1.2 默认 24 个工具（`capability` 以 core 开头 且非 skillOnly）

参数列：`*` = 必填。

| # | 工具 | 参数（类型 / 是否必填 / 枚举） | 内部语义要点 | 源码 |
| --- | --- | --- | --- | --- |
| 1 | `browser_navigate` | `url` (string, **必填**) | 补 scheme（`localhost*`→`http://`，其余→`https://`）→ origin 白名单校验 → `page.goto(url, {waitUntil:"domcontentloaded", timeout:60000})` → `waitForLoadState("load", 5000)`（失败忽略）；**会先清空本 tab 的 console/request/download 缓冲**；对 `net::ERR_ABORTED` / `Download is starting` 做下载兜底（3s 内等 download 事件）；自动附 snapshot | `coreBundle.js:64008` `:64021` `:65959` |
| 2 | `browser_snapshot` | `target?` (string)、`filename?`、`depth?` (number)、`boxes?` (boolean) | `page.ariaSnapshot({mode:"ai", depth, boxes})`；给 `target` 时只对该 locator 取子树；给 `filename` 则写 `.yml` 文件并只回链接，否则内联为 ```yaml 代码块 | `coreBundle.js:63478` `:64086` `:64833` |
| 3 | `browser_click` | `element?`、`target` (**必填**)、`doubleClick?`、`button?` ∈ `left\|right\|middle`、`modifiers?` ∈ `Alt\|Control\|ControlOrMeta\|Meta\|Shift`[] | `locator.click()/dblclick()`：可见/稳定/可命中/可用 + 滚动入视 + 命中检测 + 5s 超时重试；外层 `waitForCompletion`；自动附 snapshot | `coreBundle.js:63504` `:64125` `:63271` |
| 4 | `browser_hover` | `element?`、`target` **必填** | `locator.hover()`。**不调用** `waitForCompletion`（唯一不等待完成的指针动作），仅附 snapshot | `coreBundle.js:63560` |
| 5 | `browser_drag` | `startElement?`、`startTarget` **必填**、`endElement?`、`endTarget` **必填** | 两个 locator 都做 ref 解析后 `startLocator.dragTo(endLocator)` + `waitForCompletion` | `coreBundle.js:63534` |
| 6 | `browser_select_option` | `element?`、`target` **必填**、`values` (string[], **必填**) | `locator.selectOption(values)` —— **按 value 匹配**，不是 label | `coreBundle.js:63579` |
| 7 | `browser_file_upload` | `paths?` (string[]) | 只在**存在 fileChooser 模态态**时可用；`paths` 省略 = 取消选择；`clearModalState` 后 `setFiles` + `waitForCompletion` | `coreBundle.js:63663` |
| 8 | `browser_drop` | `element?`、`target` **必填**、`paths?`、`data?` (Record<string,string>，MIME→值) | `paths` 与 `data` 至少一个；`locator.drop({files, data})`，模拟"从页面外拖入" | `coreBundle.js:63690` |
| 9 | `browser_take_screenshot` | `element?`、`target?`、`type` ∈ `png\|jpeg`（默认 png）、`filename?`、`fullPage?`、`scale` ∈ `css\|device`（默认 css） | jpeg 固定 `quality:90`；写文件；**只有未指定 `filename` 时**才额外把图片塞进 content（`registerImageResult`）；`fullPage` 与 element 互斥 | `coreBundle.js:64488` |
| 10 | `browser_close` | 无 | 返回 `No open tabs...`，并置 `isClose`（会话结束，服务端据此关闭 backend） | `coreBundle.js:65006` `:64702` |
| 11 | `browser_resize` | `width` (**必填**, number)、`height` (**必填**) | `page.setViewportSize()` | `coreBundle.js:65022` |
| 12 | `browser_console_messages` | `level` ∈ `error\|warning\|info\|debug`（默认 info）、`all?`（默认 false = since-navigation）、`filename?` | 头部统计 `Total messages: N (Errors: E, Warnings: W)`；逐条 `[TYPE] text @ url:lineNumber`；**level 是"阈值包含"语义**（`error` 只给 error；默认 `info` 给 error+warning+info） | `coreBundle.js:65079` `:63760` `:64055` |
| 13 | `browser_evaluate` | `element?`、`target?`、`function` (**必填**)、`filename?` | 在页面（或该元素）上下文 `eval("("+expr+")")`，是函数则以元素/page 调用；结果 `JSON.stringify(...,2)` 回传；内层包 `waitForCompletion` | `coreBundle.js:65436` |
| 14 | `browser_find` | `text?` 或 `regex?`（二选一） | **对全页再取一次 `ariaSnapshot({mode:"ai"})`**，按行做大小写不敏感子串匹配（regex 支持 `/x/i` 字面量），输出命中行 ±3 行上下文 + 祖先路径拼接的片段，`----` 分隔。**副作用：会重置注入脚本里的 ref 解析表**（见 2.4） | `coreBundle.js:65523` `:65558` |
| 15 | `browser_fill_form` | `fields[]` (**必填**)：`{name, type ∈ textbox\|checkbox\|radio\|combobox\|slider, value, target, element?}` | 逐字段：`textbox\|slider`→`fill`；`checkbox\|radio`→`setChecked(value==="true")`；`combobox`→`selectOption({label:value})`（**按 label**，与 select_option 不同）；**不附 snapshot** | `coreBundle.js:65620` |
| 16 | `browser_network_requests` | `static?`（默认 false）、`filter?`（regex 字符串）、`filename?` | 输出 `N. [METHOD] url => [status] statusText`；默认隐藏"成功的非 xhr/fetch 静态资源"并追加 `Note: X static requests not shown` | `coreBundle.js:66170` `:66043` |
| 17 | `browser_network_request` | `index` (**必填**, int ≥1)、`part?` ∈ `request-headers\|request-body\|response-headers\|response-body`、`filename?` | 按 1-based 索引取内部请求数组；无 `part` 输出 `#N [METHOD] url` + General（status/duration/type/mimeType）+ 请求/响应头 + body 提示 | `coreBundle.js:66210` `:66052` |
| 18 | `browser_press_key` | `key` (**必填**) | `page.keyboard.press(key)`；**仅当 key==="Enter"** 才附 snapshot 并 `waitForCompletion` | `coreBundle.js:65667` |
| 19 | `browser_type` | `element?`、`target` **必填**、`text` (**必填**)、`submit?`、`slowly?` | `slowly` → `pressSequentially`；否则 `fill`。`submit` → 再 `press("Enter")`。**只有 submit/slowly 才走 `waitForCompletion`** | `coreBundle.js:65722` |
| 20 | `browser_wait_for` | `time?`、`text?`、`textGone?` | 三者至少一个；`time` 上限 30s（先 `setTimeout`，再继续等待）；`textGone`→`getByText(x).first().waitFor({state:"hidden"})`；`text`→`state:"visible"`；最后附 snapshot | `coreBundle.js:66938` |
| 21 | `browser_tabs` | `action` ∈ `list\|new\|close\|select`（**必填**）、`index?`、`url?` | `list`→仅 `ensureTab()`；`new`→`context.newPage()`（带 `url` 则导航并附 snapshot）；`close`→省略 index 关当前 tab；`select`→`index` 必填 + `bringToFront()`；**四种动作最后都统一输出 tabs 列表 markdown**（`0: (current) [title](url)`），不附页面 snapshot | `coreBundle.js:66559` `:64542` |
| 22 | `browser_run_code_unsafe` | `code?`、`filename?` | 在 node `vm` 里执行 `async (page) => {...}`，等于在服务端执行任意代码（RCE 等价） | `coreBundle.js:66451` |
| 23 | `browser_navigate_back` | 无 | `page.goBack({waitUntil:"commit"})` + snapshot | `coreBundle.js:65977` |
| 24 | `browser_handle_dialog` | `accept` (**必填**, boolean)、`promptText?` | **只在存在 dialog 模态态时可用**；`accept(promptText)` / `dismiss()`；`clearModalState` + `waitForCompletion` | `coreBundle.js:63429` |

### 1.3 非默认工具（需 `--caps=<group>`）

| group | 工具 | 备注 |
| --- | --- | --- |
| `config` (1) | `browser_get_config` | 直接 dump 合并后的 config JSON |
| `network` (4) | `browser_route`{pattern,status?,body?,contentType?,headers?,removeHeaders?}、`browser_route_list`、`browser_unroute`{pattern?}、`browser_network_state_set`{state:online\|offline} | route 走 `page.route` + `fulfill`/`continue({headers})`，纯 mock 语义，无 passthrough 延迟/中止选项 |
| `storage` (17) | `cookie_list/get/set/delete/clear`、`storage_state`{filename?}、`set_storage_state`{filename}、`localstorage_*`×5、`sessionstorage_*`×5 | 都是 CDP 能直接等价的能力 |
| `pdf` (1) | `browser_pdf_save` | `page.pdf()` |
| `testing` (5) | `browser_generate_locator`{target}、`browser_verify_element_visible`、`browser_verify_text_visible`、`browser_verify_list_visible`、`browser_verify_value` | 依赖 Playwright 的 locator 生成器与 `expect` 语义 |
| `devtools` (11) | `browser_resume`、`browser_highlight`、`browser_hide_highlight`、`browser_annotate`、`browser_start_tracing`、`browser_stop_tracing`、`browser_start_video`、`browser_stop_video`、`browser_video_chapter`、`browser_video_show_actions`、`browser_video_hide_actions` | trace / screencast / debugger pause，全是 Playwright 私有实现 |
| `vision` (6) | `browser_mouse_move_xy`、`browser_mouse_down`、`browser_mouse_up`、`browser_mouse_wheel`、`browser_mouse_click_xy`、`browser_mouse_drag_xy` | 纯坐标 `page.mouse.*`，最容易复刻的一组 |

### 1.4 `skillOnly` 工具（MCP 模式下**不存在**）

`browser_check`、`browser_uncheck`、`browser_console_clear`、`browser_network_clear`、`browser_navigate_forward`、`browser_reload`、`browser_press_sequentially`、`browser_keydown`、`browser_keyup`。

> 因此"清空控制台/网络缓冲"在 0.0.78 的 MCP 里**没有对应工具**——只能靠导航/刷新（隐式清空）或新建页面。

---

## 2. 关键内部语义（决定复刻难度的部分）

### 2.1 一次 tool call 的完整管线

```text
JSON-RPC tool call
  └─ BrowserBackend.callTool(name, args)                       coreBundle.js:64930
       ├─ 找 tool → zod 校验 args（失败即 isError，不进 handle）
       ├─ new Response(context, name, parsedArgs, {raw, json})
       ├─ tool.handle(context|tab, params, response, signal)
       │    defineTool: 直接调；defineTabTool: 先 ensureTab()，再做模态态门控  :63401
       │    模态态门控：工具声明 clearsModalState 时必须存在该模态，否则报错；
       │                未声明的工具在存在模态态时直接报错 → 强制先处理 dialog/fileChooser
       ├─ drainPendingUnhandledRejections() → 追加为 Error 段
       └─ response.serialize()  →  MCP content[]
```

`### ` 段顺序固定（`Response._build`，`coreBundle.js:64810`）：

```text
### Error
### Result
### Ran Playwright code        // config.codegen !== "none" 时
### Open tabs                 // 仅当 tab 数 != 1
### Page                      // - Page URL / Page Title / HTTP status / Console: N errors
### Modal state               // - [dialog ...]: can be handled by browser_handle_dialog
### Snapshot                  // ```yaml ... ``` 或 - [Snapshot](page-xxx.yml)
### Events                    // - New console entries: console-xxx.log#L1-L2 / Downloading file ...
```

### 2.2 快照：`_snapshotForAI` 的现代等价物

0.0.78 里已经没有 `_snapshotForAI` 这个名字，等价物是 **Playwright 1.62 的 `page.ariaSnapshot({ mode: "ai" })`**（`coreBundle.js:61275` → 帧级 `ariaSnapshotForFrame` `:21289` → 注入脚本 `ariaSnapshotWithRefs` char≈1005077）。

`mode` 到内部选项的映射（char 883915）：

```js
if (options.mode === "ai") return {
  visibility: "ariaOrVisible",   // aria 可见 或 实际有可见 box
  refs: "interactable",          // 只有「有可见 box 且 receivesPointerEvents」的节点才分配 ref
  refPrefix: options.refPrefix,  // iframe 内为 "f" + frameSeq
  includeGenericRole: true,      // generic role 也保留
  renderActive: true,            // 渲染 [active]
  renderCursorPointer: true,     // 渲染 [cursor=pointer]
  renderBoxes: options.boxes,    // 渲染 [box=x,y,w,h]
};
// autoexpect / codegen / 默认：visibility:"aria", refs:"none"
```

帧级重试：`retryWithProgressAndTimeouts([1000,2000,4000,8000])`（`:21290`）——快照本身就在等 DOM 稳定。

**iframe 递归**：先渲染主帧，再把每个带 ref 的 `iframe` 行变成 `- iframe [ref=f3e12]:`，子帧快照整体缩进 2 空格追加（`:21312-21337`）；子帧 selector 是 `aria-ref=f3e12 >> internal:control=enter-frame >> body`。

### 2.3 快照输出格式：可以从源码 100% 还原

渲染器是 `renderAriaTree`（char 896840）。生成规则：

1. 每个节点一行：`<2×depth 空格>- <key>`，`key = createKey(node)`。
2. `createKey` 拼接顺序（固定）：

```text
role
  + (name 非空 且 name.length <= 900 ? " " + JSON.stringify(name) : "")
  + [checked=mixed] | [checked]
  + [disabled]
  + [expanded]
  + [active]
  + [invalid=grammar|spelling] | [invalid]
  + [level=N]
  + [pressed=mixed] | [pressed]
  + [selected]
  + [ref=eN]            // 只有分到 ref 的节点
  + [cursor=pointer]    // 仅当该节点有 ref 且 cursor:pointer，且 renderCursorPointer
  + [box=x,y,w,h]       // 仅当 boxes:true，取 getBoundingClientRect 并四舍五入
```

3. 行尾/子节点：

```text
无子节点且无 props            →  - role "name" [ref=e1]
唯一子节点是纯文本且无 props   →  - role "name" [ref=e1]: 文本内容
否则                          →  - role "name" [ref=e1]:
                                  ├─ 先输出 props：  - /url: "/more"   - /placeholder: "Search"
                                  └─ 再输出 children：文本 → - text: 内容；元素 → 递归
```

4. `depth`：`depth > publicOptions.depth` 的节点直接丢弃；正好在 `depth` 层的节点不再展开 children（**depth=0 是第一层**）。
5. YAML 转义（`packages/isomorphic/yaml.ts`，`coreBundle.js:242081`）：
   - **key**：需要引号时用单引号，内部单引号写成两个；
   - **value**：需要引号时用双引号 + JSON 风格转义（反斜杠、双引号、\b \f \n \r \t 及 \xNN）；
   - 需要引号的判定：空串 / 首尾空白 / 控制字符 / 以 `-` 开头 / 含 `: ` / 含 ` #` / 含换行 / 以 `&*],?!>|@"#%` 开头 / 含 `{}` 或反引号 / 以 `[` 开头 / 是纯数字或 `y n yes no true false on off null`（大小写不敏感）。
6. `mode:"ai"` 的 **蒸馏插件**（char 835537，按序执行，可 remove/unwrap）：

| 插件 | 作用 |
| --- | --- |
| `mergeStringChildren` | 合并相邻文本子节点并归一化空白；若唯一子节点等于自身 name 则清空 |
| `removeNamelessImages` | 删除无 name 无子节点的 `img` |
| `removeRedundantNames` | **名字来自内容的节点**：若其贡献文本的子节点都已出现，则清空该节点 name（避免重复） |
| `inlineTextIntoGeneric` | 把 generic > generic > text 压平成 generic > text |
| `removeNameRepeatingChild` | 删除"文本与父节点 name 相同"的 generic 子节点 |
| `unwrapSingleChildGenerics` | 无 name、单子节点且该子节点有 ref 的 generic 被解包 |

7. 输入框特例：`input`/`textarea`（非 checkbox/radio/file）把自己的 `value` 作为**唯一子节点**塞进去（char≈889900 `toAriaNode`）；`link` 加 `url` prop（data: URL 会截断）；`textbox` 的 placeholder 若不是 name 则加 `placeholder` prop。

真实样例（按上述规则推导）：

```yaml
- generic [ref=e1]:
  - banner:
    - link "Playwright" [ref=e2]:
      - /url: /
  - heading "Example Domain" [level=1] [ref=e3]
  - textbox "Search" [ref=e4]: hello
  - generic [ref=e5]:
    - text: some text
    - button "Go" [ref=e6] [cursor=pointer]
  - iframe [ref=f1e7]:
    - generic [ref=f1e1]:
      - text: inside frame
```

### 2.4 ref 的生成、解析与生命周期（**最容易低估的一块**）

#### 生成

```js
// char 889262  computeAriaRef()
if (options.refs === "none") return;
if (options.refs === "interactable" && (!ariaNode.box.visible || !ariaNode.receivesPointerEvents)) return;
const element = ariaNodeElement(ariaNode);
let ariaRef = element._ariaRef;
if (!ariaRef || ariaRef.role !== ariaNode.role || ariaRef.name !== ariaNode.name) {
  ariaRef = { role, name, ref: (options.refPrefix ?? "") + "e" + ++lastRef };
  element._ariaRef = ariaRef;   // 缓存在 DOM 元素的 expando 上
}
ariaNode.ref = ariaRef.ref;
```

- 编号 = `(iframe ? "f<frameSeq>" : "") + "e" + (++lastRef)`；`lastRef` 是**注入脚本模块级全局**，因此**每个 frame、每个 document 都从 e1 重新开始**。
- 只有"可见 + 能接收指针事件"的节点才有 ref —— **ref 集合 ≈ 可交互元素集合**，纯文本/布局容器一般没有 ref。
- `element._ariaRef` 缓存带来：**同一元素 role+name 不变 → 连续多次快照 ref 号保持不变**（这是它看起来"稳定"的原因）；role 或 accessible name 变了 → 换新号。

#### 解析

`aria-ref` 是一个**自定义 locator 引擎**（char 1002573 注册，char 1019282 实现）：

```js
_createAriaRefEngine() {
  const queryAll = (root, selector) => {
    const result = this._lastAriaSnapshotForQuery?.info?.get(selector);   // 纯内存 Map
    return result && result.element.isConnected ? [result.element] : [];
  };
  return { queryAll };
}
```

即：**ref 不是能查询的 DOM 属性，而是"最近一次在该 frame 生成的 aria snapshot"里的一张表**。MCP 侧调用链（`coreBundle.js:64133`）：

```js
if (!/^(f\d+)?e\d+$/.test(target)) { /* 当作 selector / js locator 处理 */ }
else {
  let locator = page.locator(`aria-ref=${target}`);
  if (param.element) locator = locator.describe(param.element);
  const resolved = await locator.normalize();   // 用于 codegen：page.getByRole(...)
  // 失败则 throw: Ref <x> not found in the current page snapshot. Try capturing new snapshot.
}
```

#### 失效条件

| # | 触发 | 结果 |
| --- | --- | --- |
| 1 | 元素被移除 / 重新渲染（`isConnected === false`） | 解析为空 → `Ref e12 not found ... Try capturing new snapshot.` |
| 2 | **导航 / 刷新 / 新 document** | 注入脚本重建：`lastRef` 归零 + ref 表清空。**老 ref 号在新页面里可能指向完全不同的元素**（只要有人先取过一次新快照） |
| 3 | **对子树取快照**（`browser_snapshot{target}`） | `_lastAriaSnapshotForQuery` 被**子树**覆盖 → 子树外的 ref 全部失效（最隐蔽的坑） |
| 4 | `browser_find` | 内部对**全页**取 ariaSnapshot → 重建整表（同元素同 role/name 号不变） |
| 5 | 元素 role / accessible name 变化 | 该元素换新号，旧号悬空 |
| 6 | iframe 被移除 / 换 frame | `aria-ref=f3e12` 找不到 frame → `Invalid frame in aria-ref selector` |
| 7 | 相反：**取快照本身不会让 ref 失效** | 普通操作后自动附带的快照会重建映射，同元素同 role/name 仍拿到同一个号 |

> 正确语义是 **"最近一次快照的句柄表 + 元素连通性校验"**，而不是"永久元素 id"。

### 2.5 自动等待与可操作性

两层机制叠加：

**(a) Playwright locator 的可操作性 + 重试**（每个动作内部，`coreBundle.js:19607`，`performActionPreChecks` 在 `:19437`）：

```text
wait for → attached → visible → stable(连续 2 帧 RAF 位置不变) → receives pointer events
         → enabled → editable(仅输入类)
scrollIntoViewIfNeeded
expectHitTarget：逐层 frame 用 elementFromPoint 校验命中（:19973）
超时 = config.timeouts.action（默认 5000ms）
```

**(b) MCP 层的 `waitForCompletion`**（`coreBundle.js:63271`，几乎每个 input 动作都包一层）：

```js
async function waitForCompletion(tab, callback) {
  const requests = [];  tab.page.on("request", r => requests.push(r));
  try { await callback(); await tab.waitForTimeout(500); }   // 固定 500ms 静置
  finally { off(); }
  if (requests.some(r => r.isNavigationRequest()))
    return await mainFrame().waitForLoadState("load", {timeout:10000}).catch(()=>{});
  // 否则：document/stylesheet/script/xhr/fetch 等 response.finished()，其它等 response()
  await Promise.race([Promise.all(promises), sleep(5000)]);
  if (requests.length) await tab.waitForTimeout(500);        // 又一个 500ms
}
```

`tab.waitForTimeout` 在**存在 dialog 模态态时退化为纯 setTimeout**（`:64157`，因为 JS 被阻塞，`page.evaluate` 会挂）。

### 2.6 网络与控制台缓冲区如何维护

| 缓冲 | 维护者 | 位置 | 清空时机 |
| --- | --- | --- | --- |
| 请求列表 `_requests` | MCP `Tab`：`page.on("request"→push)`、`on("response"/"requestfailed")` 只更新日志与主文档状态 | `coreBundle.js:63944` | **导航/刷新时** `_clearCollectedArtifacts()`（`:63932`）；页面 close；`browser_network_clear`（skillOnly，MCP 不可用） |
| 控制台 | **Playwright 服务端新 API** `page.consoleMessages({filter:"since-navigation"\|"all"})` / `page.pageErrors()`，MCP 不自己存 | `:53154`（服务端）、MCP 调用 `:64055` | 由 Playwright 按"自上次导航以来"过滤；`browser_console_clear` 是 skillOnly |
| 控制台日志文件 `_consoleLog` | `LogFile` 写 `console-<ts>.log`，用于在响应里给出 `- New console entries: console-x.log#L1-L2` | `:63339` `:64098` | 每次导航重建（`_resetLogs`） |
| `_recentEventEntries`（download 等） | MCP | `:63971` | **每次自动附带的快照消费后清空**（`:64100`） |
| 下载 | `page.on("download")` → `download.saveAs(outputDir/download-*.bin)` | `:63919` | 页面导航/关闭 |

索引语义：`browser_network_request{index}` 用的是**原始数组下标 + 1**，而 `browser_network_requests` 默认会**隐藏**部分静态资源后再编号；两者都用同一个 `i+1`（跳过的项留下编号空洞），因此编号仍能对得上。

### 2.7 模态态：dialog / fileChooser

- `page.on("dialog")` **注册了监听器**（Playwright 只有在无监听器时才自动 dismiss）→ **任何 alert/confirm/prompt 都会挂住页面**，并登记为 modalState（`:63911`）。
- `page.on("filechooser")` 同理登记为 modalState（`:63844`）。
- `defineTabTool` 包装器（`:63401`）实现门控：
  - 存在模态态时，未声明 `clearsModalState` 的工具 → 直接报 `Tool "X" does not handle the modal state.`；
  - 声明了 `clearsModalState` 但该模态不存在 → 报 `can only be used when there is related modal state present.`
- 因此 `browser_handle_dialog` 与 `browser_file_upload` 是**不可省略的两个工具**，否则一旦出现 alert/文件选择器，整个会话卡死。
- 抓取快照时若出现模态态，`_raceAgainstModalStates` 会放弃页面快照，返回 `ariaSnapshot: ""` + `### Modal state` 段（`:64089`）。

### 2.8 tabs / 下载 / 崩溃

- 每个 page 对应一个 `Tab` 对象（页面级 console/request/download 缓冲、`actionTimeoutOptions`）。
- `ensureTab()`：无当前 tab 就新建；**当前 tab 崩溃则关掉重建并从 about:blank 开始**，同时往 console 写一条 `Page crashed and was reset to about:blank.`（`:64293`）。
- `select` 用 `bringToFront()`；headless 下等价于切换"当前 tab"指针。
- 响应里 `### Open tabs` 段只在 **tab 数 != 1** 时出现；`### Page` 段始终出现（含 URL/Title/HTTP 状态/console 计数）。

---

## 3. 复刻成本分级

### 3.1 分级标准

| 级别 | 判据 | 预期代码量（裸 CDP / WebSocket） |
| --- | --- | --- |
| **A** | 一次或两次 CDP 方法调用即可，加上少量参数适配；行为差异对上层几乎不可感知 | < 100 行 |
| **B** | 需要"认真实现"：可操作性检查、自动等待/重试、ref 解析、下载/上传/弹窗、缓冲与过滤 | 150 ~ 600 行，且每项都要写测试 |
| **C** | 需要 Playwright 私有能力或高精度算法（ARIA snapshot 语义、ref 表、trace/视频、跨浏览器） | 1000+ 行，且难以做到行为等价 |

### 3.2 逐工具分级

| 工具 | 级别 | 理由（源码依据） |
| --- | --- | --- |
| `browser_navigate` | **B** | `Page.navigate` 本身是 A；但还要：scheme 补全、origin 白名单、`domcontentloaded` + `load` 两段等待、**下载兜底**（`ERR_ABORTED`/`Download is starting` 时等 download 事件，`:64024`）、导航后清空三类缓冲（`:64023`） |
| `browser_navigate_back` | A | `Page.getNavigationHistory` + `navigateToHistoryEntry`，`waitUntil:"commit"` |
| `browser_reload` / `navigate_forward` | A | 同上（且默认 MCP 不暴露） |
| **`browser_snapshot`** | **C** | 见 3.3。ARIA role/name 计算 + AI 蒸馏 + YAML 渲染 + ref 分配 + iframe 递归，任意一环偏差都会让 ref 语义漂移 |
| **`browser_find`** | **C** | 它**复用整份 ariaSnapshot 文本**再做行级切片（`:65558`）；没有 C 就没有它 |
| `browser_click` | **B** | 动作派发本身 A；但必须实现 visible/stable/receives-events/enabled + 滚动 + 逐层 frame 命中检测 + 超时重试（`:19437`、`:19973`），且 ref 解析依赖 C。若不追求"和 Playwright 一样稳"，可退化到 A-（`Input.dispatchMouseEvent` + 自己算坐标）但会大量误点击 |
| `browser_hover` / `browser_drag` | B | 同 click（drag 还要 `Input.dispatchDragEvent` 或 mouse 序列） |
| `browser_select_option` | B | `DOM.setFileInputFiles` 式的原生 select 只能靠 `Runtime.callFunctionOn` 设值 + 手动派发 `input/change`；且 Playwright 的 `selectOption` 有 strict/label/value 三套匹配 |
| `browser_type` | B | `fill` = 聚焦 + 原生 setter + `input` 事件（还要处理 contenteditable/受控组件）；`pressSequentially` 要逐字符 `Input.insertText`/`dispatchKeyEvent`；`submit` 还要 Enter + 等待 |
| `browser_fill_form` | B | 上述三种语义的组合 + 逐字段顺序执行 |
| `browser_press_key` | **A** | `Input.dispatchKeyEvent`，但需要一份 key 名 → (code, keyCode, text) 映射表（Playwright 有一整套，见 `keyboardLayout`），实际约 100~200 行 |
| `browser_wait_for` | **B** | `time` 是 A；`text`/`textGone` 依赖 `getByText()` 语义（可见文本匹配 + 归一化空白 + 只取第一个），需要自己实现文本节点聚合 |
| `browser_handle_dialog` | **B** | `Page.javascriptDialogOpening` + `Page.handleJavaScriptDialog` 是 A；难的是**模态门控一致性**（阻塞其它工具、`waitForTimeout` 退化、快照返回空） |
| `browser_file_upload` | **B** | `Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles`；还要复刻"先有模态态才能调用"的状态机 |
| `browser_drop` | **B-** | CDP 无原生"外部拖入文件"；需要 `Input.dispatchDragEvent` + `DOM.setFileInputFiles` 组合或 `DataTransfer` 注入，且 `data` 的 MIME map 语义要自己拼 |
| `browser_take_screenshot` | **B** | `Page.captureScreenshot` 是 A；但 `scale:device/css`、element clip（要自己算绝对坐标 + 滚动）、`fullPage`（`Page.getLayoutMetrics` + 视口外合成）都要处理 |
| `browser_console_messages` | **B** | 需自建 `Runtime.consoleAPICalled`/`exceptionThrown` 缓冲 + `since-navigation` 过滤 + 四级阈值聚合 + 与 pageerror 合并 |
| `browser_network_requests` / `browser_network_request` | **B** | `Network.enable` 事件归档 + 静态资源判定（`resourceType` 非 xhr/fetch 且 status<400）+ body 读取 `Network.getResponseBody`（跨进程/已被驱逐时要 `enable` 的 `maxTotalBufferSize`） |
| `browser_tabs` | **B**（`list`/`select`/`close` 单独看是 A） | 每个 tab 独立的缓冲与时序；`select` 的 `bringToFront`；崩溃自愈（`:64293`） |
| `browser_evaluate` | **A** | `Runtime.evaluate({awaitPromise:true, returnByValue:false})` + 自定义序列化；element 版本依赖 ref（→B） |
| `browser_resize` | **A** | `Emulation.setDeviceMetricsOverride` |
| `browser_close` | **A** | `Target.closeTarget` / 断开连接 |
| `browser_get_config` | **A** | 无浏览器交互 |
| `browser_run_code_unsafe` | **C** | 它的输入是 *Playwright API 代码*；没有 Playwright 就没有这个工具的语义 |
| `browser_cookie_*` / `localstorage_*` / `sessionstorage_*` / `storage_state` | **A** | `Network.getAllCookies/setCookie/deleteCookies`、`Storage.getDOMStorageItems`、`Runtime.evaluate` |
| `browser_network_state_set` | **A** | `Network.emulateNetworkConditions{offline:true}` |
| `browser_pdf_save` | **A** | `Page.printToPDF` |
| `browser_route` / `route_list` / `unroute` | **B** | `Fetch.enable` + `requestPaused` + `Fetch.fulfillRequest`/`continueRequest`，要维护 pattern 匹配与去重顺序 |
| `browser_mouse_*`（vision） | **A** | 纯 `Input.dispatchMouseEvent` |
| `browser_generate_locator` / `browser_verify_*` | **C** | locator 生成器 + `expect` 语义是 Playwright 私有资产 |
| `browser_start/stop_tracing`、`video_*`、`highlight`/`hide_highlight`/`annotate`/`resume` | **C** | trace 格式、`page.screencast.start`、注入式高亮/批注、debugger pause 均为 Playwright 私有实现 |
| 跨浏览器（Firefox/WebKit） | **C** | 二者不走 CDP（Firefox 是 Juggler，WebKit 是自有协议）；"裸 CDP"方案天然只能覆盖 Chromium |

### 3.3 为什么 snapshot 是 C（最关键的判断依据）

`browser_snapshot` 的输出不是"把 DOM 转成树"，而是 5 层算法叠加：

| 层 | 内容 | 源码 | 复刻难度 |
| --- | --- | --- | --- |
| 1 | DOM → 语义节点：`getAriaRole`（含 `role` 属性、隐式 role 表、disabled/checked/expanded/level/pressed/selected 的属性继承规则） | char 849369 | 高。等价于重写 `aria-query` + HTML-AAM 隐式映射表 |
| 2 | accessible name：`aria-labelledby` → `aria-label` → 原生 label → 内容 → `title`，还包括 name-from-content 的**元素来源集合**（`nameSourceElements`，供蒸馏用） | char 856415 | 很高。name 计算还要配合 `internal:role` 引擎做 `byRole` 等价匹配 |
| 3 | 可见性 = `ariaOrVisible`（aria 隐藏 或 无可见 box 才丢），`interactable` 判定 = `box.visible && receivesPointerEvents`（要算 CSS `pointer-events` 继承、遮挡） | char 883915 / 889262 | 高 |
| 4 | **AI 蒸馏** 6 个插件（合并文本、去冗余 name、压平 generic、解包单子节点…） | char 835537 | 高。任何一条规则不同，输出就不再逐字对齐 |
| 5 | YAML 渲染 + 转义 + iframe 递归 + ref 分配 | char 896840 / 242081 / :21289 | 中高（规则明确但琐碎） |

**为什么"差不多"不够**：ref 是 LLM 的唯一寻址手段。fmt 差一个 `[cursor=pointer]`、蒸馏少合并一层 generic，都会导致：① 同一元素在两次快照里拿号不一致；② 模型引用到错误节点；③ 与 Playwright 的行为无法逐字对比测试。

### 3.4 工程量估算（如果坚持只做 Chromium + 裸 CDP）

| 模块 | 估时 | 说明 |
| --- | --- | --- |
| CDP 连接 / session / target 管理 | 3~5 人日 | WebSocket 多路复用、`Target.attachToTarget` + sessionId 路由、事件分发 |
| ARIA snapshot（C） | **15~30 人日** | role 表 + name 算法 + 蒸馏 + 渲染 + iframe；这还是"够用"而非"逐字对齐" |
| ref 表 + aria-ref 解析 | 3~5 人日 | 与 snapshot 强耦合 |
| 可操作性/自动等待/命中检测 | 8~15 人日 | stable 判定、hit target、frame 递归、超时重试 |
| 输入类动作（click/type/select/fill/keyboard） | 8~12 人日 | 含受控组件、contenteditable、IME |
| 缓冲（console/network）+ 模态态 + 下载/上传 | 6~10 人日 | 事件归档、`since-navigation` 过滤、上传/弹窗状态机 |
| 截图 / PDF / cookie / storage / route / tabs | 6~10 人日 | 多数是 A，但每个都要打磨边界 |
| 合计 | **≈ 50~90 人日** | 不含 Firefox/WebKit、不含 trace/video |

**结论**：A 类（大约 30 个工具）可以在 1~2 周内铺完；B 类（约 10 个动作工具）是真正的分水岭，2~4 周；C 类里 `browser_snapshot` 一个就值回全部成本 —— **要想在"snapshot 格式 + ref 语义"上与官方对齐，实际上没有比继续用 Playwright 更便宜的路**。

---

## 4. 若只保留 12 个左右工具：保留与合并建议

前提：默认 24 个里，**真正高频的只有 8 个**（navigate/snapshot/click/type/tabs/screenshot/wait_for/handle_dialog），其余 16 个里有一半是"低频但不可缺"（file_upload、drag、evaluate、console、network），另一半是"可以由别的工具表达"（fill_form、select_option、find、drop、resize、press_key、network_request、run_code_unsafe）。

### 4.1 建议的 12 个工具面

| # | 建议工具 | 合并/替代 | 说明 |
| --- | --- | --- | --- |
| 1 | `browser_navigate` | `navigate` + `navigate_back` + `reload`(+`forward`) | 参数 `action: goto\|back\|forward\|reload` + `url?`；导航是最该合并的一组 |
| 2 | `browser_snapshot` | `snapshot` + **`find`** | 加 `query?`（text 或 /regex/）→ 命中时只回片段 + 祖先路径。两者本来就用同一个 ariaSnapshot，合并零成本（`coreBundle.js:65558` 与 `:64090` 同源） |
| 3 | `browser_click` | `click` + `hover` + `dblclick` + `check`/`uncheck` | 参数 `action: click\|hover\|dblclick` + `button`/`modifiers`/`clickCount`；hover 是 click 的零距离退化，合并风险极低 |
| 4 | `browser_fill` | `fill_form` + `type` + `select_option` + `check`/`uncheck` | **统一成 `fields[]`**（`fill_form` 已支持 textbox/checkbox/radio/combobox/slider 五种语义，`coreBundle.js:65620`），单字段数组即等价 `type`/`select_option`。这是 24→12 最大的一刀，且语义不丢 |
| 5 | `browser_keyboard` | `press_key`(+`keydown`/`keyup`/`press_sequentially`) | 参数 `action: press\|down\|up\|type` + `key?`/`text?`；键盘事件无法用 `fields[]` 表达，必须独立 |
| 6 | `browser_drag` | `drag` + `drop` | 都是"两点/两目标"语义；`drop` 只是把起点换成"页面外"，加 `paths?`/`data?` 即可 |
| 7 | `browser_screenshot` | `take_screenshot`（+`resize` 的 viewport 参数） | 截图返回 image，与 snapshot 的 yaml 不可合并；`resize` 极少用，可并入 `width`/`height` 可选参数 |
| 8 | `browser_wait_for` | `wait_for` | 不可合并：它是唯一"显式等待"原语，模型自愈能力全靠它 |
| 9 | `browser_tabs` | `tabs` + `close` | 注意 `browser_close` **不是"关 tab"**：它只置 `isClose` 让服务端关闭整个会话/浏览器（`coreBundle.js:65006`、`:64702`）。可表达成 `tabs{action:"close", index:"*"}` 或独立的"断开"语义 |
| 10 | `browser_modal` | `handle_dialog` + `file_upload` | 两者都是"消费一个模态态"，且门控逻辑完全一致（`defineTabTool` 的 `clearsModalState`，`:63401`）；合并后 `action: accept\|dismiss\|upload`。**这两个不能删**，否则 alert/文件选择器会锁死会话 |
| 11 | `browser_observe` | `console_messages` + `network_requests` + `network_request` | 参数 `kind: console\|network` + `level?`/`all?`/`static?`/`filter?`/`index?`。三者都是"只读的旁路视图"，合并后模型只需记住一个名字 |
| 12 | `browser_evaluate` | `evaluate`(+`run_code_unsafe` 被彻底去掉) | 逃跑通道；`run_code_unsafe` 是 RCE 等价，不应出现在默认面里 |

### 4.2 为什么这样切的理由

1. **按"语义动作"而不是"API 调用"切**。官方 24 个里有 6 个是同一个动作的变体（hover/click/dblclick、check/uncheck、type/fill_form/select_option），它们的参数 90% 重合，对 LLM 只是选择负担。
2. **保留全部"不可合并原语"**：导航、快照、指针、键盘、等待、模态、观察、求值 —— 少了任何一个，某类问题就只能靠 `evaluate` 硬解。
3. **把 `find` 并进 `snapshot`** 是最高性价比的一刀：`find` 的实现就是"取全页 ariaSnapshot + 行切片"，合并后省一个工具名额却不增加实现成本，还能让模型默认先 `query` 再取全量。
4. **删掉 `run_code_unsafe`**：默认面里保留一个 RCE 等价工具，收益（少数复杂场景）远小于风险；等价能力由 `evaluate` 覆盖。
5. **`browser_modal` 必须留**：从 `defineTabTool` 的门控可以看出，官方自己就是靠"必须有工具能清模态"来保证不死锁。

### 4.3 如果目标是"和官方 snapshot 逐字对齐"

那就不要试图用裸 CDP 复刻第 2 层（C 类）。可行路线是：

```text
保留 playwright-core 作为引擎（哪怕只用来算 snapshot + 执行动作）
  → 自己只重写「MCP 层」：24→12 的工具面、响应装配（### 段）、缓冲与门控
  → 代价约 5~8 人日，且 snapshot/ref 与官方 100% 一致
```

反之，若必须"零 Playwright 依赖"，则要做好 **snapshot 输出与官方不同构** 的准备，并把 ref 语义改成自己定义（例如稳定的 `data-mcp-ref` 属性 + MutationObserver 失效），此时 A 类工具仍需 1~2 周、B 类 3~4 周，C 类功能（trace/video/verify/跨浏览器）直接放弃。

---

## 附录 A：关键源码索引

| 主题 | 位置 |
| --- | --- |
| 工具清单与过滤 | `coreBundle.js:67172`（`filteredTools`）、`:67213`（`browserTools` 汇总） |
| 工具定义 DSL / 模态门控 | `:63398`（`defineTool`）、`:63401`（`defineTabTool`） |
| 工具分发与错误包装 | `:64930`（`BrowserBackend.callTool`） |
| Response 装配 | `:64711`（`setIncludeSnapshot`）、`:64721`（`serialize`）、`:64810`（`_build`） |
| Tab（缓冲/模态/ref 解析） | `:63821`、`:63944`、`:64086`、`:64133` |
| 自动等待 | `:63271`（`waitForCompletion`） |
| 快照入口 | `:61275`（`Page.ariaSnapshot`）、`:21289`（`ariaSnapshotForFrame`） |
| ARIA 快照算法 | 注入脚本 char 830400 / 835537 / 849369 / 856415 / 883915 / 889262 / 896840 |
| ref 解析 | char 1002573 / 1019282 |
| 可操作性 | `:19437`（`performActionPreChecks`）、`:19973`（`expectHitTarget`） |
| 默认配置 | `:71570`（action 5000 / navigation 60000 / expect 5000） |
| 官方文档（自动生成） | `@playwright/mcp/README.md` > Tools（`:848` 起） |

## 附录 B：本次调研的边界

- 只读了安装产物，未运行 MCP、未启动浏览器；所有行为结论均来自源码静态阅读。
- 未覆盖：`--extension` 模式、`initPage/initScript`、`secrets` 脱敏、`sharedBrowserContext`、`outputMaxSize` 淘汰策略、`skillMode` 的 CLI 形态。
- 行号对应 `playwright-core@1.62.0-alpha-1783623505000`；版本变动后需重新定位（搜索关键字比行号更稳）。

