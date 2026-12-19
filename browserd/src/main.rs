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

/// When a client spawns the stdio shim, Windows may allocate a console window for it.
/// Hide that window — but leave the console alone when a human runs `browserd mcp` in a terminal.
#[cfg(windows)]
fn hide_own_console_if_piped() {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetConsoleWindow() -> *mut c_void;
        fn GetStdHandle(handle: u32) -> *mut c_void;
        fn GetFileType(handle: *mut c_void) -> u32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn ShowWindow(hwnd: *mut c_void, command: i32) -> i32;
    }
    unsafe {
        let stdin_handle = GetStdHandle(0xFFFF_FFF6); // STD_INPUT_HANDLE
        if GetFileType(stdin_handle) == 2 {
            // FILE_TYPE_CHAR: stdin is a terminal, do not hide it.
            return;
        }
        let window = GetConsoleWindow();
        if !window.is_null() {
            ShowWindow(window, 0); // SW_HIDE
        }
    }
}

#[cfg(not(windows))]
fn hide_own_console_if_piped() {}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("mcp");
    match cmd {
        "mcp" | "--stdio" => {
            hide_own_console_if_piped();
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
