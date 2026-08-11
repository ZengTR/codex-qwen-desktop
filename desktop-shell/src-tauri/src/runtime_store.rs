//! Durable runtime store for Stream Recovery Layer (journal / state / snapshot).
//! Paths: ~/.codex/desktop-shell/runtime/sessions/<hash>/

use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

fn codex_home() -> PathBuf {
    std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .or_else(|| std::env::var_os("HOME"))
                .map(|h| PathBuf::from(h).join(".codex"))
        })
        .unwrap_or_else(|| PathBuf::from(".codex"))
}

fn sanitize_session_key(session_key: &str) -> Result<String, String> {
    let key = session_key.trim();
    if key.is_empty() || key.len() > 64 {
        return Err("invalid sessionKey".into());
    }
    if !key
        .chars()
        .all(|c| c.is_ascii_hexdigit() || c == '_' || c == '-')
    {
        return Err("sessionKey must be hex/safe id".into());
    }
    if key.contains("..") || key.contains('/') || key.contains('\\') {
        return Err("sessionKey path traversal rejected".into());
    }
    Ok(key.to_string())
}

fn session_root(session_key: &str) -> Result<PathBuf, String> {
    let key = sanitize_session_key(session_key)?;
    Ok(codex_home()
        .join("desktop-shell")
        .join("runtime")
        .join("sessions")
        .join(key))
}

fn ensure_layout(root: &Path) -> Result<(), String> {
    for sub in ["journal", "state", "snapshot"] {
        fs::create_dir_all(root.join(sub)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn runtime_ensure_session(session_key: String, meta: Value) -> Result<(), String> {
    let root = session_root(&session_key)?;
    ensure_layout(&root)?;
    let meta_path = root.join("meta.json");
    if !meta_path.exists() {
        let s = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;
        fs::write(&meta_path, s).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn runtime_journal_append(session_key: String, event: Value) -> Result<(), String> {
    let root = session_root(&session_key)?;
    ensure_layout(&root)?;
    let path = root.join("journal").join("events.jsonl");
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let line = serde_json::to_string(&event).map_err(|e| e.to_string())?;
    writeln!(file, "{line}").map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn runtime_journal_tail(session_key: String, max_lines: u32) -> Result<Vec<Value>, String> {
    let root = session_root(&session_key)?;
    let path = root.join("journal").join("events.jsonl");
    if !path.exists() {
        return Ok(vec![]);
    }
    let file = fs::File::open(&path).map_err(|e| e.to_string())?;
    let lines: Vec<String> = BufReader::new(file)
        .lines()
        .filter_map(|l| l.ok())
        .filter(|l| !l.trim().is_empty())
        .collect();
    let max = max_lines.max(1) as usize;
    let start = lines.len().saturating_sub(max);
    let mut out = Vec::new();
    for line in &lines[start..] {
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            out.push(v);
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn runtime_read_state(session_key: String, name: String) -> Result<Option<Value>, String> {
    let name = sanitize_state_name(&name)?;
    let root = session_root(&session_key)?;
    let path = root.join("state").join(format!("{name}.json"));
    if !path.exists() {
        return Ok(None);
    }
    let s = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&s).map_err(|e| e.to_string())?;
    Ok(Some(v))
}

#[tauri::command]
pub fn runtime_write_state(session_key: String, name: String, value: Value) -> Result<(), String> {
    let name = sanitize_state_name(&name)?;
    let root = session_root(&session_key)?;
    ensure_layout(&root)?;
    let path = root.join("state").join(format!("{name}.json"));
    let s = serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?;
    fs::write(&path, s).map_err(|e| e.to_string())?;
    Ok(())
}

fn sanitize_state_name(name: &str) -> Result<String, String> {
    let n = name.trim();
    if n != "task" && n != "tool" && n != "_session" {
        return Err("state name must be task|tool|_session".into());
    }
    Ok(n.to_string())
}

#[tauri::command]
pub fn runtime_workspace_snapshot(cwd: Option<String>) -> Result<Value, String> {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    use std::process::Command;

    let Some(cwd) = cwd.filter(|s| !s.trim().is_empty()) else {
        return Ok(serde_json::json!({
            "hash": "no-cwd",
            "gitHead": null,
            "dirtyPaths": [],
        }));
    };
    let root = PathBuf::from(&cwd);
    if !root.is_dir() {
        return Err(format!("not a directory: {cwd}"));
    }

    let mut git_head: Option<String> = None;
    let mut dirty_paths: Vec<String> = Vec::new();

    if let Ok(out) = Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(&root)
        .output()
    {
        if out.status.success() {
            git_head = Some(String::from_utf8_lossy(&out.stdout).trim().to_string());
        }
    }

    if let Ok(out) = Command::new("git")
        .args(["status", "--porcelain"])
        .current_dir(&root)
        .output()
    {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let path = line.get(3..).unwrap_or("").trim();
                if !path.is_empty() {
                    dirty_paths.push(path.replace('\\', "/"));
                }
            }
        }
    }

    let mut hasher = DefaultHasher::new();
    git_head.hash(&mut hasher);
    for p in &dirty_paths {
        p.hash(&mut hasher);
    }
    // Mix file sizes for dirty paths (best-effort; avoid SystemTime Hash portability issues)
    for p in dirty_paths.iter().take(40) {
        if let Ok(meta) = fs::metadata(root.join(p)) {
            meta.len().hash(&mut hasher);
        }
    }
    let hash = format!("{:016x}", hasher.finish());

    // Persist latest snapshot under a synthetic session? Skip — caller may write.
    // Write to a workspace-local cache under codex home keyed by hash of cwd.
    let mut cwd_hasher = DefaultHasher::new();
    cwd.hash(&mut cwd_hasher);
    let snap_key = format!("{:016x}", cwd_hasher.finish());
    let snap_root = codex_home()
        .join("desktop-shell")
        .join("runtime")
        .join("workspace-snaps");
    let _ = fs::create_dir_all(&snap_root);
    let snap_path = snap_root.join(format!("{snap_key}.json"));
    let body = serde_json::json!({
        "at": chrono_like_now(),
        "hash": hash,
        "gitHead": git_head,
        "dirtyPaths": dirty_paths,
        "cwd": cwd,
    });
    let _ = fs::write(
        &snap_path,
        serde_json::to_string_pretty(&body).unwrap_or_default(),
    );

    Ok(body)
}

fn chrono_like_now() -> String {
    // Avoid chrono crate dependency; RFC3339-ish via system time.
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}
