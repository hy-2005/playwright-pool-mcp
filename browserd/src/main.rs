// browserd — MCP browser engine with lease isolation.
//
// Process model:
//   MCP client --stdio--> browserd (Rust) --stdio NDJSON--> engine (node + playwright-core) --> Chrome
//
// One engine process, one Chrome, one BrowserContext per lease.

mod backend;
mod daemon;
mod engine;
mod mcp;
mod tools;

use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("mcp");
    match cmd {
        "mcp" | "--stdio" => {
            if let Err(e) = mcp::run() {
                eprintln!("[browserd] fatal: {}", e);
                std::process::exit(1);
            }
        }
        "version" | "--version" | "-V" => println!("browserd {}", env!("CARGO_PKG_VERSION")),
        "--daemon" => {
            if let Err(error) = daemon::run_daemon() {
                eprintln!("[browserd] daemon fatal: {}", error);
                std::process::exit(1);
            }
        }
        "status" => {
            let as_json = args.iter().any(|value| value == "--json");
            if let Err(error) = daemon::print_status(as_json) {
                eprintln!("status failed: {}", error);
                std::process::exit(1);
            }
        }
        "stop" => {
            if let Err(error) = daemon::stop_daemon() {
                eprintln!("stop failed: {}", error);
                std::process::exit(1);
            }
        }
        "engine" => match engine::ensure_engine_file() {
            Ok(p) => println!("{}", p.display()),
            Err(e) => {
                eprintln!("engine extract failed: {}", e);
                std::process::exit(1);
            }
        },
        "doctor" => doctor(),
        other => {
            eprintln!("unknown command: {} (mcp | status | stop | version | engine | doctor)", other);
            std::process::exit(2);
        }
    }
}

fn doctor() {
    println!("browserd {}", env!("CARGO_PKG_VERSION"));
    match engine::ensure_engine_file() {
        Ok(p) => println!("engine: {} ({} bytes)", p.display(), std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0)),
        Err(e) => println!("engine: ERROR {}", e),
    }
    let node = std::env::var("BROWSERD_NODE").unwrap_or_else(|_| "node".to_string());
    println!("node: {}", node);
    println!("lease default: {}", std::env::var("BROWSERD_LEASE").unwrap_or_else(|_| "main".to_string()));
    println!("strict: {}", std::env::var("BROWSERD_STRICT").unwrap_or_else(|_| "0".to_string()));
    println!("playwright search paths:");
    for p in engine::candidate_playwright_dirs() {
        let exists = PathBuf::from(&p).join("playwright-core").exists();
        println!("  [{}] {}", if exists { "x" } else { " " }, p);
    }
}
