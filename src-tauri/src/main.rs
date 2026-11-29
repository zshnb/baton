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
    ipc::CapabilityBuilder, path::BaseDirectory, webview::NewWindowResponse, Manager, RunEvent, Url, WebviewUrl,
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

#[test]
fn allows_only_codex_thread_links() {
    let thread = "codex://threads/01912345-1234-7890-8123-456789abcdef";
    assert!(is_codex_thread_link(&thread.parse().unwrap()));
    for url in ["codex://threads/new", "codex://settings", &format!("{thread}?prompt=hello")] {
        assert!(!is_codex_thread_link(&url.parse().unwrap()));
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
    let page = format!("http://127.0.0.1:{}{}", endpoint.port, prefix).parse()?;
    let port = endpoint.port;
    let capability = CapabilityBuilder::new("desktop-workspace")
        .local(false)
        .remote(format!("http://127.0.0.1:{port}/*"))
        .webview("main")
        .permission("dialog:allow-open")
        .permission("notification:allow-is-permission-granted")
        .permission("notification:allow-notify")
        .permission("core:window:allow-set-theme");
    #[cfg(target_os = "macos")]
    let capability = capability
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
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(port)
                && url.path().starts_with(&prefix)
        })
        .on_new_window(|url, _| {
            if is_codex_thread_link(&url) || (matches!(url.scheme(), "http" | "https")
                && url.host_str().is_some_and(|host| {
                    host.trim_end_matches('.') != "localhost"
                        && !host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
                }))
            {
                let _ = Command::new("/usr/bin/open").arg(url.as_str()).spawn();
            }
            NewWindowResponse::Deny
        })
        .build()?;
    app.manage(service);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(setup)
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { .. } => window.app_handle().exit(0),
                WindowEvent::Focused(true) => {
                    if let Some(view) = window.get_webview_window("main") {
                        let _ = view.eval("window.dispatchEvent(new Event('baton:focus'))");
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
