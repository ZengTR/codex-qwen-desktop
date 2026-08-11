use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum BridgeError {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

impl serde::Serialize for BridgeError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

type PendingMap = HashMap<i64, Sender<Result<Value, BridgeError>>>;

/// Queued outbound events for the webview.
///
/// Tauri 2 stores JS `listen()` handlers on the Rust side; Vite HMR / page reload
/// often fails to unlisten, so stacked handlers would apply each payload N times.
/// We push payloads into these queues and only emit a lightweight wake tick.
/// `drain_*` atomically swaps the queue — duplicate wakes are harmless.
struct OutboundQueues {
    notifications: Mutex<Vec<Value>>,
    server_requests: Mutex<Vec<Value>>,
    next_seq: AtomicI64,
}

impl OutboundQueues {
    fn new() -> Self {
        Self {
            notifications: Mutex::new(Vec::new()),
            server_requests: Mutex::new(Vec::new()),
            next_seq: AtomicI64::new(1),
        }
    }

    fn clear(&self) {
        self.notifications.lock().clear();
        self.server_requests.lock().clear();
    }

    fn push_notification(&self, method: String, params: Value) -> i64 {
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        self.notifications.lock().push(json!({
            "method": method,
            "params": params,
            "seq": seq,
        }));
        seq
    }

    fn push_server_request(&self, id: Value, method: String, params: Value) -> i64 {
        let seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
        self.server_requests.lock().push(json!({
            "id": id,
            "method": method,
            "params": params,
            "seq": seq,
        }));
        seq
    }

    fn drain_notifications(&self) -> Vec<Value> {
        std::mem::take(&mut *self.notifications.lock())
    }

    fn drain_server_requests(&self) -> Vec<Value> {
        std::mem::take(&mut *self.server_requests.lock())
    }
}

pub struct AppServerBridge {
    inner: Mutex<Option<BridgeInner>>,
    next_id: AtomicI64,
    outbound: Arc<OutboundQueues>,
}

struct BridgeInner {
    child: Child,
    stdin: ChildStdin,
    pending: Arc<Mutex<PendingMap>>,
}

impl AppServerBridge {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
            next_id: AtomicI64::new(1),
            outbound: Arc::new(OutboundQueues::new()),
        }
    }

    pub fn is_running(&self) -> bool {
        self.inner.lock().is_some()
    }

    pub fn drain_notifications(&self) -> Vec<Value> {
        self.outbound.drain_notifications()
    }

    pub fn drain_server_requests(&self) -> Vec<Value> {
        self.outbound.drain_server_requests()
    }

    pub fn start(&self, app: AppHandle) -> Result<(), BridgeError> {
        let mut guard = self.inner.lock();
        if guard.is_some() {
            return Ok(());
        }

        self.outbound.clear();

        let codex = resolve_codex_bin()?;
        let _ = app.emit(
            "codex://log",
            json!({
                "level": "info",
                "message": format!("spawning app-server: {}", codex.display())
            }),
        );
        let mut cmd = Command::new(&codex);
        cmd.arg("app-server")
            .arg("--stdio")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("RUST_LOG", "warn");

        // Propagate auth / proxy only when the user already set them.
        // DashScope is the live Responses path; native keys are forwarded for
        // future providers / user config.toml overrides (not used by presets yet).
        // Forward HTTP(S)_PROXY / ALL_PROXY so foreign calls use the local VPN
        // (start-desktop.bat defaults to 127.0.0.1:7890; CODEX_NO_PROXY=1 clears).
        for key in [
            "DASHSCOPE_API_KEY",
            "DASHSCOPE_BASE_URL",
            "MOONSHOT_API_KEY",
            "MOONSHOT_BASE_URL",
            "ZHIPU_API_KEY",
            "ZHIPUAI_API_KEY",
            "BIGMODEL_API_KEY",
            "ZHIPU_BASE_URL",
            "BIGMODEL_BASE_URL",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "NO_PROXY",
            "no_proxy",
            // qwen-mm-plugins MCP (uvx) + installer defaults
            "UV_CACHE_DIR",
            "UV_PYTHON_INSTALL_DIR",
            "QWEN_MM_CONFIG_DIR",
            "QWEN_MM_CONFIG",
        ] {
            if let Ok(value) = std::env::var(key) {
                if !value.trim().is_empty() {
                    cmd.env(key, value);
                }
            }
        }

        // Ensure `uvx` is findable for plugin MCP servers even when the GUI
        // process was started without the user PATH refresh.
        {
            let mut path = std::env::var_os("PATH").unwrap_or_default();
            let uv_bin = PathBuf::from(r"D:\dev\uv");
            if uv_bin.join("uvx.exe").is_file() {
                let mut new_path = std::ffi::OsString::from(uv_bin.as_os_str());
                new_path.push(";");
                new_path.push(&path);
                path = new_path;
            }
            cmd.env("PATH", path);
            if std::env::var_os("UV_CACHE_DIR").is_none() {
                let cache = PathBuf::from(r"D:\dev\uv-cache");
                if cache.is_dir() {
                    cmd.env("UV_CACHE_DIR", cache);
                }
            }
            if std::env::var_os("UV_PYTHON_INSTALL_DIR").is_none() {
                let py = PathBuf::from(r"D:\dev\uv-python");
                if py.is_dir() {
                    cmd.env("UV_PYTHON_INSTALL_DIR", py);
                }
            }
            if std::env::var_os("QWEN_MM_CONFIG_DIR").is_none() {
                let cfg = PathBuf::from(r"D:\dev\qwen-mm-plugins-config");
                if cfg.is_dir() {
                    cmd.env("QWEN_MM_CONFIG_DIR", cfg);
                }
            }
        }

        let mut child = cmd.spawn().map_err(|err| {
            BridgeError::Message(format!(
                "failed to spawn `{} app-server`: {err}",
                codex.display()
            ))
        })?;

        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| BridgeError::Message("missing app-server stdout".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| BridgeError::Message("missing app-server stderr".into()))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| BridgeError::Message("missing app-server stdin".into()))?;

        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);
        let outbound_reader = Arc::clone(&self.outbound);
        let app_reader = app.clone();

        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<Value>(line) else {
                    let _ = app_reader.emit(
                        "codex://log",
                        json!({ "level": "warn", "message": format!("bad jsonl: {line}") }),
                    );
                    continue;
                };
                dispatch_message(&app_reader, &pending_reader, &outbound_reader, msg);
            }
            let _ = app_reader.emit(
                "codex://log",
                json!({ "level": "error", "message": "app-server stdout closed" }),
            );
        });

        let app_err = app.clone();
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().flatten() {
                let _ = app_err.emit(
                    "codex://log",
                    json!({ "level": "stderr", "message": line }),
                );
            }
        });

        *guard = Some(BridgeInner {
            child,
            stdin,
            pending,
        });
        drop(guard);

        // Handshake
        let init = self.request(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "codex_qwen_desktop",
                    "title": "Codex (Qwen) Desktop",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {
                    "experimentalApi": true
                }
            }),
        )?;
        let _ = app.emit("codex://initialized", init);
        self.notify("initialized", json!({}))?;
        Ok(())
    }

    pub fn stop(&self) -> Result<(), BridgeError> {
        let mut guard = self.inner.lock();
        if let Some(mut inner) = guard.take() {
            let _ = inner.child.kill();
            let _ = inner.child.wait();
        }
        self.outbound.clear();
        Ok(())
    }

    pub fn request(&self, method: &str, params: Value) -> Result<Value, BridgeError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx): (Sender<Result<Value, BridgeError>>, Receiver<_>) = mpsc::channel();

        {
            let mut guard = self.inner.lock();
            let inner = guard
                .as_mut()
                .ok_or_else(|| BridgeError::Message("app-server not running".into()))?;
            inner.pending.lock().insert(id, tx);
            let payload = json!({
                "method": method,
                "id": id,
                "params": params
            });
            writeln!(inner.stdin, "{payload}")?;
            inner.stdin.flush()?;
        }

        match rx.recv_timeout(Duration::from_secs(120)) {
            Ok(result) => result,
            Err(_) => Err(BridgeError::Message(format!(
                "timeout waiting for `{method}` response"
            ))),
        }
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), BridgeError> {
        let mut guard = self.inner.lock();
        let inner = guard
            .as_mut()
            .ok_or_else(|| BridgeError::Message("app-server not running".into()))?;
        let payload = json!({
            "method": method,
            "params": params
        });
        writeln!(inner.stdin, "{payload}")?;
        inner.stdin.flush()?;
        Ok(())
    }

    pub fn respond(&self, id: Value, result: Value) -> Result<(), BridgeError> {
        let mut guard = self.inner.lock();
        let inner = guard
            .as_mut()
            .ok_or_else(|| BridgeError::Message("app-server not running".into()))?;
        let payload = json!({
            "id": id,
            "result": result
        });
        writeln!(inner.stdin, "{payload}")?;
        inner.stdin.flush()?;
        Ok(())
    }
}

fn dispatch_message(
    app: &AppHandle,
    pending: &Arc<Mutex<PendingMap>>,
    outbound: &Arc<OutboundQueues>,
    msg: Value,
) {
    let id = msg.get("id").cloned();
    let has_result = msg.get("result").is_some() || msg.get("error").is_some();
    let method = msg
        .get("method")
        .and_then(|m| m.as_str())
        .map(|s| s.to_string());

    if let (Some(id_val), true) = (id.clone(), has_result) {
        let key = match id_val {
            Value::Number(n) => n.as_i64(),
            Value::String(s) => s.parse().ok(),
            _ => None,
        };
        if let Some(key) = key {
            if let Some(tx) = pending.lock().remove(&key) {
                if let Some(err) = msg.get("error") {
                    let message = err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("request failed");
                    let _ = tx.send(Err(BridgeError::Message(message.to_string())));
                } else {
                    let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                }
                return;
            }
        }
    }

    if let (Some(method), Some(id_val)) = (method.clone(), id) {
        // Server-initiated request (approvals, etc.)
        outbound.push_server_request(
            id_val,
            method,
            msg.get("params").cloned().unwrap_or(Value::Null),
        );
        // Wake only — payload lives in the queue (safe under stacked JS listeners).
        let _ = app.emit("codex://server-request", json!({ "wake": true }));
        return;
    }

    if let Some(method) = method {
        outbound.push_notification(
            method,
            msg.get("params").cloned().unwrap_or(Value::Null),
        );
        let _ = app.emit("codex://notification", json!({ "wake": true }));
    }
}

fn resolve_codex_bin() -> Result<PathBuf, BridgeError> {
    if let Ok(path) = std::env::var("CODEX_BIN") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Ok(path);
        }
        return Err(BridgeError::Message(format!(
            "CODEX_BIN does not exist: {}",
            path.display()
        )));
    }

    let candidates = [
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../codex-rs/target/release/codex.exe"),
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../codex-rs/target/debug/codex.exe"),
        PathBuf::from("D:/workspace/codex/codex-rs/target/release/codex.exe"),
    ];

    for path in candidates {
        if path.is_file() {
            return Ok(path
                .canonicalize()
                .unwrap_or_else(|_| normalize_rel(&path)));
        }
    }

    Err(BridgeError::Message(
        "codex.exe not found. Build with `cargo build --release -p codex-cli` or set CODEX_BIN."
            .into(),
    ))
}

fn normalize_rel(path: &Path) -> PathBuf {
    path.components().collect()
}
