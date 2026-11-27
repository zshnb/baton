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
    ipc::CapabilityBuilder, path::BaseDirectory, webview::NewWindowResponse, Manager, RunEvent, WebviewUrl,
    WebviewWindowBuilder, WindowEvent,
};

#[derive(Deserialize)]
struct Endpoint {
    port: u16,
    secret: String,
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
    app.add_capability(
        CapabilityBuilder::new("project-folder")
            .local(false)
            .remote(format!("http://127.0.0.1:{port}/*"))
            .webview("main")
            .permission("dialog:allow-open"),
    )?;

    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(page))
        .title("Baton")
        .inner_size(1380.0, 880.0)
        .min_inner_size(760.0, 530.0)
        .center()
        .on_navigation(move |url| {
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(port)
                && url.path().starts_with(&prefix)
        })
        .on_new_window(|url, _| {
            if matches!(url.scheme(), "http" | "https")
                && url.host_str().is_some_and(|host| {
                    host.trim_end_matches('.') != "localhost"
                        && !host.trim_matches(['[', ']']).parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
                })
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
        .setup(setup)
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::CloseRequested { .. }) && window.label() == "main" {
                window.app_handle().exit(0);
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
