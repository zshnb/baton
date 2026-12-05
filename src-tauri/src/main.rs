use std::{
    env,
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    net::IpAddr,
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::{Duration, Instant},
};

use serde::Deserialize;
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

struct Service(Mutex<Child>);

impl Service {
    fn stop(&self) {
        let mut child = self.0.lock().unwrap_or_else(|error| error.into_inner());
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
    let service = Service(Mutex::new(child));
    let (sender, ready) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut line = String::new();
        let result = BufReader::new(stdout).take(4096).read_line(&mut line);
        let _ = sender.send(result.map(|_| line));
    });
    let line = ready.recv_timeout(Duration::from_secs(12))??;
    let endpoint: Endpoint = serde_json::from_str(&line)?;
    if endpoint.port == 0 || endpoint.secret.len() != 48 || !endpoint.secret.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("The service returned an invalid local endpoint.".into());
    }
    let prefix = format!("/{}/", endpoint.secret);
    let attachment_prefix = format!("{prefix}api/attachments/");
    let page = format!("http://127.0.0.1:{}{}", endpoint.port, prefix).parse()?;
    let port = endpoint.port;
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
    let window = window.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    window
        .on_navigation(move |url| {
            let local = url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(port)
                && url.path().starts_with(&prefix);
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
                url.scheme() == "http"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port() == Some(port)
                    && url.path().strip_prefix(&attachment_prefix).is_some_and(|id| {
                        id.len() == 36 && id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
                    })
            }
            _ => true,
        })
        .build()?;
    app.manage(service);
    Ok(())
}

fn main() {
    tauri::Builder::default()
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
                WindowEvent::CloseRequested { .. } => window.app_handle().exit(0),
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
            if let RunEvent::Exit = event {
                if let Some(service) = app.try_state::<Service>() {
                    service.stop();
                }
            }
        });
}
