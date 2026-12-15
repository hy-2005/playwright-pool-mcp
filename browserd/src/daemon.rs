use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::engine::Engine;

pub type DaemonResult = Result<Value, String>;

pub fn port_file() -> Result<PathBuf, String> {
    Ok(crate::engine::state_dir()?.join("daemon.json"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or(0)
}

fn random_hex(len: usize) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos() as u64)
        .unwrap_or(1);
    let mut state = nanos ^ ((std::process::id() as u64) << 32) ^ 0x9E37_79B9_7F4A_7C15;
    let alphabet = b"0123456789abcdef";
    let mut out = String::with_capacity(len);
    for _ in 0..len {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.push(alphabet[(state & 0xF) as usize] as char);
    }
    out
}

#[derive(Clone)]
struct PortInfo {
    port: u16,
    token: String,
    pid: u32,
}

fn read_port_file() -> Option<PortInfo> {
    let path = port_file().ok()?;
    let text = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    Some(PortInfo {
        port: value.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16,
        token: value.get("token").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        pid: value.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
    })
}

pub struct Client {
    stream: Arc<Mutex<TcpStream>>,
    pending: Arc<Mutex<HashMap<u64, Sender<DaemonResult>>>>,
    next_id: AtomicU64,
    info: Value,
    pub daemon_pid: u32,
}

impl Client {
    fn connect(info: PortInfo) -> Result<Client, String> {
        let stream = TcpStream::connect(("127.0.0.1", info.port))
            .map_err(|error| format!("connect to daemon failed: {}", error))?;
        stream.set_nodelay(true).ok();
        let read_half = stream.try_clone().map_err(|error| error.to_string())?;
        let pending: Arc<Mutex<HashMap<u64, Sender<DaemonResult>>>> = Arc::new(Mutex::new(HashMap::new()));
        let reader_pending = pending.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(read_half);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(value) = serde_json::from_str::<Value>(trimmed) else { continue };
                let Some(id) = value.get("id").and_then(|v| v.as_u64()) else { continue };
                let sender = reader_pending.lock().ok().and_then(|mut map| map.remove(&id));
                if let Some(tx) = sender {
                    let ok = value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                    let result = if ok {
                        Ok(value.get("data").cloned().unwrap_or(Value::Null))
                    } else {
                        Err(value
                            .pointer("/error/message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("daemon error")
                            .to_string())
                    };
                    let _ = tx.send(result);
                }
            }
            if let Ok(mut map) = reader_pending.lock() {
                for (_, tx) in map.drain() {
                    let _ = tx.send(Err("daemon connection closed".to_string()));
                }
            }
        });
        let mut client = Client {
            stream: Arc::new(Mutex::new(stream)),
            pending,
            next_id: AtomicU64::new(1),
            info: Value::Null,
            daemon_pid: info.pid,
        };
        let auth = client.request_raw(&json!({ "id": 0, "op": "__auth", "token": info.token }), Duration::from_secs(5))?;
        client.info = auth;
        Ok(client)
    }

    fn request_raw(&self, message: &Value, timeout: Duration) -> DaemonResult {
        let id = message.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
        let (tx, rx) = channel();
        if let Ok(mut map) = self.pending.lock() {
            map.insert(id, tx);
        }
        let mut line = serde_json::to_string(message).map_err(|error| error.to_string())?;
        line.push('\n');
        {
            let mut stream = self.stream.lock().map_err(|_| "daemon stream poisoned".to_string())?;
            stream
                .write_all(line.as_bytes())
                .map_err(|error| format!("write to daemon failed: {}", error))?;
            let _ = stream.flush();
        }
        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(_) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&id);
                }
                Err("daemon request timed out".to_string())
            }
        }
    }

    pub fn request(&self, op: &str, lease: &str, args: Value) -> DaemonResult {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let timeout = std::env::var("BROWSERD_OP_TIMEOUT_MS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .map(Duration::from_millis)
            .unwrap_or_else(|| Duration::from_secs(60));
        self.request_raw(&json!({ "id": id, "op": op, "lease": lease, "args": args }), timeout)
    }

    pub fn info(&self) -> &Value {
        &self.info
    }

    pub fn request_admin(&self, op: &str, args: Value) -> DaemonResult {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.request_raw(
            &json!({ "id": id, "op": op, "lease": "", "args": args, "admin": true }),
            Duration::from_secs(20),
        )
    }

    pub fn shutdown(&self) -> Result<Value, String> {
        self.request_raw(&json!({ "id": 999_999, "op": "__shutdown" }), Duration::from_secs(5))
    }
}

pub fn ensure_daemon() -> Result<Client, String> {
    if let Some(info) = read_port_file() {
        if let Ok(client) = Client::connect(info) {
            return Ok(client);
        }
    }
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let mut command = std::process::Command::new(exe);
    command.arg("--daemon");
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    command.spawn().map_err(|error| format!("spawn daemon failed: {}", error))?;
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut last_error = String::from("daemon did not start");
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(150));
        if let Some(info) = read_port_file() {
            match Client::connect(info) {
                Ok(client) => return Ok(client),
                Err(error) => last_error = error,
            }
        }
    }
    Err(last_error)
}

struct ConnState {
    id: String,
    leases: Mutex<Vec<String>>,
}

pub fn run_daemon() -> Result<(), String> {
    let engine = Arc::new(Engine::start()?);
    eprintln!("[daemon] engine ready: {}", engine.info());
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| format!("bind failed: {}", error))?;
    let port = listener.local_addr().map_err(|error| error.to_string())?.port();
    let token = random_hex(32);
    let path = port_file()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let info = json!({ "pid": std::process::id(), "port": port, "token": token, "startedAt": now_ms() });
    std::fs::write(&path, serde_json::to_string(&info).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    eprintln!("[daemon] listening on 127.0.0.1:{} (token stored at {})", port, path.display());

    let connections = Arc::new(AtomicUsize::new(0));
    let last_client = Arc::new(Mutex::new(Instant::now()));
    {
        let connections = connections.clone();
        let last_client = last_client.clone();
        let path = path.clone();
        let idle_engine = engine.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(10));
            let idle_limit = std::env::var("BROWSERD_DAEMON_IDLE_MS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .map(Duration::from_millis)
                .unwrap_or_else(|| Duration::from_secs(900));
            let idle = last_client.lock().map(|instant| instant.elapsed()).unwrap_or_default();
            if connections.load(Ordering::Relaxed) == 0 && idle > idle_limit {
                eprintln!("[daemon] no clients for {:?}, exiting", idle);
                let _ = idle_engine.request("shutdown", "", json!({}));
                std::thread::sleep(Duration::from_millis(400));
                let _ = std::fs::remove_file(&path);
                std::process::exit(0);
            }
        });
    }

    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let engine = engine.clone();
        let connections = connections.clone();
        let last_client = last_client.clone();
        let token = token.clone();
        std::thread::spawn(move || {
            let _ = handle_connection(stream, engine, connections, last_client, token);
        });
    }
    Ok(())
}

fn strip_client_prefix(data: &mut Value, prefix: &str) {
    if let Some(leases) = data.get_mut("leases").and_then(|value| value.as_array_mut()) {
        leases.retain(|item| {
            item.get("name")
                .and_then(|value| value.as_str())
                .map(|name| name.starts_with(prefix))
                .unwrap_or(false)
        });
        for item in leases.iter_mut() {
            if let Some(obj) = item.as_object_mut() {
                if let Some(name) = obj.get("name").and_then(|value| value.as_str()).map(|name| name.to_string()) {
                    let stripped = name[prefix.len()..].to_string();
                    obj.insert("name".to_string(), json!(stripped));
                }
            }
        }
    }
}

fn handle_connection(
    stream: TcpStream,
    engine: Arc<Engine>,
    connections: Arc<AtomicUsize>,
    last_client: Arc<Mutex<Instant>>,
    token: String,
) -> Result<(), String> {
    stream.set_nodelay(true).ok();
    let writer = stream.try_clone().map_err(|error| error.to_string())?;
    let reader = BufReader::new(stream);
    let state = Arc::new(ConnState {
        id: random_hex(8),
        leases: Mutex::new(Vec::new()),
    });
    connections.fetch_add(1, Ordering::Relaxed);
    let write_lock = Arc::new(Mutex::new(()));
    let mut authed = false;
    for line in reader.lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(trimmed) else { break };
        if !authed {
            let presented = message.get("token").and_then(|value| value.as_str()).unwrap_or("");
            let is_auth = message.get("op").and_then(|value| value.as_str()) == Some("__auth");
            if !is_auth || presented != token {
                let _ = write_line(&writer, &write_lock, json!({ "id": 0, "ok": false, "error": { "message": "auth failed" } }));
                break;
            }
            authed = true;
            *last_client.lock().unwrap() = Instant::now();
            let _ = write_line(
                &writer,
                &write_lock,
                json!({ "id": 0, "ok": true, "data": { "daemon": std::process::id(), "client": state.id, "engine": engine.info() } }),
            );
            continue;
        }
        *last_client.lock().unwrap() = Instant::now();
        let id = message.get("id").cloned().unwrap_or(json!(0));
        let op = message.get("op").and_then(|value| value.as_str()).unwrap_or("").to_string();
        let lease = message.get("lease").and_then(|value| value.as_str()).unwrap_or("main").to_string();
        let args = message.get("args").cloned().unwrap_or_else(|| json!({}));
        let admin = message.get("admin").and_then(|value| value.as_bool()).unwrap_or(false);
        if op == "__ping" {
            let _ = write_line(&writer, &write_lock, json!({ "id": id, "ok": true, "data": { "pong": true } }));
            continue;
        }
        if op == "__shutdown" {
            let _ = write_line(&writer, &write_lock, json!({ "id": id, "ok": true, "data": { "shutdown": true } }));
            let _ = engine.request("shutdown", "", json!({}));
            std::thread::sleep(Duration::from_millis(400));
            let _ = std::fs::remove_file(port_file()?);
            std::process::exit(0);
        }
        if op.starts_with("lease.") {
            if let Ok(mut leases) = state.leases.lock() {
                if !leases.iter().any(|item| item == &lease) {
                    leases.push(lease.clone());
                }
            }
        }
        let engine = engine.clone();
        let state = state.clone();
        let writer = writer.try_clone().map_err(|error| error.to_string())?;
        let write_lock = write_lock.clone();
        std::thread::spawn(move || {
            let prefixed = format!("{}#{}", state.id, lease);
            let payload = match engine.request(&op, &prefixed, args) {
                Ok(mut data) => {
                    let prefix = format!("{}#", state.id);
                    if !admin {
                        strip_client_prefix(&mut data, &prefix);
                    }
                    json!({ "id": id, "ok": true, "data": data })
                }
                Err(message) => json!({ "id": id, "ok": false, "error": { "code": "engine_error", "message": message } }),
            };
            let _ = write_line(&writer, &write_lock, payload);
        });
    }
    connections.fetch_sub(1, Ordering::Relaxed);
    let leases = state.leases.lock().map(|list| list.clone()).unwrap_or_default();
    for lease in leases {
        let _ = engine.request("lease.close", &format!("{}#{}", state.id, lease), json!({}));
    }
    Ok(())
}

fn write_line(writer: &TcpStream, lock: &Arc<Mutex<()>>, payload: Value) -> Result<(), String> {
    let mut line = serde_json::to_string(&payload).map_err(|error| error.to_string())?;
    line.push('\n');
    if let Ok(_guard) = lock.lock() {
        let mut stream = writer;
        stream
            .write_all(line.as_bytes())
            .map_err(|error| error.to_string())?;
        let _ = stream.flush();
    }
    Ok(())
}

pub fn print_status() -> Result<(), String> {
    let Some(info) = read_port_file() else {
        println!("browserd daemon: not running");
        return Ok(());
    };
    let client = Client::connect(info)?;
    let status = client.request_admin("status", json!({}))?;
    let mut text = String::new();
    text.push_str(&format!(
        "daemon  pid {}  engine {}\n",
        client.daemon_pid,
        client
            .info()
            .pointer("/engine/resolved")
            .and_then(|value| value.as_str())
            .unwrap_or("?")
    ));
    if let Some(browser) = status.get("browser") {
        if !browser.is_null() {
            text.push_str(&format!(
                "chrome  {} ({})  engine pid {}\n",
                browser.get("version").and_then(|value| value.as_str()).unwrap_or("?"),
                browser.get("channel").and_then(|value| value.as_str()).unwrap_or("?"),
                status.get("pid").and_then(|value| value.as_u64()).unwrap_or(0)
            ));
        }
    }
    if let Some(leases) = status.get("leases").and_then(|value| value.as_array()) {
        text.push_str(&format!("leases  {}\n", leases.len()));
        for lease in leases {
            let raw = lease.get("name").and_then(|value| value.as_str()).unwrap_or("?");
            let (client, name) = match raw.split_once('#') {
                Some((client, name)) => (client, name),
                None => ("", raw),
            };
            text.push_str(&format!(
                "  {:<10} client={:<8} {:<11} pages={} console={} net={} url={}\n",
                name,
                client,
                lease.get("state").and_then(|value| value.as_str()).unwrap_or("active"),
                lease.get("pages").and_then(|value| value.as_u64()).unwrap_or(0),
                lease.get("console").and_then(|value| value.as_u64()).unwrap_or(0),
                lease.get("network").and_then(|value| value.as_u64()).unwrap_or(0),
                lease.get("url").and_then(|value| value.as_str()).unwrap_or("")
            ));
        }
    }
    print!("{}", text);
    Ok(())
}

pub fn stop_daemon() -> Result<(), String> {
    let Some(info) = read_port_file() else {
        println!("browserd daemon: not running");
        return Ok(());
    };
    let client = Client::connect(info)?;
    let _ = client.shutdown();
    println!("browserd daemon: stopped");
    Ok(())
}
