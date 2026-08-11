mod app_server;
mod runtime_store;

use app_server::{AppServerBridge, BridgeError};
use serde_json::Value;
use std::sync::Arc;
use tauri::Manager;
use tauri_plugin_dialog::{DialogExt, FilePath};

#[tauri::command]
fn bridge_status(state: tauri::State<'_, Arc<AppServerBridge>>) -> bool {
    state.is_running()
}

#[tauri::command]
fn bridge_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<AppServerBridge>>,
) -> Result<(), BridgeError> {
    state.start(app)
}

#[tauri::command]
fn bridge_stop(state: tauri::State<'_, Arc<AppServerBridge>>) -> Result<(), BridgeError> {
    state.stop()
}

#[tauri::command]
fn rpc_request(
    state: tauri::State<'_, Arc<AppServerBridge>>,
    method: String,
    params: Value,
) -> Result<Value, BridgeError> {
    state.request(&method, params)
}

#[tauri::command]
fn rpc_notify(
    state: tauri::State<'_, Arc<AppServerBridge>>,
    method: String,
    params: Value,
) -> Result<(), BridgeError> {
    state.notify(&method, params)
}

#[tauri::command]
fn rpc_respond(
    state: tauri::State<'_, Arc<AppServerBridge>>,
    id: Value,
    result: Value,
) -> Result<(), BridgeError> {
    state.respond(id, result)
}

/// Atomically take queued app-server notifications (safe if JS listeners stack).
#[tauri::command]
fn drain_notifications(state: tauri::State<'_, Arc<AppServerBridge>>) -> Vec<Value> {
    state.drain_notifications()
}

/// Atomically take queued server-initiated requests (approvals, etc.).
#[tauri::command]
fn drain_server_requests(state: tauri::State<'_, Arc<AppServerBridge>>) -> Vec<Value> {
    state.drain_server_requests()
}

#[tauri::command]
fn pick_workspace(app: tauri::AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .set_title("选择工作区文件夹 / Select workspace")
        .blocking_pick_folder()
        .and_then(|path| match path {
            FilePath::Path(p) => Some(p.to_string_lossy().to_string()),
            FilePath::Url(url) => url
                .to_file_path()
                .ok()
                .map(|p| p.to_string_lossy().to_string()),
        })
}

fn file_path_to_pathbuf(path: FilePath) -> Option<std::path::PathBuf> {
    match path {
        FilePath::Path(p) => Some(p),
        FilePath::Url(url) => url.to_file_path().ok(),
    }
}

fn mime_for_image(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        _ => "application/octet-stream",
    }
}

/// Native multi-select for images; returns path + data URL for preview / paste fallback.
#[tauri::command]
fn pick_images(app: tauri::AppHandle) -> Result<Vec<serde_json::Value>, String> {
    const MAX_BYTES: u64 = 12 * 1024 * 1024;
    let paths = app
        .dialog()
        .file()
        .set_title("选择图片")
        .add_filter("Images", &["png", "jpg", "jpeg", "gif", "webp", "bmp"])
        .blocking_pick_files()
        .unwrap_or_default();

    let mut out = Vec::new();
    for fp in paths {
        let Some(path) = file_path_to_pathbuf(fp) else {
            continue;
        };
        let meta = std::fs::metadata(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        if meta.len() > MAX_BYTES {
            return Err(format!(
                "图片过大（>{}MB）: {}",
                MAX_BYTES / 1024 / 1024,
                path.display()
            ));
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mime = mime_for_image(&path);
        if !mime.starts_with("image/") {
            return Err(format!("不是支持的图片类型: {}", path.display()));
        }
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        out.push(serde_json::json!({
            "path": path.to_string_lossy(),
            "dataUrl": format!("data:{mime};base64,{b64}"),
            "bytes": bytes.len(),
        }));
    }
    Ok(out)
}

/// Create a new project folder under a user-chosen parent directory.
#[tauri::command]
fn create_project(app: tauri::AppHandle, name: String) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("项目名称不能为空".into());
    }
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return Err("项目名称不能包含路径分隔符".into());
    }

    let parent = app
        .dialog()
        .file()
        .set_title("选择项目所在目录")
        .blocking_pick_folder()
        .and_then(|path| match path {
            FilePath::Path(p) => Some(p),
            FilePath::Url(url) => url.to_file_path().ok(),
        })
        .ok_or_else(|| "已取消选择目录".to_string())?;

    let project = parent.join(name);
    if project.exists() {
        return Err(format!("目录已存在: {}", project.display()));
    }
    std::fs::create_dir_all(&project).map_err(|e| format!("创建失败: {e}"))?;
    Ok(project.to_string_lossy().to_string())
}

fn env_key_present(name: &str) -> bool {
    std::env::var(name)
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

#[tauri::command]
fn has_dashscope_key() -> bool {
    env_key_present("DASHSCOPE_API_KEY")
}

/// Phase 6: detect DashScope + optional native vendor keys (native path deferred).
#[tauri::command]
fn provider_key_status() -> serde_json::Value {
    let moonshot = env_key_present("MOONSHOT_API_KEY");
    let zhipu = env_key_present("ZHIPU_API_KEY")
        || env_key_present("ZHIPUAI_API_KEY")
        || env_key_present("BIGMODEL_API_KEY");
    serde_json::json!({
        "dashscope": env_key_present("DASHSCOPE_API_KEY"),
        "moonshot": moonshot,
        "zhipu": zhipu,
    })
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    open::that(&path).map_err(|e| e.to_string())
}

/// User Codex config path (`$CODEX_HOME/config.toml`, default `~/.codex/config.toml`).
#[tauri::command]
fn codex_config_path() -> String {
    let home = std::env::var_os("CODEX_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(|h| std::path::PathBuf::from(h).join(".codex"))
        })
        .unwrap_or_else(|| std::path::PathBuf::from(".codex"));
    home.join("config.toml").display().to_string()
}

/// Probe workspace root for package managers / build tools (Phase 5 verify hints).
#[tauri::command]
fn probe_workspace(cwd: String) -> Result<Value, String> {
    use std::path::Path;

    let root = Path::new(&cwd);
    if !root.is_dir() {
        return Err(format!("not a directory: {cwd}"));
    }

    let marker_defs: &[(&str, Option<&str>)] = &[
        ("package.json", Some("node")),
        ("pnpm-lock.yaml", None),
        ("yarn.lock", None),
        ("bun.lockb", None),
        ("package-lock.json", None),
        ("tsconfig.json", None),
        ("Cargo.toml", Some("rust")),
        ("pyproject.toml", Some("python")),
        ("requirements.txt", Some("python")),
        ("go.mod", Some("go")),
        ("pom.xml", Some("java_maven")),
        ("build.gradle", Some("java_gradle")),
        ("build.gradle.kts", Some("java_gradle")),
    ];

    let mut markers: Vec<&str> = Vec::new();
    let mut kinds: Vec<&str> = Vec::new();
    for &(name, kind) in marker_defs {
        if root.join(name).is_file() {
            markers.push(name);
            if let Some(k) = kind {
                if !kinds.contains(&k) {
                    kinds.push(k);
                }
            }
        }
    }

    let package_manager = if markers.contains(&"pnpm-lock.yaml") {
        Some("pnpm")
    } else if markers.contains(&"yarn.lock") {
        Some("yarn")
    } else if markers.contains(&"bun.lockb") {
        Some("bun")
    } else if markers.contains(&"package.json") {
        Some("npm")
    } else {
        None
    };

    if kinds.is_empty() {
        kinds.push("unknown");
    }

    Ok(serde_json::json!({
        "cwd": cwd,
        "kinds": kinds,
        "markers": markers,
        "packageManager": package_manager,
    }))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let bridge = Arc::new(AppServerBridge::new());

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(bridge.clone())
        .invoke_handler(tauri::generate_handler![
            bridge_status,
            bridge_start,
            bridge_stop,
            rpc_request,
            rpc_notify,
            rpc_respond,
            drain_notifications,
            drain_server_requests,
            pick_workspace,
            pick_images,
            create_project,
            has_dashscope_key,
            provider_key_status,
            open_path,
            codex_config_path,
            probe_workspace,
            runtime_store::runtime_ensure_session,
            runtime_store::runtime_journal_append,
            runtime_store::runtime_journal_tail,
            runtime_store::runtime_read_state,
            runtime_store::runtime_write_state,
            runtime_store::runtime_workspace_snapshot
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit = event {
                let state = app_handle.state::<Arc<AppServerBridge>>();
                let _ = state.stop();
            }
        });
}
