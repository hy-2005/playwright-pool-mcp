use std::io::{BufRead, BufWriter, Write};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};

use crate::backend::Backend;

pub struct Ctx {
    backend: OnceLock<Arc<Backend>>,
    backend_lock: Mutex<()>,
    pub leases: Mutex<Vec<String>>,
    pub out: Mutex<BufWriter<std::io::Stdout>>,
}

impl Ctx {
    pub fn new() -> Ctx {
        Ctx {
            backend: OnceLock::new(),
            backend_lock: Mutex::new(()),
            leases: Mutex::new(Vec::new()),
            out: Mutex::new(BufWriter::new(std::io::stdout())),
        }
    }

    /// Connect to the shared daemon (or start an in-process engine) on first use,
    /// so the MCP handshake never waits for the browser layer.
    pub fn backend(&self) -> Result<Arc<Backend>, String> {
        if let Some(existing) = self.backend.get() {
            return Ok(existing.clone());
        }
        let _guard = self.backend_lock.lock().map_err(|_| "backend lock poisoned".to_string())?;
        if let Some(existing) = self.backend.get() {
            return Ok(existing.clone());
        }
        let started = Arc::new(Backend::start()?);
        let _ = self.backend.set(started.clone());
        Ok(started)
    }

    pub fn request(&self, op: &str, lease: &str, args: Value) -> Result<Value, String> {
        self.backend()?.request(op, lease, args)
    }

    pub fn remember_lease(&self, lease: &str) {
        if let Ok(mut list) = self.leases.lock() {
            if !list.iter().any(|item| item == lease) {
                list.push(lease.to_string());
            }
        }
    }

    pub fn known_leases(&self) -> Vec<String> {
        self.leases.lock().map(|list| list.clone()).unwrap_or_default()
    }

    pub fn resolve_lease(&self, args: &Value, require_explicit: bool) -> Result<String, String> {
        let explicit = args
            .get("lease")
            .and_then(|v| v.as_str())
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        if let Some(name) = explicit {
            self.remember_lease(name);
            return Ok(name.to_string());
        }
        let default = std::env::var("BROWSERD_LEASE")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "main".to_string());
        let strict = std::env::var("BROWSERD_STRICT")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        if strict && require_explicit {
            let known = self.known_leases();
            if known.len() > 1 && !known.iter().any(|item| item == &default) {
                return Err(format!(
                    "ambiguous lease: {} leases are active ({}). Pass lease=\"<name>\" on every browser call.",
                    known.len(),
                    known.join(", ")
                ));
            }
        }
        self.remember_lease(&default);
        Ok(default)
    }
}

pub fn run() -> Result<(), String> {
    let ctx = Arc::new(Ctx::new());
    let prewarm = ctx.clone();
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        match prewarm.backend() {
            Ok(backend) => eprintln!(
                "[browserd] backend ready in {:?} ({}): {}",
                started.elapsed(),
                if backend.is_daemon() { "daemon" } else { "in-process" },
                backend.info()
            ),
            Err(error) => eprintln!("[browserd] backend prewarm failed: {}", error),
        }
    });

    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let line = line.map_err(|e| e.to_string())?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("[browserd] invalid json: {}", error);
                continue;
            }
        };
        let id = message.get("id").cloned();
        let method = message.get("method").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if method.is_empty() {
            continue;
        }
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        let task_ctx = ctx.clone();
        std::thread::spawn(move || {
            let outcome = dispatch(&task_ctx, &method, params);
            match (id, outcome) {
                (Some(id), Ok(result)) => {
                    respond(&task_ctx, json!({ "jsonrpc": "2.0", "id": id, "result": result }))
                }
                (Some(id), Err((code, message))) => respond(
                    &task_ctx,
                    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
                ),
                (None, _) => {}
            }
        });
    }
    Ok(())
}

fn dispatch(ctx: &Arc<Ctx>, method: &str, params: Value) -> Result<Value, (i64, String)> {
    match method {
        "initialize" => {
            let requested = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2025-06-18")
                .to_string();
            Ok(json!({
                "protocolVersion": requested,
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "listChanged": false }
                },
                "serverInfo": { "name": "browserd", "version": env!("CARGO_PKG_VERSION") },
                "instructions": crate::tools::INSTRUCTIONS
            }))
        }
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": crate::tools::definitions() })),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            Ok(crate::tools::call(ctx, &name, args))
        }
        "resources/list" => Ok(json!({ "resources": [] })),
        "resources/templates/list" => Ok(json!({ "resourceTemplates": [] })),
        "prompts/list" => Ok(json!({ "prompts": [] })),
        "logging/setLevel" => Ok(json!({})),
        other => Err((-32601, format!("method not found: {}", other))),
    }
}

fn respond(ctx: &Arc<Ctx>, value: Value) {
    let mut line = match serde_json::to_string(&value) {
        Ok(text) => text,
        Err(error) => {
            eprintln!("[browserd] serialize error: {}", error);
            return;
        }
    };
    line.push('\n');
    if let Ok(mut out) = ctx.out.lock() {
        let _ = out.write_all(line.as_bytes());
        let _ = out.flush();
    }
}
