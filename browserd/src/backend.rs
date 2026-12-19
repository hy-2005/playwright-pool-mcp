use std::sync::Mutex;

use serde_json::{json, Value};

use crate::daemon::Client;
use crate::engine::Engine;

pub enum Backend {
    Daemon(Mutex<Client>),
    Local(Engine),
}

fn is_connection_error(message: &str) -> bool {
    message.contains("daemon connection closed")
        || message.contains("write to daemon failed")
        || message.contains("daemon stream poisoned")
}

impl Backend {
    pub fn start() -> Result<Backend, String> {
        let no_daemon = std::env::var("BROWSERD_NO_DAEMON")
            .map(|value| value == "1" || value.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        if no_daemon {
            return Ok(Backend::Local(Engine::start()?));
        }
        match crate::daemon::ensure_daemon() {
            Ok(client) => Ok(Backend::Daemon(Mutex::new(client))),
            Err(error) => {
                eprintln!("[browserd] daemon unavailable ({}); starting in-process engine", error);
                Ok(Backend::Local(Engine::start()?))
            }
        }
    }

    pub fn request(&self, op: &str, lease: &str, args: Value) -> Result<Value, String> {
        match self {
            Backend::Daemon(client) => {
                let mut guard = client.lock().map_err(|_| "daemon client poisoned".to_string())?;
                match guard.request(op, lease, args.clone()) {
                    Err(error) if is_connection_error(&error) => {
                        eprintln!("[browserd] daemon connection lost ({}), reconnecting", error);
                        match crate::daemon::ensure_daemon() {
                            Ok(fresh) => {
                                let retry = fresh.request(op, lease, args);
                                *guard = fresh;
                                retry.map(|mut value| {
                                    if let Some(object) = value.as_object_mut() {
                                        object.insert(
                                            "notice".to_string(),
                                            json!("daemon restarted; the previous browser state was reset"),
                                        );
                                    }
                                    value
                                })
                            }
                            Err(reconnect_error) => Err(format!(
                                "daemon connection lost ({}) and reconnect failed: {}",
                                error, reconnect_error
                            )),
                        }
                    }
                    other => other,
                }
            }
            Backend::Local(engine) => engine.request(op, lease, args),
        }
    }

    pub fn info(&self) -> Value {
        match self {
            Backend::Daemon(client) => client
                .lock()
                .map(|guard| guard.info().clone())
                .unwrap_or(Value::Null),
            Backend::Local(engine) => engine.info().clone(),
        }
    }

    pub fn is_daemon(&self) -> bool {
        matches!(self, Backend::Daemon(_))
    }
}
