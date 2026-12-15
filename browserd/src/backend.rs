use serde_json::Value;

use crate::daemon::Client;
use crate::engine::Engine;

pub enum Backend {
    Daemon(Client),
    Local(Engine),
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
            Ok(client) => Ok(Backend::Daemon(client)),
            Err(error) => {
                eprintln!("[browserd] daemon unavailable ({}); starting in-process engine", error);
                Ok(Backend::Local(Engine::start()?))
            }
        }
    }

    pub fn request(&self, op: &str, lease: &str, args: Value) -> Result<Value, String> {
        match self {
            Backend::Daemon(client) => client.request(op, lease, args),
            Backend::Local(engine) => engine.request(op, lease, args),
        }
    }

    pub fn info(&self) -> Value {
        match self {
            Backend::Daemon(client) => client.info().clone(),
            Backend::Local(engine) => engine.info().clone(),
        }
    }

    pub fn is_daemon(&self) -> bool {
        matches!(self, Backend::Daemon(_))
    }
}
