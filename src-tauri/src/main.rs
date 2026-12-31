use std::{
    env,
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    net::IpAddr,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri::{
    ipc::CapabilityBuilder, path::BaseDirectory, webview::{DownloadEvent, NewWindowResponse}, Manager, RunEvent, Url, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};

#[derive(Deserialize)]
struct Endpoint {
    port: u16,
    secret: String,
    theme: Option<tauri::Theme>,
}

struct Service {
    child: Mutex<Child>,
    active: Arc<AtomicBool>,
    confirming_close: AtomicBool,
    window_state: PathBuf,
}

#[derive(Deserialize, Serialize)]
struct WindowGeometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

fn save_window(app: &tauri::AppHandle) {
    let Some(service) = app.try_state::<Service>() else { return };
    let Some(window) = app.get_webview_window("main") else { return };
    let (Ok(position), Ok(size), Ok(maximized)) = (window.outer_position(), window.inner_size(), window.is_maximized())
        else { return };
    if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) { return }
    if maximized {
        if let Some(mut geometry) = fs::read(&service.window_state).ok()
            .and_then(|data| serde_json::from_slice::<WindowGeometry>(&data).ok()) {
            geometry.maximized = true;
            if let Ok(data) = serde_json::to_vec(&geometry) { let _ = fs::write(&service.window_state, data); }
            return;
        }
    }
    let geometry = WindowGeometry { x: position.x, y: position.y, width: size.width, height: size.height, maximized };
    if let Some(parent) = service.window_state.parent() {
        if fs::create_dir_all(parent).is_err() { return }
    }
    if let Ok(data) = serde_json::to_vec(&geometry) { let _ = fs::write(&service.window_state, data); }
}


impl Service {
    fn stop(&self) {
        let mut child = self.child.lock().unwrap_or_else(|error| error.into_inner());
        drop(child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(25)),
                Err(_) => break,
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.stop();
    }
}

fn is_codex_thread_link(url: &Url) -> bool {
    url.scheme() == "codex"
        && url.host_str() == Some("threads")
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path().strip_prefix('/').is_some_and(|id| {
            id.len() == 36
                && id.bytes().enumerate().all(|(index, byte)| match index {
                    8 | 13 | 18 | 23 => byte == b'-',
                    _ => byte.is_ascii_hexdigit(),
                })
        })
}

fn is_external_browser_link(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|host| {
            let normalized = host.trim_end_matches('.');
            normalized != "localhost"
                && !normalized.ends_with(".localhost")
                && !normalized
                    .trim_matches(['[', ']'])
                    .parse::<IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
        })
}

fn open_external_link(url: &Url) {
    if is_codex_thread_link(url) || is_external_browser_link(url) {
        let _ = Command::new("/usr/bin/open").arg(url.as_str()).spawn();
    }
}

#[test]
fn allows_only_codex_thread_links() {
    let thread = "codex://threads/01912345-1234-7890-8123-456789abcdef";
    assert!(is_codex_thread_link(&thread.parse().unwrap()));
    for url in ["codex://threads/new", "codex://settings", &format!("{thread}?prompt=hello")] {
        assert!(!is_codex_thread_link(&url.parse().unwrap()));
    }
}

#[test]
fn allows_only_external_http_links() {
    assert!(is_external_browser_link(
        &"https://auth.openai.com/oauth/authorize?state=test".parse().unwrap()
    ));
    assert!(is_external_browser_link(&"http://example.com/docs".parse().unwrap()));
    for url in [
        "http://127.0.0.1:1455/auth/callback",
        "http://localhost:4173/",
        "http://sub.localhost/",
        "http://[::1]:8080/",
        "http://0.0.0.0:8080/",
        "https://user:pass@example.com/",
        "file:///etc/passwd",
        "javascript:alert(1)",
    ] {
        assert!(!is_external_browser_link(&url.parse().unwrap()), "should reject {url}");
    }
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let executable = env::current_exe()?;
    let node = executable.with_file_name("node");
    let script = app.path().resolve("service.cjs", BaseDirectory::Resource)?;
    let web = app.path().resolve("web", BaseDirectory::Resource)?;
    let log_dir = app.path().app_log_dir()?;
    fs::create_dir_all(&log_dir)?;
    let log = File::create(log_dir.join("desktop-service.log"))?;
    let mut child = Command::new(node)
        .arg(script)
        .arg(web)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log))
        .spawn()?;
    let stdout = child.stdout.take().ok_or("The service did not provide stdout.")?;
    let active = Arc::new(AtomicBool::new(false));
    let activity = active.clone();
    let service = Service {
        child: Mutex::new(child),
        active,
        confirming_close: AtomicBool::new(false),
        window_state: app.path().app_config_dir()?.join("window.json"),
    };
    let (sender, ready) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut stdout = BufReader::new(stdout);
        let mut line = String::new();
        let result = stdout.by_ref().take(4096).read_line(&mut line);
        let _ = sender.send(result.map(|_| std::mem::take(&mut line)));
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ActiveTurns { active_turns: usize }
        for line in stdout.lines().map_while(Result::ok) {
            if let Ok(status) = serde_json::from_str::<ActiveTurns>(&line) {
                activity.store(status.active_turns > 0, Ordering::Release);
            }
        }
        activity.store(false, Ordering::Release);
    });
    let line = ready.recv_timeout(Duration::from_secs(12))??;
    let endpoint: Endpoint = serde_json::from_str(&line)?;
    if endpoint.port == 0 || endpoint.secret.len() != 48 || !endpoint.secret.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("The service returned an invalid local endpoint.".into());
    }
    let prefix = format!("/{}/", endpoint.secret);
    let attachment_prefix = format!("{prefix}api/attachments/");
    let image_prefix = format!("{prefix}api/images/");
    let page = format!("http://127.0.0.1:{}{}", endpoint.port, prefix).parse()?;
    let port = endpoint.port;
    let blob_origin = format!("http://127.0.0.1:{port}/");
    let is_uuid = |id: &str| id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-');
    let is_workspace_blob = move |url: &Url| {
        url.scheme() == "blob" && url.path().strip_prefix(&blob_origin).is_some_and(is_uuid)
    };
    let capability = CapabilityBuilder::new("desktop-workspace")
        .local(false)
        .remote(format!("http://127.0.0.1:{port}/*"))
        .webview("main")
        .permission("dialog:allow-open")
        .permission("notification:allow-is-permission-granted")
        .permission("notification:allow-notify")
        .permission("core:app:allow-version")
        .permission("core:resources:allow-close")
        .permission("updater:allow-check")
        .permission("updater:allow-download-and-install")
        .permission("process:allow-restart")
        .permission("core:window:allow-set-theme");
    #[cfg(target_os = "macos")]
    let capability = capability
        .permission("core:window:allow-set-badge-count")
        .permission("core:window:allow-start-dragging")
        .permission("core:window:allow-internal-toggle-maximize");
    app.add_capability(capability)?;

    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(page))
        .title("Baton")
        .disable_drag_drop_handler()
        .theme(endpoint.theme)
        .inner_size(1380.0, 880.0)
        .min_inner_size(760.0, 530.0)
        .center();
    #[cfg(target_os = "macos")]
    let window = window
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        // Wry treats y as a title bar inset, so this centers the buttons in the 48px sidebar header.
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 26.0))
        .transparent(true)
        .effects(tauri::window::EffectsBuilder::new().effect(tauri::window::Effect::Sidebar).build());
    let is_preview_blob = is_workspace_blob.clone();
    let window = window
        .on_navigation(move |url| {
            let local = is_preview_blob(url) || (url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(port)
                && url.path().starts_with(&prefix));
            if !local {
                open_external_link(&url);
            }
            local
        })
        .on_new_window(|url, _| {
            open_external_link(&url);
            NewWindowResponse::Deny
        })
        .on_download(move |_, event| match event {
            DownloadEvent::Requested { url, .. } => {
                is_workspace_blob(&url) || (url.scheme() == "http"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port() == Some(port)
                    && (url.path().strip_prefix(&attachment_prefix).is_some_and(is_uuid)
                        || url.path().strip_prefix(&image_prefix).is_some_and(is_uuid)))
            }
            _ => true,
        })
        .build()?;
    if let Some(geometry) = fs::read(&service.window_state).ok()
        .and_then(|data| serde_json::from_slice::<WindowGeometry>(&data).ok()) {
        if let Ok(monitors) = window.available_monitors() {
            let monitor = monitors.iter().find(|monitor| {
                let area = monitor.work_area();
                let x = i64::from(geometry.x) + 40;
                let y = i64::from(geometry.y) + 20;
                x >= i64::from(area.position.x) && x < i64::from(area.position.x) + i64::from(area.size.width) &&
                    y >= i64::from(area.position.y) && y < i64::from(area.position.y) + i64::from(area.size.height)
            });
            if let Some(monitor) = monitor {
                let area = monitor.work_area();
                let width = geometry.width.clamp(1, area.size.width.max(1));
                let height = geometry.height.clamp(1, area.size.height.max(1));
                let x = geometry.x.min(area.position.x.saturating_add((area.size.width.saturating_sub(width)) as i32));
                let y = geometry.y.min(area.position.y.saturating_add((area.size.height.saturating_sub(height)) as i32));
                let _ = window.set_size(tauri::PhysicalSize::new(width, height));
                let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
                if geometry.maximized { let _ = window.maximize(); }
            }
        }
    }
    app.manage(service);
    Ok(())
}

#[cfg(target_os = "macos")]
fn desktop_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{MenuBuilder, MenuItem, SubmenuBuilder};

    let item = |id, title, accelerator| MenuItem::with_id(app, id, title, true, accelerator);
    let baton = SubmenuBuilder::new(app, "Baton")
        .about(None)
        .separator()
        .item(&item("Comma", "Settings…", Some("Cmd+,"))?)
        .item(&item("updates", "Check for Updates…", None)?)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&item("quit-baton", "Quit Baton", Some("Cmd+Q"))?)
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&item("KeyN", "New Thread", Some("Cmd+N"))?)
        .item(&item("KeyO", "Open Project…", Some("Cmd+O"))?)
        .separator()
        .item(&item("close-baton", "Close Window", Some("Cmd+W"))?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo().redo().separator().cut().copy().paste().select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item("KeyK", "Command Palette", Some("Cmd+K"))?)
        .item(&item("KeyS", "Toggle Sidebar", Some("Cmd+Shift+S"))?)
        .item(&item("KeyD", "Toggle Changes", Some("Cmd+D"))?)
        .item(&item("KeyF", "Find in Thread", Some("Cmd+F"))?)
        .build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize_with_text("Zoom")
        .fullscreen()
        .build()?;
    MenuBuilder::new(app).items(&[&baton, &file, &edit, &view, &window]).build()
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(desktop_menu).on_menu_event(|app, event| {
        let Some(view) = app.get_webview_window("main") else { return };
        match event.id().as_ref() {
            "close-baton" | "quit-baton" => { let _ = view.close(); }
            action @ ("Comma" | "updates" | "KeyN" | "KeyO" | "KeyK" | "KeyS" | "KeyD" | "KeyF") => {
                let _ = view.eval(format!("window.dispatchEvent(new CustomEvent('baton:menu', {{ detail: '{action}' }}))"));
            }
            _ => {}
        }
    });
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(setup)
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let app = window.app_handle();
                    let service = app.state::<Service>();
                    if !service.active.load(Ordering::Acquire) {
                        save_window(app);
                        app.exit(0);
                        return;
                    }
                    if service.confirming_close.swap(true, Ordering::AcqRel) { return }
                    let handle = app.clone();
                    window.dialog().message("A turn is still running. Quit Baton and stop the turn?")
                        .title("Quit Baton?")
                        .buttons(MessageDialogButtons::OkCancelCustom("Quit Baton".into(), "Keep running".into()))
                        .show(move |quit| {
                            handle.state::<Service>().confirming_close.store(false, Ordering::Release);
                            if quit {
                                save_window(&handle);
                                handle.exit(0);
                            }
                        });
                }
                WindowEvent::Focused(focused) => {
                    if let Some(view) = window.get_webview_window("main") {
                        let event = if *focused { "baton:focus" } else { "baton:blur" };
                        let _ = view.eval(format!("window.dispatchEvent(new Event('{event}'))"));
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("Could not start Baton")
        .run(|app, event| {
            if let RunEvent::ExitRequested { .. } = event {
                save_window(app);
            }
            if let RunEvent::Exit = event {
                if let Some(service) = app.try_state::<Service>() {
                    service.stop();
                }
            }
        });
}
