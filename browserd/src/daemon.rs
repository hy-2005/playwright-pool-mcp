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

pub fn lock_path() -> Result<PathBuf, String> {
    Ok(crate::engine::state_dir()?.join("daemon.lock"))
}

/// Take the single-instance lock. Returns false when another live daemon already serves.
fn acquire_daemon_lock() -> Result<bool, String> {
    let path = lock_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    for _ in 0..40 {
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                let _ = write!(file, "{}", std::process::id());
                return Ok(true);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Some(info) = read_port_file() {
                    if Client::connect(info).is_ok() {
                        return Ok(false);
                    }
                }
                let young = std::fs::metadata(&path)
                    .ok()
                    .and_then(|meta| meta.modified().ok())
                    .and_then(|time| time.elapsed().ok())
                    .map(|elapsed| elapsed.as_secs() < 10)
                    .unwrap_or(false);
                if !young {
                    let _ = std::fs::remove_file(&path);
                    continue;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            Err(error) => return Err(format!("daemon lock failed: {}", error)),
        }
    }
    Ok(false)
}

fn is_engine_dead(message: &str) -> bool {
    message.contains("engine process exited")
        || message.contains("engine reader stopped")
        || message.contains("engine write failed")
        || message.contains("engine stdin poisoned")
}

/// Restartable engine handle: a dead engine process is replaced on the next request.
struct EngineHolder {
    current: Mutex<Arc<Engine>>,
    restarts: AtomicU64,
    stopped: std::sync::atomic::AtomicBool,
}

impl EngineHolder {
    fn start() -> Result<EngineHolder, String> {
        Ok(EngineHolder {
            current: Mutex::new(Arc::new(Engine::start()?)),
            restarts: AtomicU64::new(0),
            stopped: std::sync::atomic::AtomicBool::new(false),
        })
    }

    fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Relaxed)
    }

    /// Stop the node engine (and its Chrome) after a long idle period; the daemon stays
    /// resident and the engine is restarted transparently on the next request.
    fn stop_for_idle(&self) {
        if self.stopped.load(Ordering::Relaxed) {
            return;
        }
        self.stopped.store(true, Ordering::Relaxed);
        if let Ok(guard) = self.current.lock() {
            let _ = guard.request("shutdown", "", json!({}));
        }
        eprintln!("[daemon] engine stopped after idle; daemon stays resident");
    }

    fn info(&self) -> Value {
        self.current
            .lock()
            .map(|guard| guard.info().clone())
            .unwrap_or(Value::Null)
    }

    fn restarts(&self) -> u64 {
        self.restarts.load(Ordering::Relaxed)
    }

    fn request(&self, op: &str, lease: &str, args: Value) -> DaemonResult {
        if self.stopped.swap(false, Ordering::Relaxed) {
            let fresh = Arc::new(Engine::start()?);
            if let Ok(mut guard) = self.current.lock() {
                *guard = fresh.clone();
            }
            self.restarts.fetch_add(1, Ordering::Relaxed);
            return fresh.request(op, lease, args);
        }
        let engine = match self.current.lock() {
            Ok(guard) => guard.clone(),
            Err(_) => return Err("engine holder poisoned".to_string()),
        };
        match engine.request(op, lease, args.clone()) {
            Err(message) if is_engine_dead(&message) => {
                eprintln!("[daemon] engine died ({}), restarting", message);
                let fresh = Arc::new(Engine::start()?);
                if let Ok(mut guard) = self.current.lock() {
                    *guard = fresh.clone();
                }
                self.restarts.fetch_add(1, Ordering::Relaxed);
                fresh.request(op, lease, args)
            }
            other => other,
        }
    }
}

struct OpStat {
    count: u64,
    total_ms: f64,
    max_ms: f64,
    samples: Vec<u64>,
}

struct Stats {
    started: Instant,
    requests: u64,
    ops: HashMap<String, OpStat>,
}

fn percentile(sorted: &[u64], fraction: f64) -> u64 {
    if sorted.is_empty() {
        return 0;
    }
    let index = ((sorted.len() as f64 - 1.0) * fraction).round() as usize;
    sorted[index.min(sorted.len() - 1)]
}

impl Stats {
    fn new() -> Stats {
        Stats {
            started: Instant::now(),
            requests: 0,
            ops: HashMap::new(),
        }
    }

    fn record(&mut self, op: &str, elapsed_ms: u64) {
        self.requests += 1;
        let stat = self.ops.entry(op.to_string()).or_insert(OpStat {
            count: 0,
            total_ms: 0.0,
            max_ms: 0.0,
            samples: Vec::new(),
        });
        stat.count += 1;
        stat.total_ms += elapsed_ms as f64;
        if elapsed_ms as f64 > stat.max_ms {
            stat.max_ms = elapsed_ms as f64;
        }
        if stat.samples.len() >= 256 {
            stat.samples.remove(0);
        }
        stat.samples.push(elapsed_ms);
    }

    fn snapshot(&self) -> Value {
        let mut ops = serde_json::Map::new();
        let mut names: Vec<&String> = self.ops.keys().collect();
        names.sort();
        for name in names {
            let stat = &self.ops[name];
            let mut samples = stat.samples.clone();
            samples.sort_unstable();
            ops.insert(
                name.clone(),
                json!({
                    "count": stat.count,
                    "avgMs": (stat.total_ms / stat.count as f64).round() as u64,
                    "p50Ms": percentile(&samples, 0.50),
                    "p95Ms": percentile(&samples, 0.95),
                    "maxMs": stat.max_ms.round() as u64
                }),
            );
        }
        json!({
            "uptimeMs": self.started.elapsed().as_millis() as u64,
            "requests": self.requests,
            "ops": ops
        })
    }
}

fn max_leases() -> usize {
    std::env::var("BROWSERD_MAX_LEASES")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0)
}

fn short_lease(prefixed: &str) -> String {
    match prefixed.split_once('#') {
        Some((client, lease)) => format!("{}#{}", &client[..client.len().min(8)], lease),
        None => prefixed.to_string(),
    }
}

/// When BROWSERD_MAX_LEASES is set and all slots are taken, hibernate the least recently
/// used lease (only if it has been idle for a couple of seconds) to make room.
fn enforce_lease_cap(
    engine: &EngineHolder,
    activity: &Mutex<HashMap<String, Instant>>,
    current: &str,
) -> Result<Option<String>, String> {
    let max = max_leases();
    if max == 0 {
        return Ok(None);
    }
    let listing = engine.request("lease.list", "", json!({}))?;
    let leases = listing.get("leases").and_then(|value| value.as_array()).cloned().unwrap_or_default();
    let active: Vec<Value> = leases
        .into_iter()
        .filter(|item| item.get("state").and_then(|value| value.as_str()).unwrap_or("active") != "hibernated")
        .collect();
    if active.len() < max {
        return Ok(None);
    }
    let map = activity.lock().map_err(|_| "activity poisoned".to_string())?;
    let mut candidate: Option<(String, Instant)> = None;
    for item in &active {
        let Some(name) = item.get("name").and_then(|value| value.as_str()) else { continue };
        if name == current {
            continue;
        }
        let last = map
            .get(name)
            .cloned()
            .unwrap_or_else(|| Instant::now() - Duration::from_secs(3600));
        if candidate.as_ref().map(|(_, time)| last < *time).unwrap_or(true) {
            candidate = Some((name.to_string(), last));
        }
    }
    drop(map);
    if let Some((name, last)) = candidate {
        if last.elapsed() < Duration::from_secs(2) {
            return Err(format!(
                "lease limit reached ({} active, max {}); all leases are busy. Close one with browser_lease close, or raise BROWSERD_MAX_LEASES.",
                active.len(),
                max
            ));
        }
        let _ = engine.request("lease.hibernate", &name, json!({}));
        return Ok(Some(name));
    }
    Err(format!(
        "lease limit reached ({} active, max {}). Close one with browser_lease close, or raise BROWSERD_MAX_LEASES.",
        active.len(),
        max
    ))
}

/// Spawn the daemon detached from the calling console / process group so it outlives
/// the shim that happened to start it.
fn spawn_daemon(exe: &std::path::Path) -> Result<(), String> {
    let build = |flags: u32| -> std::io::Result<std::process::Child> {
        let mut command = std::process::Command::new(exe);
        command.arg("--daemon");
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(flags);
        }
        #[cfg(not(windows))]
        {
            let _ = flags;
        }
        command.spawn()
    };
    #[cfg(windows)]
    {
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        match build(CREATE_BREAKAWAY_FROM_JOB | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP) {
            Ok(_) => Ok(()),
            Err(_) => build(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
                .map(|_| ())
                .map_err(|error| format!("spawn daemon failed: {}", error)),
        }
    }
    #[cfg(not(windows))]
    {
        build(0).map(|_| ()).map_err(|error| format!("spawn daemon failed: {}", error))
    }
}

pub fn ensure_daemon() -> Result<Client, String> {
    if let Some(info) = read_port_file() {
        if let Ok(client) = Client::connect(info) {
            return Ok(client);
        }
    }
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    spawn_daemon(&exe)?;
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
    if !acquire_daemon_lock()? {
        eprintln!("[daemon] another daemon is already running");
        return Ok(());
    }
    let engine = Arc::new(EngineHolder::start()?);
    eprintln!("[daemon] engine ready: {}", engine.info());
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| format!("bind failed: {}", error))?;
    let port = listener.local_addr().map_err(|error| error.to_string())?.port();
    let token = random_hex(32);
    let path = port_file()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).ok();
    }
    let info = json!({ "pid": std::process::id(), "port": port, "token": token, "startedAt": now_ms() });
    let tmp_path = path.with_extension("json.tmp");
    std::fs::write(&tmp_path, serde_json::to_string(&info).map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    std::fs::rename(&tmp_path, &path).map_err(|error| error.to_string())?;
    eprintln!("[daemon] listening on 127.0.0.1:{} (token stored at {})", port, path.display());

    let connections = Arc::new(AtomicUsize::new(0));
    let last_client = Arc::new(Mutex::new(Instant::now()));
    let stats = Arc::new(Mutex::new(Stats::new()));
    let activity: Arc<Mutex<HashMap<String, Instant>>> = Arc::new(Mutex::new(HashMap::new()));
    {
        let connections = connections.clone();
        let last_client = last_client.clone();
        let path = path.clone();
        let idle_engine = engine.clone();
        let idle_activity = activity.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(10));
            let idle_limit = std::env::var("BROWSERD_DAEMON_IDLE_MS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .map(Duration::from_millis)
                .unwrap_or_else(|| Duration::from_secs(900));
            let engine_idle_limit = std::env::var("BROWSERD_ENGINE_IDLE_MS")
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .map(Duration::from_millis)
                .unwrap_or_else(|| Duration::from_secs(300));
            let idle = last_client.lock().map(|instant| instant.elapsed()).unwrap_or_default();
            if connections.load(Ordering::Relaxed) == 0 && idle > idle_limit {
                eprintln!("[daemon] no clients for {:?}, exiting", idle);
                let _ = idle_engine.request("shutdown", "", json!({}));
                std::thread::sleep(Duration::from_millis(400));
                let _ = std::fs::remove_file(&path);
                if let Ok(lock) = lock_path() {
                    let _ = std::fs::remove_file(lock);
                }
                std::process::exit(0);
            }
            // Even with shims connected, a browser-less session should not pin the 110MB
            // node engine: when no lease is known for 5 minutes, stop it (restart on demand).
            if idle > engine_idle_limit
                && !idle_engine.is_stopped()
                && idle_activity.lock().map(|map| map.is_empty()).unwrap_or(false)
            {
                idle_engine.stop_for_idle();
            }
        });
    }

    for stream in listener.incoming() {
        let Ok(stream) = stream else { continue };
        let engine = engine.clone();
        let connections = connections.clone();
        let last_client = last_client.clone();
        let token = token.clone();
        let stats = stats.clone();
        let activity = activity.clone();
        std::thread::spawn(move || {
            let _ = handle_connection(stream, engine, connections, last_client, token, stats, activity);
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
    engine: Arc<EngineHolder>,
    connections: Arc<AtomicUsize>,
    last_client: Arc<Mutex<Instant>>,
    token: String,
    stats: Arc<Mutex<Stats>>,
    activity: Arc<Mutex<HashMap<String, Instant>>>,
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
            if let Ok(lock) = lock_path() {
                let _ = std::fs::remove_file(lock);
            }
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
        let stats = stats.clone();
        let activity = activity.clone();
        std::thread::spawn(move || {
            let prefixed = format!("{}#{}", state.id, lease);
            let started = Instant::now();
            let restarts_before = engine.restarts();
            let mut evicted: Option<String> = None;
            if !admin && !lease.is_empty() {
                let known = activity.lock().map(|map| map.contains_key(&prefixed)).unwrap_or(false);
                if !known {
                    match enforce_lease_cap(&engine, &activity, &prefixed) {
                        Ok(candidate) => evicted = candidate,
                        Err(message) => {
                            let payload = json!({ "id": id, "ok": false, "error": { "code": "lease_limit", "message": message } });
                            let _ = write_line(&writer, &write_lock, payload);
                            return;
                        }
                    }
                }
                if let Ok(mut map) = activity.lock() {
                    map.insert(prefixed.clone(), Instant::now());
                }
            }
            let outcome = engine.request(&op, &prefixed, args);
            let lease_closed = op == "lease.close" && outcome.is_ok();
            let elapsed_ms = started.elapsed().as_millis() as u64;
            if let Ok(mut record) = stats.lock() {
                record.record(&op, elapsed_ms);
            }
            let payload = match outcome {
                Ok(mut data) => {
                    let prefix = format!("{}#", state.id);
                    if !admin {
                        strip_client_prefix(&mut data, &prefix);
                    }
                    if let Some(name) = evicted {
                        if let Some(obj) = data.as_object_mut() {
                            obj.insert("evicted".to_string(), json!(short_lease(&name)));
                        }
                    }
                    if engine.restarts() != restarts_before {
                        if let Some(obj) = data.as_object_mut() {
                            obj.insert(
                                "notice".to_string(),
                                json!("engine restarted after a crash; lease state was reset"),
                            );
                        }
                    }
                    if op == "status" && admin {
                        if let Some(obj) = data.as_object_mut() {
                            obj.insert(
                                "stats".to_string(),
                                stats.lock().map(|record| record.snapshot()).unwrap_or(Value::Null),
                            );
                            obj.insert("maxLeases".to_string(), json!(max_leases()));
                        }
                    }
                    json!({ "id": id, "ok": true, "data": data })
                }
                Err(message) => json!({ "id": id, "ok": false, "error": { "code": "engine_error", "message": message } }),
            };
            if let Ok(mut map) = activity.lock() {
                if lease_closed {
                    map.remove(&prefixed);
                } else {
                    map.insert(prefixed, Instant::now());
                }
            }
            let _ = write_line(&writer, &write_lock, payload);
        });
    }
    connections.fetch_sub(1, Ordering::Relaxed);
    let prefix = format!("{}#", state.id);
    let leases = state.leases.lock().map(|list| list.clone()).unwrap_or_default();
    for lease in leases {
        let _ = engine.request("lease.close", &format!("{}{}", prefix, lease), json!({}));
    }
    if let Ok(mut map) = activity.lock() {
        map.retain(|key, _| !key.starts_with(&prefix));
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

pub fn print_status(as_json: bool) -> Result<(), String> {
    let Some(info) = read_port_file() else {
        if as_json {
            println!("{{\"running\":false}}");
        } else {
            println!("browserd daemon: not running");
        }
        return Ok(());
    };
    let client = Client::connect(info)?;
    let status = client.request_admin("status", json!({}))?;
    if as_json {
        println!("{}", serde_json::to_string_pretty(&status).unwrap_or_else(|_| "{}".to_string()));
        return Ok(());
    }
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
    if let Some(max) = status.get("maxLeases").and_then(|value| value.as_u64()) {
        if max > 0 {
            text.push_str(&format!("limit   maxLeases={}\n", max));
        }
    }
    if let Some(stats) = status.get("stats") {
        let uptime_s = stats.get("uptimeMs").and_then(|value| value.as_u64()).unwrap_or(0) / 1000;
        text.push_str(&format!(
            "stats   requests={} uptime={}h{}m\n",
            stats.get("requests").and_then(|value| value.as_u64()).unwrap_or(0),
            uptime_s / 3600,
            (uptime_s % 3600) / 60
        ));
        if let Some(ops) = stats.get("ops").and_then(|value| value.as_object()) {
            let mut rows: Vec<(String, u64, u64, u64, u64, u64)> = Vec::new();
            for (name, value) in ops {
                rows.push((
                    name.clone(),
                    value.get("count").and_then(|v| v.as_u64()).unwrap_or(0),
                    value.get("p50Ms").and_then(|v| v.as_u64()).unwrap_or(0),
                    value.get("p95Ms").and_then(|v| v.as_u64()).unwrap_or(0),
                    value.get("maxMs").and_then(|v| v.as_u64()).unwrap_or(0),
                    value.get("avgMs").and_then(|v| v.as_u64()).unwrap_or(0),
                ));
            }
            rows.sort_by(|a, b| b.1.cmp(&a.1));
            for (name, count, p50, p95, max, avg) in rows {
                text.push_str(&format!(
                    "  {:<12} n={:<5} p50={:<6} p95={:<6} max={:<6} avg={} ms\n",
                    name, count, p50, p95, max, avg
                ));
            }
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
