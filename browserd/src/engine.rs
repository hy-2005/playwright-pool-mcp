use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

const ENGINE_SRC: &str = include_str!("../engine/browserd-engine.mjs");

pub type EngineResult = Result<Value, String>;

pub fn ensure_engine_file() -> Result<PathBuf, String> {
    let dir = engine_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("create {}: {}", dir.display(), e))?;
    let path = dir.join("browserd-engine.mjs");
    let stale = match std::fs::read(&path) {
        Ok(old) => old != ENGINE_SRC.as_bytes(),
        Err(_) => true,
    };
    if stale {
        std::fs::write(&path, ENGINE_SRC).map_err(|e| format!("write {}: {}", path.display(), e))?;
    }
    Ok(path)
}

pub fn state_dir() -> Result<PathBuf, String> {
    let base = if cfg!(windows) {
        std::env::var("LOCALAPPDATA").map(PathBuf::from).map_err(|_| "LOCALAPPDATA is not set".to_string())?
    } else {
        let home = std::env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
        PathBuf::from(home).join(".cache")
    };
    Ok(base.join("browserd"))
}

fn engine_dir() -> Result<PathBuf, String> {
    Ok(state_dir()?.join("engine"))
}

pub fn candidate_playwright_dirs() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(v) = std::env::var("BROWSERD_PLAYWRIGHT") {
        if !v.is_empty() {
            out.push(v);
        }
    }
    if let Ok(v) = std::env::var("BROWSERD_PLAYWRIGHT_PATHS") {
        for part in v.split(if cfg!(windows) { ';' } else { ':' }) {
            if !part.is_empty() {
                out.push(part.to_string());
            }
        }
    }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    if !home.is_empty() {
        let mcp_root = PathBuf::from(&home).join(".claude").join("mcp");
        if let Ok(rd) = std::fs::read_dir(&mcp_root) {
            for entry in rd.flatten() {
                let node_modules = entry.path().join("node_modules");
                if node_modules.join("playwright-core").exists() {
                    out.push(node_modules.to_string_lossy().to_string());
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join("node_modules").to_string_lossy().to_string());
    }
    out
}

pub struct Engine {
    stdin: Mutex<ChildStdin>,
    pending: Arc<Mutex<HashMap<u64, Sender<EngineResult>>>>,
    next_id: AtomicU64,
    child: Mutex<Child>,
    info: Value,
}

impl Engine {
    pub fn start() -> Result<Engine, String> {
        let script = ensure_engine_file()?;
        let node = std::env::var("BROWSERD_NODE").unwrap_or_else(|_| "node".to_string());
        let mut command = Command::new(&node);
        command
            .arg(&script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // The daemon has no console. A console-subsystem child would otherwise get a
            // brand new visible console window (Windows Terminal on Win11); CREATE_NO_WINDOW
            // keeps the node engine silent.
            command.creation_flags(0x0800_0000);
        }
        let paths = candidate_playwright_dirs();
        if !paths.is_empty() {
            command.env("BROWSERD_PLAYWRIGHT_PATHS", paths.join(if cfg!(windows) { ";" } else { ":" }));
        }
        for key in [
            "BROWSERD_PLAYWRIGHT",
            "BROWSERD_HEADLESS",
            "BROWSERD_CHANNEL",
            "BROWSERD_VIEWPORT",
            "BROWSERD_DEBUG",
            "BROWSERD_PREWARM",
        ] {
            if let Ok(value) = std::env::var(key) {
                command.env(key, value);
            }
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("failed to spawn engine ({} {}): {}", node, script.display(), e))?;
        let stdin = child.stdin.take().ok_or_else(|| "engine stdin unavailable".to_string())?;
        let stdout = child.stdout.take().ok_or_else(|| "engine stdout unavailable".to_string())?;
        let stderr = child.stderr.take();

        if let Some(stream) = stderr {
            std::thread::spawn(move || {
                let reader = BufReader::new(stream);
                for line in reader.lines().map_while(Result::ok) {
                    eprintln!("[engine] {}", line);
                }
            });
        }

        let pending: Arc<Mutex<HashMap<u64, Sender<EngineResult>>>> = Arc::new(Mutex::new(HashMap::new()));
        let reader_pending = pending.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let line = match line {
                    Ok(value) => value,
                    Err(_) => break,
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let value: Value = match serde_json::from_str(trimmed) {
                    Ok(parsed) => parsed,
                    Err(_) => {
                        eprintln!("[engine:garbage] {}", trimmed);
                        continue;
                    }
                };
                let id = match value.get("id").and_then(|v| v.as_u64()) {
                    Some(id) => id,
                    None => continue,
                };
                let sender = reader_pending.lock().ok().and_then(|mut map| map.remove(&id));
                if let Some(tx) = sender {
                    let ok = value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    let result = if ok {
                        Ok(value.get("data").cloned().unwrap_or(Value::Null))
                    } else {
                        let message = value
                            .pointer("/error/message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("engine error")
                            .to_string();
                        Err(message)
                    };
                    let _ = tx.send(result);
                }
            }
            if let Ok(mut map) = reader_pending.lock() {
                for (_, tx) in map.drain() {
                    let _ = tx.send(Err("engine process exited".to_string()));
                }
            }
        });

        let mut engine = Engine {
            stdin: Mutex::new(stdin),
            pending,
            next_id: AtomicU64::new(1),
            child: Mutex::new(child),
            info: Value::Null,
        };
        let hello = engine.request_timeout("hello", "", json!({}), Duration::from_secs(25))?;
        engine.info = hello;
        Ok(engine)
    }

    pub fn info(&self) -> &Value {
        &self.info
    }

    pub fn request(&self, op: &str, lease: &str, args: Value) -> EngineResult {
        let timeout = std::env::var("BROWSERD_OP_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .map(Duration::from_millis)
            .unwrap_or_else(|| Duration::from_secs(60));
        self.request_timeout(op, lease, args, timeout)
    }

    pub fn request_timeout(&self, op: &str, lease: &str, args: Value, timeout: Duration) -> EngineResult {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = channel();
        if let Ok(mut map) = self.pending.lock() {
            map.insert(id, tx);
        }
        let message = json!({ "id": id, "op": op, "lease": lease, "args": args });
        let mut line = serde_json::to_string(&message).map_err(|e| e.to_string())?;
        line.push('\n');
        {
            let mut stdin = self.stdin.lock().map_err(|_| "engine stdin poisoned".to_string())?;
            let written = stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush());
            if let Err(error) = written {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                return Err(format!("engine write failed: {}", error));
            }
        }
        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                Err(format!("{} timed out after {}ms", op, timeout.as_millis()))
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Err("engine reader stopped".to_string()),
        }
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
        }
    }
}
