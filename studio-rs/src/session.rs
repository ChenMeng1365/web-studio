//! LLM 分支会话：消息树存于 config/sessions/<id>.json。
//!
//! 节点 = 一条消息，children 记录分叉；activeLeaf 是当前展示路径的末端，
//! 从任意 AI 回复节点可再分叉提问（发消息时指定 parentId）。

use std::collections::BTreeMap;
use std::os::windows::process::CommandExt;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::app::App;
use crate::llm;
use crate::util;

#[derive(Serialize, Deserialize, Clone)]
pub struct Message {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub role: String,
    pub content: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    pub children: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Session {
    pub id: String,
    pub name: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: String,
    pub seq: i64,
    #[serde(rename = "rootId")]
    pub root_id: Option<String>,
    #[serde(rename = "activeLeaf")]
    pub active_leaf: Option<String>,
    pub messages: BTreeMap<String, Message>,
}

fn random_suffix() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let mut x = n ^ (std::process::id() as u64 * 2654435761);
    let mut s = String::new();
    for _ in 0..4 {
        s.push(char::from_digit((x & 0xf) as u32, 36).unwrap());
        x = x.rotate_right(5) ^ (x >> 2);
    }
    s
}

fn new_session(name: &str) -> Session {
    let now = util::iso_now();
    Session {
        id: format!("s{}{}", base36_now(), random_suffix()),
        name: name.to_string(),
        created_at: now.clone(),
        updated_at: now,
        seq: 0,
        root_id: None,
        active_leaf: None,
        messages: BTreeMap::new(),
    }
}

fn base36_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let mut n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = Vec::new();
    while n > 0 {
        out.push(digits[(n % 36) as usize]);
        n /= 36;
    }
    if out.is_empty() {
        out.push(b'0');
    }
    out.reverse();
    String::from_utf8_lossy(&out).into_owned()
}

fn session_path(app: &App, sid: &str) -> std::path::PathBuf {
    app.sessions_dir().join(format!("{}.json", sid))
}

fn save(app: &App, s: &Session) -> Result<(), String> {
    let _ = std::fs::create_dir_all(app.sessions_dir());
    let text = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    util::write_text(&session_path(app, &s.id), &text).map_err(|e| e.to_string())
}

fn load(app: &App, sid: &str) -> Option<Session> {
    let text = util::read_text(&session_path(app, sid)).ok()?;
    serde_json::from_str(&text).ok()
}

/// 会话摘要列表（按 updatedAt 倒序）。
pub fn list(app: &App) -> Value {
    let mut items: Vec<Value> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(app.sessions_dir()) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.ends_with(".json") {
                continue;
            }
            let Ok(text) = util::read_text(&e.path()) else { continue };
            let Ok(s) = serde_json::from_str::<Session>(&text) else { continue };
            items.push(json!({
                "id": s.id, "name": s.name, "createdAt": s.created_at,
                "updatedAt": s.updated_at, "count": s.messages.len(),
            }));
        }
    }
    items.sort_by(|a, b| {
        let ak = a.get("updatedAt").and_then(|x| x.as_str()).unwrap_or("");
        let bk = b.get("updatedAt").and_then(|x| x.as_str()).unwrap_or("");
        bk.cmp(ak)
    });
    json!({"ok": true, "sessions": items})
}

pub fn create(app: &App, name: &str) -> Value {
    let name = if name.trim().is_empty() { "新会话" } else { name.trim() };
    let s = new_session(name);
    let _ = save(app, &s);
    app.log("session", &format!("新建会话 {}「{}」", s.id, s.name));
    json!({"ok": true, "session": s})
}

pub fn get(app: &App, sid: &str) -> Result<Value, (u16, String, String)> {
    match load(app, sid) {
        Some(s) => Ok(json!({"ok": true, "session": s})),
        None => Err((404, "NO_SESSION".into(), "会话不存在".into())),
    }
}

pub fn rename(app: &App, sid: &str, name: &str) -> Result<Value, (u16, String, String)> {
    let Some(mut s) = load(app, sid) else {
        return Err((404, "NO_SESSION".into(), "会话不存在".into()));
    };
    let n = name.trim();
    if !n.is_empty() {
        s.name = n.chars().take(80).collect();
    }
    s.updated_at = util::iso_now();
    save(app, &s).map_err(|e| (500, "IO".into(), e))?;
    Ok(json!({"ok": true, "session": s}))
}

pub fn delete(app: &App, sid: &str) -> Result<Value, (u16, String, String)> {
    let Some(s) = load(app, sid) else {
        return Err((404, "NO_SESSION".into(), "会话不存在".into()));
    };
    let file = session_path(app, sid);
    if !recycle(&file) {
        return Err((500, "IO".into(), "移入回收站失败".into()));
    }
    app.log("session", &format!("删除会话 {}「{}」（已入回收站）", sid, s.name));
    Ok(json!({"ok": true, "recycled": true}))
}

pub fn focus(app: &App, sid: &str, node: &str) -> Result<Value, (u16, String, String)> {
    let Some(mut s) = load(app, sid) else {
        return Err((404, "NO_SESSION".into(), "会话不存在".into()));
    };
    if !node.is_empty() && !s.messages.contains_key(node) {
        return Err((404, "NO_NODE".into(), "节点不存在".into()));
    }
    if !node.is_empty() {
        s.active_leaf = Some(node.to_string());
    }
    s.updated_at = util::iso_now();
    save(app, &s).map_err(|e| (500, "IO".into(), e))?;
    Ok(json!({"ok": true, "session": s}))
}

/// 发一条消息：构造 根→parent 上下文 + 新消息，调 LLM，写入 user / assistant 两个节点。
pub fn send(app: &App, sid: &str, parent: Option<String>, content: &str) -> Result<Value, (u16, String, String)> {
    let Some(mut s) = load(app, sid) else {
        return Err((404, "NO_SESSION".into(), "会话不存在".into()));
    };
    let content: String = content.trim().chars().take(16000).collect();
    if content.is_empty() {
        return Err((400, "EMPTY".into(), "消息内容为空".into()));
    }
    if let Some(p) = parent.as_ref() {
        match s.messages.get(p) {
            None => return Err((404, "NO_PARENT".into(), "分叉点不存在，请刷新会话".into())),
            Some(m) if m.role != "assistant" => {
                return Err((400, "BAD_PARENT".into(), "分叉点须是一条 AI 回复（或空起点）".into()))
            }
            _ => {}
        }
    }

    // 根 → parent 路径
    let mut chain: Vec<Message> = Vec::new();
    let mut cur = parent.clone();
    while let Some(id) = cur {
        let Some(m) = s.messages.get(&id) else { break };
        chain.insert(0, m.clone());
        cur = m.parent_id.clone();
    }
    chain.push(Message {
        id: String::new(),
        parent_id: None,
        role: "user".into(),
        content: content.clone(),
        created_at: String::new(),
        children: Vec::new(),
    });
    let mut msgs: Vec<(String, String)> = Vec::new();
    for m in chain {
        if let Some(last) = msgs.last_mut() {
            if last.0 == m.role {
                last.1.push_str("\n\n");
                last.1.push_str(&m.content);
                continue;
            }
        }
        msgs.push((m.role, m.content));
    }

    let now = util::iso_now();
    s.seq += 1;
    let u_id = format!("n{}", s.seq);
    s.messages.insert(
        u_id.clone(),
        Message {
            id: u_id.clone(),
            parent_id: parent.clone(),
            role: "user".into(),
            content: content.clone(),
            created_at: now,
            children: Vec::new(),
        },
    );
    if let Some(p) = parent.as_ref() {
        if let Some(pm) = s.messages.get_mut(p) {
            pm.children.push(u_id.clone());
        }
    }

    let reply = match llm::call(app, &msgs, None) {
        Ok(r) => r,
        Err(e) => {
            // 失败回滚：删掉 user 节点，序号回退，重发即可
            s.messages.remove(&u_id);
            if let Some(p) = parent.as_ref() {
                if let Some(pm) = s.messages.get_mut(p) {
                    pm.children.retain(|c| c != &u_id);
                }
            }
            s.seq -= 1;
            let _ = save(app, &s);
            app.log("session-llm-err", &format!("{}：{}", s.id, e.chars().take(200).collect::<String>()));
            return Err((
                502,
                "LLM_FAIL".into(),
                format!("LLM 调用失败：{}（请检查 LLM 服务后重发）", e),
            ));
        }
    };

    s.seq += 1;
    let a_id = format!("n{}", s.seq);
    s.messages.insert(
        a_id.clone(),
        Message {
            id: a_id.clone(),
            parent_id: Some(u_id.clone()),
            role: "assistant".into(),
            content: reply.clone(),
            created_at: util::iso_now(),
            children: Vec::new(),
        },
    );
    if let Some(um) = s.messages.get_mut(&u_id) {
        um.children.push(a_id.clone());
    }
    if s.root_id.is_none() {
        s.root_id = Some(u_id.clone());
    }
    if s.name.is_empty() || s.name.starts_with("新会话") {
        let short: String = content
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(24)
            .collect();
        if !short.is_empty() {
            s.name = short;
        }
    }
    s.active_leaf = Some(a_id.clone());
    s.updated_at = util::iso_now();
    save(app, &s).map_err(|e| (500, "IO".into(), e))?;
    app.log(
        "session",
        &format!(
            "{} 消息 {}→{}（路径 {} 条，回复 {} 字）",
            sid,
            u_id,
            a_id,
            msgs.len(),
            reply.chars().count()
        ),
    );
    Ok(json!({"ok": true, "session": s}))
}

/// 删除进回收站（与文件删除同一口径）。
pub fn recycle(path: &std::path::Path) -> bool {
    let ps_safe = path.to_string_lossy().replace('\'', "''");
    let script = format!(
        "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('{}','OnlyErrorDialogs','SendToRecycleBin')",
        ps_safe
    );
    std::process::Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &script])
        .creation_flags(util::CREATE_NO_WINDOW)
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}
