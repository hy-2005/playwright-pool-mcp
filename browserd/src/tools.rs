use std::sync::Arc;

use serde_json::{json, Value};

use crate::mcp::Ctx;

pub const INSTRUCTIONS: &str = "browserd: a browser over MCP.

- Every browser tool takes an optional lease: an isolated browser context with its own cookies and pages. Use one lease per agent/task; the default lease is main.
- Snapshots list interactive nodes with refs like [ref=e12]. Pass those refs as target to click/fill. Refs stay valid while the page does not fully navigate; if a ref is rejected, call browser_snapshot again.
- Every call returns a compact state digest (url, title, tab, dialog, console errors, in-flight requests) plus only the data you asked for. You usually do not need to snapshot after every action.
- If a dialog is reported, call browser_modal before anything else, otherwise every other call fails.
- Prefer browser_evaluate for structured extraction and browser_wait_for instead of sleeping.";

fn text_prop(desc: &str) -> Value {
    json!({ "type": "string", "description": desc })
}

fn bool_prop(desc: &str) -> Value {
    json!({ "type": "boolean", "description": desc })
}

fn num_prop(desc: &str) -> Value {
    json!({ "type": "number", "description": desc })
}

fn lease_prop() -> Value {
    text_prop("Lease name (isolated context). Default: main.")
}

fn tool(name: &str, description: &str, properties: Value, required: Value) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": { "type": "object", "properties": properties, "required": required }
    })
}

pub fn definitions() -> Value {
    json!([
        tool(
            "browser_navigate",
            "Go to url (action=goto, default) or back|forward|reload. Waits for load, then returns a compact [ref=eN] snapshot unless snapshot='none'.",
            json!({
                "url": text_prop("URL (https:// assumed for bare hosts); required for goto"),
                "action": text_prop("goto (default) | back | forward | reload"),
                "wait": text_prop("auto (default) | load | none"),
                "timeout_ms": num_prop("default 45000"),
                "snapshot": text_prop("compact (default) | full | none"),
                "max_lines": num_prop("Cap snapshot lines (default 120)"),
                "lease": lease_prop()
            }),
            json!(["url"])
        ),
        tool(
            "browser_snapshot",
            "Accessibility snapshot: compact (default: interactive nodes in viewport, with refs), page (all interactive nodes), full (whole tree), diff (only changes since last snapshot). query = substring or /regex/ search.",
            json!({
                "mode": text_prop("compact (default) | page | full | diff"),
                "query": text_prop("Text or /regex/ to filter nodes"),
                "max_lines": num_prop("Cap output lines"),
                "lease": lease_prop()
            }),
            json!([])
        ),
        tool(
            "browser_act",
            "Run several actions in ONE call (far cheaper than many calls); stops at the first failure unless stop_on_error=false. Action shapes are in the items schema. Returns per-step results and one digest.",
            json!({
                "actions": json!({
                    "type": "array",
                    "description": "Actions, run in order",
                    "items": json!({
                        "type": "object",
                        "properties": {
                            "type": text_prop("click|hover|dblclick|right|fill|type|press|select|check|uncheck|scroll|wait|navigate|evaluate|modal"),
                            "target": text_prop("ref (e12) or selector"),
                            "value": { "description": "Value for fill/select/check" },
                            "text": text_prop("Text for type/wait"),
                            "key": text_prop("Key for press"),
                            "url": text_prop("URL for navigate"),
                            "expression": text_prop("JS for evaluate"),
                            "fields": json!({ "type": "array", "items": json!({ "type": "object" }) }),
                            "direction": text_prop("down (default) | up | top | bottom"),
                            "pages": num_prop("Wheel steps (default 1)"),
                            "ms": num_prop("Wait delay"),
                            "network_idle": bool_prop("Wait for network idle"),
                            "button": text_prop("Mouse button"),
                            "click_count": num_prop("Click count"),
                            "modifiers": json!({ "type": "array", "items": { "type": "string" } }),
                            "stop_on_error": bool_prop("default true"),
                            "prompt_text": text_prop("prompt() text"),
                            "text_gone": text_prop("Wait until text disappears"),
                            "field_type": text_prop("textbox (default) | checkbox | radio | combobox")
                        },
                        "required": json!(["type"])
                    })
                }),
                "snapshot": text_prop("auto (default: diff when cheap) | none | diff | compact | full"),
                "stop_on_error": bool_prop("default true"),
                "lease": lease_prop()
            }),
            json!(["actions"])
        ),
        tool(
            "browser_click",
            "Click, dblclick, right-click or hover an element (target = ref e12 or Playwright selector). Waits for actionability; auto snapshot when cheap.",
            json!({
                "target": text_prop("ref (e12) or selector"),
                "action": text_prop("click (default) | dblclick | right | hover"),
                "button": text_prop("left (default) | right | middle"),
                "click_count": num_prop("default 1"),
                "modifiers": json!({ "type": "array", "items": { "type": "string" }, "description": "Alt|Control|Meta|Shift" }),
                "snapshot": text_prop("auto (default) | compact | full | none"),
                "max_lines": num_prop("Cap snapshot lines"),
                "timeout_ms": num_prop("default 8000"),
                "lease": lease_prop()
            }),
            json!(["target"])
        ),
        tool(
            "browser_fill",
            "Fill fields in order: textbox (default), checkbox, radio or combobox. submit=true presses Enter afterwards.",
            json!({
                "fields": json!({
                    "type": "array",
                    "description": "Fields to fill",
                    "items": json!({
                        "type": "object",
                        "properties": {
                            "target": text_prop("ref or selector"),
                            "value": { "description": "string, number or boolean" },
                            "type": text_prop("textbox (default) | checkbox | radio | combobox")
                        },
                        "required": json!(["target"])
                    })
                }),
                "submit": bool_prop("Press Enter after filling"),
                "snapshot": text_prop("auto (default) | compact | full | none"),
                "lease": lease_prop()
            }),
            json!(["fields"])
        ),
        tool(
            "browser_keyboard",
            "action=press: key name (Enter, Tab, Escape, Control+A, ArrowDown); action=type: text into the focused element.",
            json!({
                "action": text_prop("press (default) | type"),
                "key": text_prop("Key name for press"),
                "text": text_prop("Text to type"),
                "lease": lease_prop()
            }),
            json!(["action"])
        ),
        tool(
            "browser_evaluate",
            "Run JavaScript in the page (or on target). Returns the JSON result. Cheapest way to extract structured data.",
            json!({
                "expression": text_prop("Expression or function body, e.g. () => document.title"),
                "target": text_prop("Optional ref or selector; the function receives the element"),
                "lease": lease_prop()
            }),
            json!(["expression"])
        ),
        tool(
            "browser_tabs",
            "Tabs: list | new | close | select (0-based index); new can take a url.",
            json!({
                "action": text_prop("list (default) | new | close | select"),
                "index": num_prop("0-based tab index"),
                "url": text_prop("URL for action=new"),
                "lease": lease_prop()
            }),
            json!([])
        ),
        tool(
            "browser_modal",
            "Handle an open JavaScript dialog: accept | dismiss (prompt_text for prompt()). Other calls fail while a dialog is open, so handle it first.",
            json!({
                "action": text_prop("accept (default) | dismiss"),
                "prompt_text": text_prop("Text for prompt() dialogs"),
                "lease": lease_prop()
            }),
            json!([])
        ),
        tool(
            "browser_screenshot",
            "Screenshot the page or target as png|jpeg (quality, usually much smaller); full_page for the whole document. Returned as an image.",
            json!({
                "target": text_prop("Optional ref or selector"),
                "format": text_prop("png (default) | jpeg"),
                "quality": num_prop("JPEG quality 1-100 (default 70)"),
                "full_page": bool_prop("Capture the full scrollable page"),
                "lease": lease_prop()
            }),
            json!([])
        ),
        tool(
            "browser_wait_for",
            "Wait for text, text_gone, target visible, network_idle or ms. Prefer this over sleeping.",
            json!({
                "text": text_prop("Wait until this text is visible"),
                "text_gone": text_prop("Wait until this text disappears"),
                "target": text_prop("Wait until this element is visible"),
                "network_idle": bool_prop("Wait until the network is idle"),
                "ms": num_prop("Fixed delay in milliseconds"),
                "timeout_ms": num_prop("default 15000"),
                "lease": lease_prop()
            }),
            json!([])
        ),
        tool(
            "browser_lease",
            "Manage leases (isolated browser contexts, one per agent/task): list | open | close | freeze | hibernate | wake | reset.",
            json!({
                "action": text_prop("list (default) | open | close | freeze | hibernate | wake | reset"),
                "name": text_prop("Lease name"),
                "viewport": json!({
                    "type": "object",
                    "properties": { "width": num_prop("width"), "height": num_prop("height") },
                    "description": "Viewport for action=open"
                }),
                "lease": lease_prop()
            }),
            json!([])
        ),
        tool(
            "browser_observe",
            "Buffered telemetry: console (level threshold), pageerror, network (filter = URL substring; static=false hides assets), downloads. Per lease; reset on navigation.",
            json!({
                "kind": text_prop("console (default) | pageerror | network | downloads"),
                "level": text_prop("debug | info (default) | warning | error"),
                "filter": text_prop("URL substring filter for network"),
                "static": bool_prop("Include static assets (default false)"),
                "limit": num_prop("Max items (default 50)"),
                "lease": lease_prop()
            }),
            json!([])
        ),
        tool(
            "browser_status",
            "Engine, lease and process status; use when something looks wrong.",
            json!({ "lease": lease_prop() }),
            json!([])
        )
    ])
}

type ToolResult = Result<(String, Value, Option<(String, String)>), String>;

pub fn call(ctx: &Arc<Ctx>, name: &str, args: Value) -> Value {
    let outcome = match name {
        "browser_lease" => call_lease(ctx, args),
        "browser_status" => call_status(ctx, args),
        other => call_browser(ctx, other, args),
    };
    match outcome {
        Ok((text, structured, image)) => build_result(text, structured, image, false),
        Err(message) => build_result(
            format!("ERROR: {}", message),
            json!({ "ok": false, "error": message }),
            None,
            true,
        ),
    }
}

fn build_result(text: String, structured: Value, image: Option<(String, String)>, is_error: bool) -> Value {
    let mut content = vec![json!({ "type": "text", "text": truncate(&text, 60000) })];
    if let Some((mime, data)) = image {
        content.push(json!({ "type": "image", "data": data, "mimeType": mime }));
    }
    json!({ "content": content, "structuredContent": structured, "isError": is_error })
}

fn truncate(value: &str, limit: usize) -> String {
    if value.len() <= limit {
        return value.to_string();
    }
    let mut cut = limit;
    while cut > 0 && !value.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}\n...[truncated {} bytes]", &value[..cut], value.len() - cut)
}

fn call_browser(ctx: &Arc<Ctx>, name: &str, args: Value) -> ToolResult {
    let lease = ctx.resolve_lease(&args, true)?;
    let (op, payload) = match name {
        "browser_navigate" => ("navigate", args_navigate(&args)?),
        "browser_snapshot" => ("snapshot", args_snapshot(&args)),
        "browser_act" => ("act", args_act(&args)?),
        "browser_click" => ("click", args_click(&args)?),
        "browser_fill" => ("fill", args_fill(&args)?),
        "browser_keyboard" => ("keyboard", args_keyboard(&args)?),
        "browser_evaluate" => ("evaluate", args_evaluate(&args)?),
        "browser_tabs" => ("tabs", args_tabs(&args)),
        "browser_modal" => ("modal", args_modal(&args)),
        "browser_screenshot" => ("screenshot", args_screenshot(&args)),
        "browser_wait_for" => ("wait", args_wait(&args)),
        "browser_observe" => ("observe", args_observe(&args)),
        other => return Err(format!("unknown tool: {}", other)),
    };
    let data = ctx.request(op, &lease, payload)?;
    let image = data
        .pointer("/screenshot/base64")
        .and_then(|v| v.as_str())
        .map(|b64| {
            let mime = data
                .pointer("/screenshot/mime")
                .and_then(|v| v.as_str())
                .unwrap_or("image/png")
                .to_string();
            (mime, b64.to_string())
        });
    let mut structured = data.clone();
    if let Some(shot) = structured.get_mut("screenshot").and_then(|v| v.as_object_mut()) {
        shot.remove("base64");
    }
    let text = digest(name, &lease, &data);
    Ok((text, structured, image))
}

fn call_lease(ctx: &Arc<Ctx>, args: Value) -> ToolResult {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("list");
    match action {
        "open" => {
            let name = ctx.resolve_lease(&args, false)?;
            let mut payload = json!({});
            if let Some(viewport) = args.get("viewport") {
                if !viewport.is_null() {
                    payload["viewport"] = viewport.clone();
                }
            }
            let data = ctx.request("lease.open", &name, payload)?;
            let text = format!("[{}] lease open\n{}", name, digest("browser_lease", &name, &data));
            Ok((text, data, None))
        }
        "close" => {
            let name = ctx.resolve_lease(&args, false)?;
            let data = ctx.request("lease.close", &name, json!({}))?;
            Ok((format!("[{}] lease closed", name), data, None))
        }
        "freeze" | "hibernate" | "wake" | "reset" => {
            let name = ctx.resolve_lease(&args, false)?;
            let op = format!("lease.{}", action);
            let data = ctx.request(&op, &name, json!({}))?;
            let text = format!("[{}] {} -> {}\n{}", name, action, action, digest("browser_lease", &name, &data));
            Ok((text, data, None))
        }
        _ => {
            let data = ctx.request("lease.list", "", json!({}))?;
            let mut text = String::from("leases:");
            match data.get("leases").and_then(|v| v.as_array()) {
                Some(list) if !list.is_empty() => {
                    for item in list {
                        text.push_str(&format!(
                            "\n- {} {}",
                            item.get("name").and_then(|v| v.as_str()).unwrap_or("?"),
                            item.get("url").and_then(|v| v.as_str()).unwrap_or("")
                        ));
                    }
                }
                _ => text.push_str(" (none)"),
            }
            Ok((text, data, None))
        }
    }
}

fn call_status(ctx: &Arc<Ctx>, _args: Value) -> ToolResult {
    let data = ctx.request("status", "", json!({}))?;
    let mut text = String::from("[browserd] status\n");
    if let Some(browser) = data.get("browser") {
        if !browser.is_null() {
            text.push_str(&format!(
                "browser {} ({}), engine pid {} ({})\n",
                browser.get("version").and_then(|v| v.as_str()).unwrap_or("?"),
                browser.get("channel").and_then(|v| v.as_str()).unwrap_or("?"),
                data.get("pid").and_then(|v| v.as_u64()).unwrap_or(0),
                data.get("node").and_then(|v| v.as_str()).unwrap_or("?")
            ));
        }
    }
    if let Some(leases) = data.get("leases").and_then(|v| v.as_array()) {
        if leases.is_empty() {
            text.push_str("leases: (none)\n");
        }
        for item in leases {
            text.push_str(&format!(
                "- {} [{}] pages={} url={} title={:?} snapshot={}ms console={} net={} dialog={}\n",
                item.get("name").and_then(|v| v.as_str()).unwrap_or("?"),
                item.get("state").and_then(|v| v.as_str()).unwrap_or("active"),
                item.get("pages").and_then(|v| v.as_u64()).unwrap_or(0),
                item.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                item.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                item.get("snapshotCostMs").and_then(|v| v.as_u64()).unwrap_or(0),
                item.get("console").and_then(|v| v.as_u64()).unwrap_or(0),
                item.get("network").and_then(|v| v.as_u64()).unwrap_or(0),
                !item.get("dialog").map(|v| v.is_null()).unwrap_or(true)
            ));
        }
    }
    Ok((text, data, None))
}

fn args_navigate(args: &Value) -> Result<Value, String> {
    let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("goto");
    if action == "goto" && url.is_empty() {
        return Err("url is required".to_string());
    }
    Ok(json!({
        "url": url,
        "action": action,
        "wait": args.get("wait").and_then(|v| v.as_str()).unwrap_or("auto"),
        "timeout_ms": args.get("timeout_ms").and_then(|v| v.as_u64()),
        "snapshot": args.get("snapshot").and_then(|v| v.as_str()).unwrap_or("compact"),
        "max_lines": args.get("max_lines").and_then(|v| v.as_u64())
    }))
}

fn args_snapshot(args: &Value) -> Value {
    json!({
        "mode": args.get("mode").and_then(|v| v.as_str()).unwrap_or("compact"),
        "query": args.get("query").and_then(|v| v.as_str()),
        "max_lines": args.get("max_lines").and_then(|v| v.as_u64())
    })
}

fn args_click(args: &Value) -> Result<Value, String> {
    let target = args.get("target").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if target.is_empty() {
        return Err("target is required".to_string());
    }
    Ok(json!({
        "target": target,
        "action": args.get("action").and_then(|v| v.as_str()).unwrap_or("click"),
        "button": args.get("button").and_then(|v| v.as_str()),
        "click_count": args.get("click_count").and_then(|v| v.as_u64()),
        "modifiers": args.get("modifiers").cloned(),
        "snapshot": args.get("snapshot").and_then(|v| v.as_str()).unwrap_or("auto"),
        "max_lines": args.get("max_lines").and_then(|v| v.as_u64()),
        "timeout_ms": args.get("timeout_ms").and_then(|v| v.as_u64())
    }))
}

fn args_act(args: &Value) -> Result<Value, String> {
    let actions = args.get("actions").cloned().unwrap_or(Value::Null);
    let usable = actions.as_array().map(|list| !list.is_empty()).unwrap_or(false);
    if !usable {
        return Err("actions must be a non-empty array of {type, ...}".to_string());
    }
    Ok(json!({
        "actions": actions,
        "snapshot": args.get("snapshot").and_then(|v| v.as_str()).unwrap_or("auto"),
        "stop_on_error": args.get("stop_on_error").and_then(|v| v.as_bool()).unwrap_or(true)
    }))
}

fn args_fill(args: &Value) -> Result<Value, String> {
    let fields = args.get("fields").cloned().unwrap_or(Value::Null);
    let usable = fields.as_array().map(|list| !list.is_empty()).unwrap_or(false);
    if !usable {
        return Err("fields must be a non-empty array of {target, value}".to_string());
    }
    Ok(json!({
        "fields": fields,
        "submit": args.get("submit").and_then(|v| v.as_bool()).unwrap_or(false),
        "snapshot": args.get("snapshot").and_then(|v| v.as_str()).unwrap_or("auto"),
        "max_lines": args.get("max_lines").and_then(|v| v.as_u64())
    }))
}

fn args_keyboard(args: &Value) -> Result<Value, String> {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("press");
    let key = args.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if action == "press" && key.is_empty() {
        return Err("key is required for action=press".to_string());
    }
    if action == "type" && text.is_empty() {
        return Err("text is required for action=type".to_string());
    }
    Ok(json!({ "action": action, "key": key, "text": text }))
}

fn args_evaluate(args: &Value) -> Result<Value, String> {
    let expression = args
        .get("expression")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if expression.is_empty() {
        return Err("expression is required".to_string());
    }
    Ok(json!({
        "expression": expression,
        "target": args.get("target").and_then(|v| v.as_str())
    }))
}

fn args_tabs(args: &Value) -> Value {
    json!({
        "action": args.get("action").and_then(|v| v.as_str()).unwrap_or("list"),
        "index": args.get("index").and_then(|v| v.as_u64()),
        "url": args.get("url").and_then(|v| v.as_str()),
        "snapshot": args.get("snapshot").and_then(|v| v.as_str())
    })
}

fn args_modal(args: &Value) -> Value {
    json!({
        "action": args.get("action").and_then(|v| v.as_str()).unwrap_or("accept"),
        "prompt_text": args.get("prompt_text").and_then(|v| v.as_str())
    })
}

fn args_screenshot(args: &Value) -> Value {
    json!({
        "target": args.get("target").and_then(|v| v.as_str()),
        "format": args.get("format").and_then(|v| v.as_str()).unwrap_or("png"),
        "quality": args.get("quality").and_then(|v| v.as_u64()),
        "full_page": args.get("full_page").and_then(|v| v.as_bool()).unwrap_or(false)
    })
}

fn args_observe(args: &Value) -> Value {
    json!({
        "kind": args.get("kind").and_then(|v| v.as_str()).unwrap_or("console"),
        "level": args.get("level").and_then(|v| v.as_str()),
        "filter": args.get("filter").and_then(|v| v.as_str()),
        "static": args.get("static").and_then(|v| v.as_bool()).unwrap_or(false),
        "limit": args.get("limit").and_then(|v| v.as_u64())
    })
}

fn args_wait(args: &Value) -> Value {
    json!({
        "text": args.get("text").and_then(|v| v.as_str()),
        "text_gone": args.get("text_gone").and_then(|v| v.as_str()),
        "target": args.get("target").and_then(|v| v.as_str()),
        "network_idle": args.get("network_idle").and_then(|v| v.as_bool()).unwrap_or(false),
        "ms": args.get("ms").and_then(|v| v.as_u64()),
        "timeout_ms": args.get("timeout_ms").and_then(|v| v.as_u64())
    })
}

fn digest(tool: &str, lease: &str, data: &Value) -> String {
    let mut out = String::new();
    let ms = data.get("ms").and_then(|v| v.as_u64()).unwrap_or(0);
    out.push_str(&format!("[{}] {} ok ({} ms)\n", lease, tool, ms));
    if let Some(page) = data.get("page") {
        let url = page.get("url").and_then(|v| v.as_str()).unwrap_or("");
        let title = page.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let tabs = page.get("tabs").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let active = page.get("active").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
        let scroll = page.get("scroll").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let sx = scroll.first().and_then(|v| v.as_f64()).unwrap_or(0.0);
        let sy = scroll.get(1).and_then(|v| v.as_f64()).unwrap_or(0.0);
        out.push_str(&format!(
            "page {} | {:?} | tab {}/{} | scroll {:.0},{:.0}\n",
            url,
            title,
            active,
            tabs.len().max(1),
            sx,
            sy
        ));
        if let Some(dialog) = page.get("dialog") {
            if !dialog.is_null() {
                out.push_str(&format!(
                    "DIALOG {}: {:?} -> call browser_modal\n",
                    dialog.get("type").and_then(|v| v.as_str()).unwrap_or("dialog"),
                    dialog.get("message").and_then(|v| v.as_str()).unwrap_or("")
                ));
            }
        }
        if tabs.len() > 1 {
            let mut line = String::from("tabs:");
            for tab in &tabs {
                line.push_str(&format!(
                    " [{}] {}",
                    tab.get("index").and_then(|v| v.as_u64()).unwrap_or(0),
                    tab.get("url").and_then(|v| v.as_str()).unwrap_or("")
                ));
            }
            out.push_str(&line);
            out.push('\n');
        }
        out.push_str(&format!(
            "console {} err | net {} inflight\n",
            page.get("consoleErrors").and_then(|v| v.as_u64()).unwrap_or(0),
            page.get("inflight").and_then(|v| v.as_u64()).unwrap_or(0)
        ));
    }
    if let Some(steps) = data.get("steps").and_then(|v| v.as_array()) {
        let ok = steps.iter().filter(|step| step.get("ok").and_then(|v| v.as_bool()).unwrap_or(false)).count();
        out.push_str(&format!("\nsteps {}/{} ok\n", ok, steps.len()));
        for step in steps {
            let index = step.get("index").and_then(|v| v.as_u64()).unwrap_or(0);
            let kind = step.get("type").and_then(|v| v.as_str()).unwrap_or("?");
            let ms = step.get("ms").and_then(|v| v.as_u64()).unwrap_or(0);
            if step.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                out.push_str(&format!("{}. {} ok ({} ms)\n", index, kind, ms));
            } else {
                out.push_str(&format!(
                    "{}. {} FAILED ({} ms): {}\n",
                    index,
                    kind,
                    ms,
                    step.get("error").and_then(|v| v.as_str()).unwrap_or("error")
                ));
            }
        }
    }
    if let Some(snapshot) = data.get("snapshot") {
        if !snapshot.is_null() {
            let mode = snapshot.get("mode").and_then(|v| v.as_str()).unwrap_or("compact");
            let refs = snapshot.get("refs").and_then(|v| v.as_u64()).unwrap_or(0);
            let lines = snapshot.get("lines").and_then(|v| v.as_u64()).unwrap_or(0);
            let sms = snapshot.get("ms").and_then(|v| v.as_u64()).unwrap_or(0);
            let unchanged = snapshot.get("unchanged").and_then(|v| v.as_bool()).unwrap_or(false);
            if unchanged {
                out.push_str(&format!("\nsnapshot unchanged since last call ({} refs, {} ms)\n", refs, sms));
            } else {
                out.push_str(&format!("\n{} snapshot: {} refs | {} lines | {} ms\n", mode, refs, lines, sms));
                out.push_str(snapshot.get("yaml").and_then(|v| v.as_str()).unwrap_or(""));
                out.push('\n');
            }
        }
    }
    if let Some(console) = data.get("console") {
        out.push_str(&format!(
            "\nconsole: {} total, showing {}\n",
            console.get("total").and_then(|v| v.as_u64()).unwrap_or(0),
            console.get("shown").and_then(|v| v.as_u64()).unwrap_or(0)
        ));
        if let Some(items) = console.get("items").and_then(|v| v.as_array()) {
            for item in items {
                out.push_str(&format!(
                    "[{}] {}{}\n",
                    item.get("type").and_then(|v| v.as_str()).unwrap_or("log"),
                    item.get("text").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("url")
                        .and_then(|v| v.as_str())
                        .filter(|url| !url.is_empty())
                        .map(|url| format!(" @ {}", url))
                        .unwrap_or_default()
                ));
            }
        }
    }
    if let Some(errors) = data.get("pageErrors") {
        out.push_str(&format!(
            "\npage errors: {} total, showing {}\n",
            errors.get("total").and_then(|v| v.as_u64()).unwrap_or(0),
            errors.get("shown").and_then(|v| v.as_u64()).unwrap_or(0)
        ));
        if let Some(items) = errors.get("items").and_then(|v| v.as_array()) {
            for item in items {
                out.push_str(&format!(
                    "! {}\n",
                    item.get("message").and_then(|v| v.as_str()).unwrap_or("error")
                ));
            }
        }
    }
    if let Some(network) = data.get("network") {
        out.push_str(&format!(
            "\nnetwork: {} total, showing {}\n",
            network.get("total").and_then(|v| v.as_u64()).unwrap_or(0),
            network.get("shown").and_then(|v| v.as_u64()).unwrap_or(0)
        ));
        if let Some(items) = network.get("items").and_then(|v| v.as_array()) {
            for item in items {
                out.push_str(&format!(
                    "{} {} => {} {}{}\n",
                    item.get("method").and_then(|v| v.as_str()).unwrap_or("GET"),
                    item.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("status")
                        .and_then(|v| v.as_u64())
                        .map(|status| status.to_string())
                        .unwrap_or_else(|| "-".to_string()),
                    item.get("ms")
                        .and_then(|v| v.as_u64())
                        .map(|ms| format!("{}ms", ms))
                        .unwrap_or_default(),
                    item.get("failure")
                        .and_then(|v| v.as_str())
                        .map(|failure| format!(" FAILED {}", failure))
                        .unwrap_or_default()
                ));
            }
        }
    }
    if let Some(downloads) = data.get("downloads") {
        out.push_str(&format!(
            "\ndownloads: {} total, showing {}\n",
            downloads.get("total").and_then(|v| v.as_u64()).unwrap_or(0),
            downloads.get("shown").and_then(|v| v.as_u64()).unwrap_or(0)
        ));
        if let Some(items) = downloads.get("items").and_then(|v| v.as_array()) {
            for item in items {
                out.push_str(&format!(
                    "- {} <- {}\n",
                    item.get("filename").and_then(|v| v.as_str()).unwrap_or("download"),
                    item.get("url").and_then(|v| v.as_str()).unwrap_or("")
                ));
            }
        }
    }
    if let Some(eval) = data.get("evaluate") {
        out.push_str("\nresult:\n");
        out.push_str(eval.get("result").and_then(|v| v.as_str()).unwrap_or("null"));
        out.push('\n');
    }
    if let Some(shot) = data.get("screenshot") {
        out.push_str(&format!(
            "screenshot {} bytes in {} ms (attached as image)\n",
            shot.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0),
            shot.get("ms").and_then(|v| v.as_u64()).unwrap_or(0)
        ));
    }
    if let Some(evicted) = data.get("evicted").and_then(|v| v.as_str()) {
        out.push_str(&format!("evicted least-recently-used lease {} (lease limit reached)\n", evicted));
    }
    if let Some(notice) = data.get("notice").and_then(|v| v.as_str()) {
        out.push_str(&format!("note: {}\n", notice));
    }
    out
}
