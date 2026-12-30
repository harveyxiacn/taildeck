#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use url::Url;

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TailDeckConfigFile {
    #[serde(default = "default_port")]
    port: u16,
    #[serde(default)]
    access_token: String,
}

fn default_port() -> u16 {
    4390
}

struct DaemonState {
    child: Mutex<Option<Child>>,
    port: Mutex<u16>,
}

fn config_file_path() -> Option<PathBuf> {
    if let Ok(dir) = env::var("TAILDECK_CONFIG_DIR") {
        return Some(PathBuf::from(dir).join("config.json"));
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = env::var("APPDATA") {
            return Some(PathBuf::from(appdata).join("taildeck").join("config.json"));
        }
        if let Ok(profile) = env::var("USERPROFILE") {
            return Some(
                PathBuf::from(profile)
                    .join("AppData")
                    .join("Roaming")
                    .join("taildeck")
                    .join("config.json"),
            );
        }
        None
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
            if !xdg.is_empty() {
                return Some(PathBuf::from(xdg).join("taildeck").join("config.json"));
            }
        }
        env::var("HOME")
            .ok()
            .map(|h| PathBuf::from(h).join(".config").join("taildeck").join("config.json"))
    }
}

fn read_config() -> TailDeckConfigFile {
    if let Some(path) = config_file_path() {
        if let Ok(text) = fs::read_to_string(&path) {
            if let Ok(parsed) = serde_json::from_str::<TailDeckConfigFile>(&text) {
                return parsed;
            }
        }
    }
    TailDeckConfigFile {
        port: default_port(),
        access_token: String::new(),
    }
}

fn http_get_local(port: u16, req_path: &str, bearer: Option<&str>) -> Option<String> {
    let addr: SocketAddr = format!("127.0.0.1:{}", port).parse().ok()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(450)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));

    let auth_line = match bearer {
        Some(t) if !t.is_empty() => format!("Authorization: Bearer {}\r\n", t),
        _ => String::new(),
    };
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n{}Connection: close\r\n\r\n",
        req_path, port, auth_line
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    if response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200") {
        if let Some(idx) = response.find("\r\n\r\n") {
            return Some(response[idx + 4..].to_string());
        }
    }
    None
}

fn is_daemon_healthy(port: u16) -> bool {
    http_get_local(port, "/api/health", None).is_some()
}

fn find_node_binary() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        candidates.push(PathBuf::from("C:\\Program Files\\nodejs\\node.exe"));
        candidates.push(PathBuf::from("C:\\Program Files (x86)\\nodejs\\node.exe"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin/node"));
        candidates.push(PathBuf::from("/usr/local/bin/node"));
        candidates.push(PathBuf::from("/usr/bin/node"));
        if let Ok(home) = env::var("HOME") {
            candidates.push(PathBuf::from(&home).join(".local/bin/node"));
            candidates.push(PathBuf::from(&home).join(".volta/bin/node"));
        }
    }
    if let Ok(path_var) = env::var("PATH") {
        let bin_name = if cfg!(target_os = "windows") { "node.exe" } else { "node" };
        for dir in env::split_paths(&path_var) {
            candidates.push(dir.join(bin_name));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn find_server_cli_entry(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(override_path) = env::var("TAILDECK_SERVER_ENTRY") {
        let p = PathBuf::from(override_path);
        if p.is_file() {
            return Some(p);
        }
    }

    // 1. Resource directory inside bundled app (if bundled)
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir.join("server").join("dist").join("cli.js");
        if bundled.is_file() {
            return Some(bundled);
        }
    }

    // 2. Installed CLI symlink (~/.local/bin/taildeck)
    #[cfg(not(target_os = "windows"))]
    if let Ok(home) = env::var("HOME") {
        let local_link = PathBuf::from(&home).join(".local/bin/taildeck");
        if let Ok(canonical) = fs::canonicalize(&local_link) {
            if canonical.is_file() {
                return Some(canonical);
            }
        }
        let proj = PathBuf::from(&home).join("Projects/taildeck/server/dist/cli.js");
        if proj.is_file() {
            return Some(proj);
        }
    }

    #[cfg(target_os = "windows")]
    if let Ok(profile) = env::var("USERPROFILE") {
        let proj = PathBuf::from(&profile).join("Projects\\taildeck\\server\\dist\\cli.js");
        if proj.is_file() {
            return Some(proj);
        }
    }

    // 3. Relative to executable (dev / workspace runs)
    if let Ok(exe) = env::current_exe() {
        let mut dir: Option<&Path> = exe.parent();
        for _ in 0..6 {
            if let Some(d) = dir {
                let candidate = d.join("server").join("dist").join("cli.js");
                if candidate.is_file() {
                    return Some(candidate);
                }
                dir = d.parent();
            }
        }
    }

    None
}

fn ensure_daemon_running(app: &AppHandle, port: u16) -> Option<Child> {
    if is_daemon_healthy(port) {
        return None;
    }

    let node_bin = find_node_binary()?;
    let cli_entry = find_server_cli_entry(app)?;

    let mut cmd = Command::new(&node_bin);
    cmd.arg(&cli_entry)
        .arg("start")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // Ensure macOS GUI apps (which inherit a minimal PATH) can locate ~/.local/bin, Homebrew, etc.
    #[cfg(not(target_os = "windows"))]
    if let Ok(home) = env::var("HOME") {
        let base_path = env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin:/usr/sbin:/sbin".to_string());
        let rich_path = format!(
            "{}/.local/bin:/opt/homebrew/bin:/usr/local/bin:{}",
            home, base_path
        );
        cmd.env("PATH", rich_path);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd.spawn().ok()?;

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if is_daemon_healthy(port) {
            return Some(child);
        }
        thread::sleep(Duration::from_millis(200));
    }
    Some(child)
}

fn local_workbench_url() -> String {
    let cfg = read_config();
    if cfg.access_token.is_empty() {
        format!("http://127.0.0.1:{}/", cfg.port)
    } else {
        format!("http://127.0.0.1:{}/?token={}", cfg.port, cfg.access_token)
    }
}

fn fetch_tailscale_url() -> Option<String> {
    let cfg = read_config();
    let body = http_get_local(cfg.port, "/api/bootstrap", Some(&cfg.access_token))?;
    let val: serde_json::Value = serde_json::from_str(&body).ok()?;
    val.get("tailscaleUrl")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn copy_to_clipboard(text: &str) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(mut child) = Command::new("pbcopy").stdin(Stdio::piped()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(mut child) = Command::new("clip").stdin(Stdio::piped()).spawn() {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }
    #[cfg(target_os = "linux")]
    {
        for (bin, args) in [("wl-copy", vec![]), ("xclip", vec!["-selection", "clipboard"])] {
            if let Ok(mut child) = Command::new(bin).args(&args).stdin(Stdio::piped()).spawn() {
                if let Some(mut stdin) = child.stdin.take() {
                    let _ = stdin.write_all(text.as_bytes());
                }
                let _ = child.wait();
                break;
            }
        }
    }
}

fn open_in_browser(url: &str) {
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("cmd").args(["/C", "start", "", url]).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn stop_owned_daemon(app: &AppHandle) {
    if let Some(state) = app.try_state::<DaemonState>() {
        if let Ok(mut guard) = state.child.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let cfg = read_config();
            let handle = app.handle().clone();
            let owned_child = ensure_daemon_running(&handle, cfg.port);

            app.manage(DaemonState {
                child: Mutex::new(owned_child),
                port: Mutex::new(cfg.port),
            });

            // Build native system tray / macOS menu bar icon
            let open_item = MenuItem::with_id(app, "open", "打开 TailDeck 主窗口", true, None::<&str>)?;
            let copy_ts_item =
                MenuItem::with_id(app, "copy_ts", "复制 Tailscale 手机直连链接", true, None::<&str>)?;
            let browser_item =
                MenuItem::with_id(app, "browser", "在默认浏览器打开", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 TailDeck", true, None::<&str>)?;

            let menu = Menu::with_items(app, &[&open_item, &copy_ts_item, &browser_item, &sep, &quit_item])?;
            let tray_icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;

            TrayIconBuilder::with_id("taildeck-tray")
                .icon(tray_icon)
                .tooltip("TailDeck · Remote Agent Workbench")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "copy_ts" => {
                        let url = fetch_tailscale_url().unwrap_or_else(local_workbench_url);
                        copy_to_clipboard(&url);
                    }
                    "browser" => {
                        open_in_browser(&local_workbench_url());
                    }
                    "quit" => {
                        stop_owned_daemon(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            // Navigate main webview directly to authenticated local control plane
            if let Some(win) = app.get_webview_window("main") {
                let target = local_workbench_url();
                if let Ok(parsed) = Url::parse(&target) {
                    let _ = win.navigate(parsed);
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Keep daemon, Mutagen sync, and Tailscale mobile access alive in background
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building TailDeck desktop application");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = event {
            show_main_window(app_handle);
        }
        if let RunEvent::ExitRequested { .. } | RunEvent::Exit = event {
            stop_owned_daemon(app_handle);
        }
    });
}
