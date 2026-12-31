//! 全部 /api 接口：与 server.mjs 的响应结构逐字段对齐，前端无需改动。

use std::collections::HashMap;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::app::App;
use crate::llm;
use crate::run;
use crate::screencut;
use crate::session;
use crate::shortcuts;
use crate::term as term_mod;
use crate::util;

pub type ApiResult = Result<Value, (u16, String, String)>;

/// 图片原始字节（GET /api/raw）：前端图片查看器 fetch 后转 Blob 渲染；仅放行图片扩展名，上限 64MB。
/// 二进制响应不走 JSON 分发，由 http 层直接回写字节。
pub fn raw_image(
    app: &Arc<App>,
    q: &HashMap<String, String>,
) -> Result<(&'static str, Vec<u8>), (u16, String, String)> {
    let ws = app.ws();
    let rel = q.get("path").cloned().unwrap_or_default();
    let abs_flag = q.get("abs").map(|v| v == "1").unwrap_or(false);
    let Some(abs) = util::resolve_any(&ws, &rel, abs_flag) else {
        return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
    };
    let ext = abs
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "bmp" => "image/bmp",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        _ => return Err(err(400, "BAD_EXT", "仅支持读取图片文件（jpg/png/bmp/gif/webp/svg/ico）")),
    };
    let Ok(meta) = std::fs::metadata(&abs) else {
        return Err(err(404, "NOT_FOUND", "文件不存在"));
    };
    if meta.is_dir() {
        return Err(err(400, "IS_DIR", "目标是目录"));
    }
    if meta.len() > 64 * 1024 * 1024 {
        return Err(err(400, "TOO_LARGE", "图片超过 64MB，无法预览"));
    }
    let bytes = std::fs::read(&abs).map_err(|e| err(500, "IO", format!("读取失败：{}", e)))?;
    Ok((mime, bytes))
}

const IGNORED_DIRS: &[&str] = &["node_modules", ".git", "target", "dist", "build", "__pycache__", ".temp"];
const READ_FULL_LIMIT: u64 = 2 * 1024 * 1024;
const READ_PAGE_CHARS: usize = 4096;
const HEX_PAGE_BYTES: usize = 4096;
const HEX_LINE_BYTES: usize = 32;
const READ_TEXT_MAX: u64 = 64 * 1024 * 1024;

fn err(status: u16, code: &str, message: impl Into<String>) -> (u16, String, String) {
    (status, code.to_string(), message.into())
}

/* 大文本分块索引缓存：路径 → (大小, mtime 毫秒, 索引)；最多 8 条。 */
static TEXT_INDEX_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, (u64, u64, std::sync::Arc<util::TextIndex>)>>,
> = std::sync::OnceLock::new();

fn text_index_cached(
    abs: &std::path::Path,
    size: u64,
    meta: &std::fs::Metadata,
    enc: util::TextEncoding,
) -> std::io::Result<std::sync::Arc<util::TextIndex>> {
    let cache = TEXT_INDEX_CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let key = abs.to_string_lossy().to_string();
    {
        let map = cache.lock().unwrap();
        if let Some((s, m, idx)) = map.get(&key) {
            if *s == size && *m == mtime {
                return Ok(idx.clone());
            }
        }
    }
    let idx = std::sync::Arc::new(util::build_text_index(abs, size, enc)?);
    let mut map = cache.lock().unwrap();
    if map.len() >= 8 {
        map.clear();
    }
    map.insert(key, (size, mtime, idx.clone()));
    Ok(idx)
}

/** 请求 body 里的 abs 标志（1 / "1" / true）：单文件打开（绝对路径）模式。 */
fn truthy_abs(v: &Value, key: &str) -> bool {
    match v.get(key) {
        Some(x) => x.as_i64() == Some(1) || x.as_str() == Some("1") || x.as_bool() == Some(true),
        None => false,
    }
}

/* ---------------- 入口 ---------------- */

pub fn handle(
    app: &Arc<App>,
    method: &str,
    route: &str,
    query: &HashMap<String, String>,
    body: &Value,
) -> (u16, Value) {
    match dispatch(app, method, route, query, body) {
        Ok(v) => (200, v),
        Err((status, code, message)) => {
            (status, json!({"ok": false, "code": code, "message": message}))
        }
    }
}

fn dispatch(
    app: &Arc<App>,
    method: &str,
    route: &str,
    q: &HashMap<String, String>,
    body: &Value,
) -> ApiResult {
    let qs = |k: &str| q.get(k).cloned().unwrap_or_default();
    let bs = |k: &str| {
        body.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };

    if route == "ping" && method == "GET" {
        // 纯探测（exe 启动探测也走这里），不写界面心跳
        return Ok(json!({"ok": true, "version": crate::app::VERSION, "workspace": "workspace", "build": crate::http::build_token()}));
    }

    /* ---------- 扩展清单（发现/启停；与 node 版同一目录与同一份 extensions.yml） ---------- */

    if route == "extensions" && method == "GET" {
        let list = ext_list(app);
        return Ok(json!({"ok": true, "dir": "extensions", "config": "config/extensions.yml", "extensions": list}));
    }

    if route == "extensions" && method == "POST" {
        let id = bs("id");
        let on = body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
        if !ext_known_id(app, &id) {
            return Err(err(404, "NO_EXT", format!("未发现扩展 {}（extensions/ 目录不存在即未安装）", id)));
        }
        let mut map = load_ext_enabled(app);
        if map.iter().any(|(k, _)| k == &id) {
            for slot in map.iter_mut() {
                if slot.0 == id { slot.1 = on; }
            }
        } else {
            map.push((id.clone(), on));
        }
        save_ext_enabled(app, &map);
        app.log("extensions", &format!("{} {}", if on { "启用" } else { "停用" }, id));
        let list = ext_list(app);
        return Ok(json!({"ok": true, "dir": "extensions", "config": "config/extensions.yml", "extensions": list}));
    }

    /* ---------- 扩展数据：工具型扩展的持久化状态 ----------
       落盘 config/ext-data/<id>.json（键值均为字符串，与 localStorage 同形），
       与 node 版同一目录同一格式；跨端口 / 跨浏览器 / 跨工作区都是同一份。 */

    if route == "ext-data" && method == "GET" {
        let id = qs("id");
        if !ext_data_id_ok(&id) {
            return Err(err(400, "BAD_ID", "扩展 id 不合法"));
        }
        if !ext_known_id(app, &id) {
            return Err(err(404, "NO_EXT", format!("未发现扩展 {}", id)));
        }
        let file = app.cfg_dir().join("ext-data").join(format!("{}.json", id));
        let data = std::fs::read_to_string(&file)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .filter(|v| v.is_object());
        return Ok(match data {
            Some(d) => json!({"ok": true, "id": id, "exists": true, "data": d}),
            None => json!({"ok": true, "id": id, "exists": false, "data": {}}),
        });
    }

    if route == "ext-data" && method == "POST" {
        let id = bs("id");
        if !ext_data_id_ok(&id) {
            return Err(err(400, "BAD_ID", "扩展 id 不合法"));
        }
        if !ext_known_id(app, &id) {
            return Err(err(404, "NO_EXT", format!("未发现扩展 {}", id)));
        }
        let data = body.get("data").cloned().unwrap_or(json!(null));
        if !data.is_object() {
            return Err(err(400, "BAD_DATA", "data 必须是键值对象"));
        }
        let text = serde_json::to_string_pretty(&data).unwrap_or_else(|_| "{}".into());
        if text.len() > 4 * 1024 * 1024 {
            return Err(err(413, "TOO_LARGE", "扩展数据超过 4MB 上限"));
        }
        let dir = app.cfg_dir().join("ext-data");
        if std::fs::create_dir_all(&dir).is_err() {
            return Err(err(500, "IO", "创建 config/ext-data 失败"));
        }
        if let Err(e) = std::fs::write(dir.join(format!("{}.json", id)), &text) {
            return Err(err(500, "IO", format!("写入失败：{}", e)));
        }
        return Ok(json!({"ok": true, "id": id, "size": text.len()}));
    }

    /* ---------- 单实例协作：界面在线探测 + 待打开文件队列 ---------- */

    // 界面专属心跳（前端每 5s POST 一次）：与 ping 分离，避免 exe 启动探测误点亮在线状态。
    if route == "heartbeat" && method == "POST" {
        *app.ui_last_seen.lock().unwrap() = Some(std::time::Instant::now());
        return Ok(json!({"ok": true}));
    }

    if route == "alive" && method == "GET" {
        let alive = app
            .ui_last_seen
            .lock()
            .unwrap()
            .map(|t| t.elapsed().as_millis() < 10_000)
            .unwrap_or(false);
        return Ok(json!({"ok": true, "uiAlive": alive}));
    }

    // 开窗认领：冷启动多实例同时打开文件时，只允许一个实例开窗。
    // 窗口在线或 30s 内已有实例认领 → claimed=false；否则认领成功。
    if route == "ui-claim" && method == "POST" {
        let alive = app
            .ui_last_seen
            .lock()
            .unwrap()
            .map(|t| t.elapsed().as_millis() < 10_000)
            .unwrap_or(false);
        let recent = app
            .ui_claimed_at
            .lock()
            .unwrap()
            .map(|t| t.elapsed().as_millis() < 20_000)
            .unwrap_or(false);
        if alive || recent {
            return Ok(json!({"ok": true, "claimed": false}));
        }
        *app.ui_claimed_at.lock().unwrap() = Some(std::time::Instant::now());
        return Ok(json!({"ok": true, "claimed": true}));
    }

    if route == "open-queue" && method == "POST" {
        let files: Vec<String> = body
            .get("files")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .collect()
            })
            .unwrap_or_default();
        let n = files.len();
        app.pending_opens.lock().unwrap().extend(files);
        app.log("open-queue", &format!("推入 {} 个待打开文件", n));
        return Ok(json!({"ok": true, "queued": n}));
    }

    if route == "open-queue" && method == "GET" {
        let files: Vec<String> = std::mem::take(&mut *app.pending_opens.lock().unwrap());
        return Ok(json!({"ok": true, "files": files, "build": crate::http::build_token()}));
    }

    /* ---------- 工作区 ---------- */

    if route == "workspace" && method == "GET" {
        let cfg = app.load_workspace_cfg();
        let list: Vec<Value> = cfg
            .workspaces
            .iter()
            .map(|(n, p)| json!({"name": n, "path": p.to_string_lossy()}))
            .collect();
        return Ok(json!({"ok": true, "current": cfg.current.to_string_lossy(), "workspaces": list}));
    }

    if route == "workspace/switch" && method == "POST" {
        let rel = bs("path");
        if rel.trim().is_empty() {
            return Err(err(400, "EMPTY", "路径为空"));
        }
        let base = bs("base");
        let abs = util::normalize_abs(&if base.is_empty() {
            PathBuf::from(&rel)
        } else {
            Path::new(&base).join(&rel)
        });
        match std::fs::metadata(&abs) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err(err(400, "NOT_DIR", format!("目标不是文件夹：{}", abs.display()))),
            Err(_) => return Err(err(404, "NOT_FOUND", format!("目录不存在：{}", abs.display()))),
        }
        let mut cfg = app.load_workspace_cfg();
        if !cfg.workspaces.iter().any(|(_, p)| *p == abs) {
            let name = util::file_name_of(&abs);
            cfg.workspaces.push((if name.is_empty() { abs.to_string_lossy().to_string() } else { name }, abs.clone()));
        }
        cfg.current = abs.clone();
        *app.workspace.lock().unwrap() = abs.clone();
        let _ = app.save_workspace_cfg(&cfg);
        app.log(
            "workspace",
            &format!("已切换工作区 → {}（列表 {} 个）", abs.display(), cfg.workspaces.len()),
        );
        let list: Vec<Value> = cfg
            .workspaces
            .iter()
            .map(|(n, p)| json!({"name": n, "path": p.to_string_lossy()}))
            .collect();
        return Ok(json!({"ok": true, "current": cfg.current.to_string_lossy(), "workspaces": list}));
    }

    if route == "workspace/close" && method == "POST" {
        let rel = bs("path");
        let mut cfg = app.load_workspace_cfg();
        let abs = if rel.is_empty() {
            cfg.current.clone()
        } else {
            util::normalize_abs(Path::new(&rel))
        };
        let remain: Vec<(String, PathBuf)> = cfg
            .workspaces
            .iter()
            .filter(|(_, p)| util::normalize_abs(p) != abs)
            .cloned()
            .collect();
        if remain.is_empty() {
            return Err(err(400, "LAST_WORKSPACE", "最后一个工作区无法关闭，请先添加其他工作区"));
        }
        let mut switched = false;
        cfg.workspaces = remain;
        if util::normalize_abs(&cfg.current) == abs {
            cfg.current = cfg.workspaces[0].1.clone();
            *app.workspace.lock().unwrap() = cfg.current.clone();
            switched = true;
        }
        let _ = app.save_workspace_cfg(&cfg);
        app.log(
            "workspace",
            &format!(
                "已关闭工作区 {}（剩 {} 个，当前 {}）",
                abs.display(),
                cfg.workspaces.len(),
                cfg.current.display()
            ),
        );
        let list: Vec<Value> = cfg
            .workspaces
            .iter()
            .map(|(n, p)| json!({"name": n, "path": p.to_string_lossy()}))
            .collect();
        return Ok(json!({
            "ok": true, "current": cfg.current.to_string_lossy(), "workspaces": list,
            "closed": abs.to_string_lossy(), "switched": switched,
        }));
    }

    if route == "workspace/pick" && method == "POST" {
        return winforms_picker(app, "workspace-pick", "文件夹选择器", &[
            "  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
            "  $dlg.Description = \"选择 web-studio 的工作区文件夹\"",
            "  $dlg.ShowNewFolderButton = $true",
        ], "$dlg.SelectedPath", "选择文件夹");
    }

    if route == "workspace/pick-file" && method == "POST" {
        return winforms_picker(app, "pick-file", "文件选择器", &[
            "  $dlg = New-Object System.Windows.Forms.OpenFileDialog",
            "  $dlg.Title = \"打开文件\"",
            "  $dlg.Filter = \"所有文件 (*.*)|*.*\"",
            "  $dlg.CheckFileExists = $true",
            "  $dlg.Multiselect = $false",
        ], "$dlg.FileName", "选择文件");
    }

    /* ---------- 未保存内容缓存 ---------- */

    if route == "unsaved-cache" {
        let rel = qs("path");
        let want = if rel.is_empty() { bs("path") } else { rel };
        let allow_abs = if method == "GET" { qs("abs") == "1" } else { truthy_abs(body, "abs") };
        let Some(target) = util::resolve_any(&app.ws(), &want, allow_abs) else {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        };
        let cache = cache_path_for(&target);
        if method == "GET" {
            match std::fs::metadata(&cache) {
                Ok(m) if m.len() <= 16 * 1024 * 1024 => {
                    let content = util::read_text(&cache).unwrap_or_default();
                    return Ok(json!({"ok": true, "exists": true, "content": content}));
                }
                _ => return Ok(json!({"ok": true, "exists": false})),
            }
        }
        if method == "POST" {
            let action = bs("action");
            if action == "clear" {
                let _ = std::fs::remove_file(&cache);
                return Ok(json!({"ok": true, "cleared": true}));
            }
            if action == "save" {
                let content = body.get("content").and_then(|v| v.as_str()).unwrap_or("");
                return match util::write_text(&cache, content) {
                    Ok(_) => Ok(json!({"ok": true, "saved": true})),
                    Err(e) => Err(err(500, "IO", format!("缓存写入失败：{}", e))),
                };
            }
            return Err(err(400, "BAD_ACTION", "未知操作"));
        }
    }

    /* ---------- 培训演示项目清单 ---------- */

    if route == "manifest" && method == "GET" {
        let ws = app.ws();
        let Some(abs) = util::resolve_in(&ws, "manifest.json") else {
            return Ok(json!({"ok": true, "manifest": null}));
        };
        let size = std::fs::metadata(&abs).map(|m| m.len()).unwrap_or(u64::MAX);
        if size > 256 * 1024 || size == u64::MAX {
            return Ok(json!({"ok": true, "manifest": null}));
        }
        match util::read_text(&abs).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
            Some(v) if v.get("kind").and_then(|k| k.as_str()) == Some("training-demo") => {
                return Ok(json!({"ok": true, "manifest": v, "workspace": ws.to_string_lossy()}))
            }
            Some(_) => {
                return Ok(json!({
                    "ok": true, "manifest": null,
                    "reason": "manifest.json 存在但 kind 不是 training-demo，按普通工作区处理",
                }))
            }
            None => {
                return Ok(json!({"ok": true, "manifest": null, "reason": "manifest.json 解析失败（按普通工作区处理）"}))
            }
        }
    }

    /* ---------- 文件树 ---------- */

    if route == "tree" && method == "GET" {
        let ws = app.ws();
        let sub = qs("path");
        let mut base = ws.clone();
        if !sub.is_empty() {
            let Some(abs) = util::resolve_in(&ws, &sub) else {
                return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
            };
            match std::fs::metadata(&abs) {
                Ok(m) if m.is_dir() => base = abs,
                Ok(_) => return Err(err(400, "IS_DIR", "目标不是目录")),
                Err(_) => return Err(err(404, "NOT_FOUND", format!("目录不存在：{}", sub))),
            }
        }
        let recursive = qs("recursive") == "1";
        let tree = if recursive {
            let mut budget = 4000i32;
            walk(&ws, &base, 0, &mut budget)
        } else {
            list_level(&ws, &base)
        };
        return Ok(json!({"ok": true, "root": "web-studio", "recursive": recursive, "tree": tree}));
    }

    /* ---------- 文件名搜索（懒加载树下全工作区检索） ---------- */
    if route == "find" && method == "GET" {
        let ws = app.ws();
        let q = qs("name").to_lowercase();
        let exact = qs("exact") == "1";
        if q.is_empty() {
            return Ok(json!({"ok": true, "paths": []}));
        }
        let mut hits: Vec<Value> = Vec::new();
        let mut budget = 20000i32;
        find_scan(&ws, &ws, 0, &q, exact, &mut budget, &mut hits);
        return Ok(json!({"ok": true, "paths": hits}));
    }

    /* ---------------- Git 集成（只读：仓库识别 / 变更 / 历史 / 基线版本） ---------------- */

    if route == "git/info" && method == "GET" {
        let ws = app.ws();
        let st = git_static(&ws);
        if !st.available {
            return Ok(json!({"ok": true, "gitAvailable": false, "isRepo": false}));
        }
        if !st.is_repo {
            return Ok(json!({"ok": true, "gitAvailable": true, "isRepo": false, "gitVersion": st.version}));
        }
        let pick = |args: &[&str]| git_exec(&ws, args).stdout.trim().to_string();
        let head = pick(&["rev-parse", "HEAD"]);
        let branch = pick(&["branch", "--show-current"]);
        return Ok(json!({
            "ok": true, "gitAvailable": true, "isRepo": true, "gitVersion": st.version,
            "root": st.root, "prefix": st.prefix,
            "branch": if branch.is_empty() { "(detached)".to_string() } else { branch },
            "head": head, "headShort": head.chars().take(8).collect::<String>(),
            "remote": pick(&["config", "--get", "remote.origin.url"]),
            "userName": pick(&["config", "--get", "user.name"]),
            "userEmail": pick(&["config", "--get", "user.email"]),
        }));
    }

    if route == "git/status" && method == "GET" {
        let ws = app.ws();
        let st = git_static(&ws);
        if !st.is_repo {
            return Ok(json!({"ok": true, "isRepo": false, "changes": []}));
        }
        let r = git_exec(&ws, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
        if r.exit != 0 {
            return Ok(json!({"ok": true, "isRepo": true, "changes": [], "error": r.stderr.trim().chars().take(300).collect::<String>()}));
        }
        let parts: Vec<&str> = r.stdout.split('\0').collect();
        let mut changes: Vec<Value> = Vec::new();
        let mut i = 0;
        while i < parts.len() {
            let rec = parts[i];
            i += 1;
            if rec.len() < 4 {
                continue;
            }
            let b = rec.as_bytes();
            let x = b[0] as char;
            let y = b[1] as char;
            let p = rec[3..].replace('\\', "/");
            if x == 'R' || x == 'C' {
                i += 1; // 重命名/复制：下一段是原路径
            }
            let rel = if st.prefix.is_empty() {
                p.clone()
            } else if p.starts_with(&(st.prefix.clone() + "/")) {
                p[st.prefix.len() + 1..].to_string()
            } else {
                continue;
            };
            changes.push(json!({"path": rel, "status": git_status_letter(x, y), "x": x.to_string(), "y": y.to_string()}));
        }
        return Ok(json!({"ok": true, "isRepo": true, "root": st.root, "prefix": st.prefix, "changes": changes}));
    }

    if route == "git/log" && method == "GET" {
        let ws = app.ws();
        let st = git_static(&ws);
        if !st.is_repo {
            return Ok(json!({"ok": true, "isRepo": false, "commits": [], "hasMore": false}));
        }
        let skip: usize = qs("skip").parse().unwrap_or(0);
        let limit: usize = qs("limit").parse().unwrap_or(30).clamp(1, 100);
        let n = (limit + 1).to_string();
        let skip_arg = format!("--skip={}", skip);
        let mut args: Vec<&str> = vec!["log", &skip_arg, "-n", &n, "--pretty=format:%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e"];
        if !st.prefix.is_empty() {
            args.push("--");
            args.push(&st.prefix);
        }
        let r = git_exec(&ws, &args);
        let recs: Vec<String> = r
            .stdout
            .split('\u{1e}')
            .map(|s| s.trim_start_matches('\n').trim().to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let commits: Vec<Value> = recs
            .iter()
            .take(limit)
            .map(|rec| {
                let f: Vec<&str> = rec.split('\u{1f}').collect();
                let g = |i: usize| f.get(i).copied().unwrap_or("");
                json!({"hash": g(0), "short": g(1), "author": g(2), "date": g(3), "subject": g(4)})
            })
            .collect();
        return Ok(json!({"ok": true, "isRepo": true, "commits": commits, "hasMore": recs.len() > limit, "skip": skip, "limit": limit}));
    }

    if route == "git/commit" && method == "GET" {
        let ws = app.ws();
        let st = git_static(&ws);
        let hash = qs("hash");
        if !st.is_repo {
            return Ok(json!({"ok": true, "files": []}));
        }
        if hash.len() < 4 || hash.len() > 40 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(err(400, "BAD_REV", "无效的提交哈希"));
        }
        let r = git_exec(&ws, &["diff-tree", "--root", "--no-commit-id", "--name-status", "-r", &hash]);
        let mut files: Vec<Value> = Vec::new();
        for line in r.stdout.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let f: Vec<&str> = line.split('\t').collect();
            let letter = f.first().and_then(|s| s.chars().next()).unwrap_or('M');
            let mut p = f.get(1).copied().unwrap_or("").replace('\\', "/");
            if letter == 'R' || letter == 'C' {
                p = f.get(2).copied().unwrap_or(&p).replace('\\', "/");
            }
            if !st.prefix.is_empty() {
                if !p.starts_with(&(st.prefix.clone() + "/")) {
                    continue;
                }
                p = p[st.prefix.len() + 1..].to_string();
            }
            let status = match letter {
                'A' => "added",
                'D' => "deleted",
                'R' => "renamed",
                _ => "modified",
            };
            files.push(json!({"path": p, "status": status}));
        }
        return Ok(json!({"ok": true, "files": files}));
    }

    if route == "git/show" && method == "GET" {
        let ws = app.ws();
        let st = git_static(&ws);
        let rel = qs("path").replace('\\', "/");
        let rev = if qs("rev").is_empty() { "HEAD".to_string() } else { qs("rev") };
        if !st.is_repo {
            return Ok(json!({"ok": true, "exists": false, "content": ""}));
        }
        if rel.is_empty() || rel.split('/').any(|s| s == ".." || s.is_empty()) {
            return Err(err(400, "BAD_PATH", "路径无效"));
        }
        if rev.starts_with('-')
            || !rev.chars().all(|c| c.is_ascii_alphanumeric() || "_./^~:-".contains(c))
        {
            return Err(err(400, "BAD_REV", "无效的版本引用"));
        }
        let repo_path = if st.prefix.is_empty() { rel.clone() } else { format!("{}/{}", st.prefix, rel) };
        let spec = format!("{}:{}", rev, repo_path);
        let bytes = git_raw_bytes(&ws, &["show", &spec]);
        let Some(bytes) = bytes else {
            return Ok(json!({"ok": true, "exists": false, "content": "", "rev": rev}));
        };
        let head = &bytes[..bytes.len().min(8192)];
        return match util::detect_text(head) {
            None => Ok(json!({"ok": true, "exists": true, "binary": true, "content": "", "size": bytes.len(), "rev": rev})),
            Some(enc) => Ok(json!({
                "ok": true, "exists": true, "content": util::decode_bytes(&bytes, enc),
                "encoding": enc.key(), "size": bytes.len(), "rev": rev,
            })),
        }
    }

    if route == "file" && method == "GET" {
        let ws = app.ws();
        let rel = qs("path");
        let Some(abs) = util::resolve_in(&ws, &rel) else {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        };
        let Ok(m) = std::fs::metadata(&abs) else {
            return Err(err(404, "NOT_FOUND", "文件不存在"));
        };
        if m.is_dir() {
            return Err(err(400, "IS_DIR", "目标是目录"));
        }
        if m.len() > 2 * 1024 * 1024 {
            return Err(err(400, "TOO_LARGE", "文件超过 2MB，请在系统编辑器打开"));
        }
        let content = util::read_text(&abs).unwrap_or_default();
        return Ok(json!({
            "ok": true, "path": rel, "content": content,
            "size": m.len(), "mtime": mtime_iso(&m),
        }));
    }

    /* ---------- 统一读取：全量 / 文本分页 / HEX 分页 ---------- */

    if route == "read" && method == "GET" {
        let ws = app.ws();
        let rel = qs("path");
        let Some(abs) = util::resolve_any(&ws, &rel, qs("abs") == "1") else {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        };
        let Ok(meta) = std::fs::metadata(&abs) else {
            return Err(err(404, "NOT_FOUND", "文件不存在"));
        };
        if meta.is_dir() {
            return Err(err(400, "IS_DIR", "目标是目录"));
        }
        let size = meta.len();
        let offset: i64 = qs("offset").parse().unwrap_or(0);

        // 文本判定：UTF-8/BOM、UTF-16(BOM)、GBK、Latin-1 兜底；都不成立 → 二进制 HEX 视图
        let mut head = vec![0u8; size.min(8192) as usize];
        if !head.is_empty() {
            use std::io::Read;
            if let Ok(mut f) = std::fs::File::open(&abs) {
                let _ = f.read_exact(&mut head);
            }
        }

        if let Some(enc) = util::detect_text(&head) {
            if size <= READ_FULL_LIMIT {
                let bytes = std::fs::read(&abs).unwrap_or_default();
                let content = util::decode_bytes(&bytes, enc);
                return Ok(json!({
                    "ok": true, "mode": "full", "content": content,
                    "size": size, "mtime": mtime_iso(&meta), "encoding": enc.key(),
                }));
            }
            if size > READ_TEXT_MAX {
                return Err(err(400, "TOO_LARGE", "文本文件超过 64MB，无法分页显示"));
            }
            // 大文本：流式分块索引 + 按页定点读取（每页 4096 字符，不整文件载入）
            let idx = text_index_cached(&abs, size, &meta, enc).map_err(|_| err(500, "IO", "读取文件失败"))?;
            let char_start = offset.max(0).min(idx.total_chars as i64) as u64;
            let content = util::read_text_page(&abs, size, enc, &idx, char_start, READ_PAGE_CHARS)
                .map_err(|_| err(500, "IO", "读取文件失败"))?;
            return Ok(json!({
                "ok": true, "mode": "text-page", "content": content, "size": size,
                "charStart": char_start, "totalChars": idx.total_chars, "pageChars": READ_PAGE_CHARS,
                "encoding": enc.key(),
            }));
        }

        // 二进制 HEX 分页
        if size == 0 {
            return Ok(json!({
                "ok": true, "mode": "hex-page", "content": "", "size": 0, "offset": 0,
                "pageBytes": HEX_PAGE_BYTES, "lineBytes": HEX_LINE_BYTES,
            }));
        }
        let mut off = offset.max(0) as usize;
        off = off.min(size as usize - 1);
        off -= off % HEX_PAGE_BYTES;
        let take = HEX_PAGE_BYTES.min(size as usize - off);
        let mut buf = vec![0u8; take];
        {
            use std::io::{Read, Seek, SeekFrom};
            let mut f = std::fs::File::open(&abs).map_err(|_| err(500, "IO", "打开文件失败"))?;
            f.seek(SeekFrom::Start(off as u64)).map_err(|_| err(500, "IO", "读取文件失败"))?;
            f.read_exact(&mut buf).map_err(|_| err(500, "IO", "读取文件失败"))?;
        }
        let slice = &buf[..];
        let mut lines: Vec<String> = Vec::new();
        for row in slice.chunks(HEX_LINE_BYTES) {
            let hex: String = row.iter().map(|b| format!("{:02X}", b)).collect();
            let mut grouped = String::new();
            let mut i = 0;
            while i < hex.len() {
                let end = (i + 8).min(hex.len());
                if !grouped.is_empty() {
                    grouped.push(' ');
                }
                grouped.push_str(&hex[i..end]);
                i = end;
            }
            lines.push(grouped);
        }
        return Ok(json!({
            "ok": true, "mode": "hex-page", "content": lines.join("\n"), "size": size,
            "offset": off, "pageBytes": HEX_PAGE_BYTES, "lineBytes": HEX_LINE_BYTES,
        }));
    }

    /* ---------- 写操作 ---------- */

    if route == "save" && method == "POST" {
        let rel = bs("path");
        let content = body.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let ws = app.ws();
        let Some(abs) = util::resolve_any(&ws, &rel, truthy_abs(body, "abs")) else {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        };
        // 文本白名单只用于「新建」；保存按打开时的编码回写原文件（兼容任意文本格式，二进制标签只读无保存入口）
        let enc = util::TextEncoding::from_key(
            body.get("encoding").and_then(|v| v.as_str()).unwrap_or("utf8"),
        );
        let bytes = util::encode_text(content, enc);
        match util::write_bytes(&abs, &bytes) {
            Ok(_) => {
                let mtime = std::fs::metadata(&abs)
                    .map(|m| mtime_iso(&m))
                    .unwrap_or_default();
                app.log(
                    "save",
                    &format!(
                        "{} ({} 字符 · {})",
                        rel,
                        content.chars().count(),
                        enc.key()
                    ),
                );
                return Ok(json!({"ok": true, "path": rel, "size": bytes.len(), "mtime": mtime}));
            }
            Err(e) => return Err(err(500, "IO", format!("写入失败：{}", e))),
        }
    }

    /* 文件变动监视：批量返回打开标签的 mtime/size，前端轮询比对 */
    if route == "mtimes" && method == "POST" {
        let ws = app.ws();
        let empty = Vec::new();
        let files = body.get("files").and_then(|v| v.as_array()).unwrap_or(&empty);
        let mut out: Vec<Value> = Vec::new();
        for f in files.iter().take(200) {
            let rel = f.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let allow_abs = f.get("abs").map(|v| v.as_i64() == Some(1) || v.as_str() == Some("1") || v.as_bool() == Some(true)).unwrap_or(false);
            let Some(abs) = util::resolve_any(&ws, rel, allow_abs) else {
                out.push(json!({"path": rel, "exists": false}));
                continue;
            };
            match std::fs::metadata(&abs) {
                Ok(m) if m.is_file() => out.push(json!({"path": rel, "exists": true, "mtime": mtime_iso(&m), "size": m.len()})),
                _ => out.push(json!({"path": rel, "exists": false})),
            }
        }
        return Ok(json!({"ok": true, "files": out}));
    }

    if route == "create" && method == "POST" {
        let rel = bs("path");
        let kind = if bs("kind") == "dir" { "dir" } else { "file" };
        let ws = app.ws();
        let Some(abs) = util::resolve_in(&ws, &rel) else {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        };
        if kind == "file" && !util::is_text_ext(&abs) {
            return Err(err(400, "BAD_EXT", "仅支持创建文本类文件（代码/文档/配置）"));
        }
        if abs.exists() {
            return Err(err(409, "EXISTS", "同名条目已存在"));
        }
        let res = if kind == "dir" {
            std::fs::create_dir_all(&abs)
        } else {
            let _ = std::fs::create_dir_all(abs.parent().unwrap_or(&ws));
            std::fs::write(&abs, b"")
        };
        match res {
            Ok(_) => {
                app.log(
                    "create",
                    &format!("{}{}", if kind == "dir" { "[dir] " } else { "" }, rel),
                );
                return Ok(json!({"ok": true, "path": rel, "kind": kind}));
            }
            Err(e) => return Err(err(500, "IO", format!("创建失败：{}", e))),
        }
    }

    if route == "rename" && method == "POST" {
        let from_raw = bs("from");
        let to_raw = bs("to");
        let ws = app.ws();
        let (Some(from), Some(to)) = (util::resolve_in(&ws, &from_raw), util::resolve_in(&ws, &to_raw)) else {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        };
        if to.exists() {
            return Err(err(409, "EXISTS", "目标已存在"));
        }
        let _ = std::fs::create_dir_all(to.parent().unwrap_or(&ws));
        match std::fs::rename(&from, &to) {
            Ok(_) => {
                // 未保存缓存跟着改名
                let _ = std::fs::rename(cache_path_for(&from), cache_path_for(&to));
                app.log("rename", &format!("{} → {}", from_raw, to_raw));
                return Ok(json!({"ok": true, "from": from_raw, "to": to_raw}));
            }
            Err(e) => return Err(err(500, "IO", format!("重命名失败：{}", e))),
        }
    }

    if route == "delete" && method == "POST" {
        let rel = bs("path");
        let ws = app.ws();
        let Some(abs) = util::resolve_in(&ws, &rel) else {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        };
        if util::normalize_abs(&abs) == util::normalize_abs(&ws) {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        }
        let Ok(meta) = std::fs::symlink_metadata(&abs) else {
            return Err(err(404, "NOT_FOUND", "条目不存在"));
        };
        let is_dir = meta.is_dir();
        if !session::recycle(&abs) {
            return Err(err(500, "IO", "移入回收站失败（请检查回收站权限）"));
        }
        if !is_dir {
            let _ = std::fs::remove_file(cache_path_for(&abs));
        }
        app.log("delete", &format!("{}（已入回收站）", rel));
        return Ok(json!({"ok": true, "path": rel, "recycled": true}));
    }

    if route == "open" && method == "POST" {
        let rel = bs("path");
        let ws = app.ws();
        let Some(abs) = util::resolve_any(&ws, &rel, truthy_abs(body, "abs")) else {
            return Err(err(400, "BAD_PATH", "路径不在 workspace 内"));
        };
        let want_select = truthy_abs(body, "select");
        let meta = std::fs::metadata(&abs).ok();
        let mut target = abs.clone();
        let mut select_file = false;
        match &meta {
            Some(m) if m.is_file() => {
                if want_select {
                    select_file = true;
                } else {
                    target = abs.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| ws.clone());
                }
            }
            Some(_) => {} // 目录：直接打开
            None => {
                // 条目可能已被删除（如 git 已删除文件）：定位请求退化为打开父目录
                target = abs.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| ws.clone());
                if !target.is_dir() {
                    return Err(err(404, "NOT_FOUND", "条目不存在"));
                }
            }
        }
        let mut cmd = std::process::Command::new("explorer.exe");
        if select_file {
            cmd.arg(format!("/select,{}", target.display()));
        } else {
            cmd.arg(&target);
        }
        let _ = cmd.creation_flags(util::CREATE_NO_WINDOW).spawn();
        app.log(
            "open",
            &format!(
                "{}{}",
                rel,
                if select_file { "（资源管理器已定位选中文件）" } else { "（系统资源管理器已唤起）" }
            ),
        );
        return Ok(json!({"ok": true, "path": rel, "opener": "explorer.exe", "selected": select_file}));
    }

    /* ---------- LLM ---------- */

    if route == "llm" && method == "GET" {
        let cfg = app.load_llm();
        return Ok(json!({
            "ok": true, "baseUrl": cfg.base_url, "model": cfg.model,
            "apiKeySet": !cfg.api_key.is_empty(), "temperature": cfg.temperature,
        }));
    }

    if route == "llm" && method == "POST" {
        let mut cfg = app.load_llm();
        if !bs("baseUrl").trim().is_empty() {
            cfg.base_url = bs("baseUrl").trim().trim_end_matches('/').to_string();
        }
        if !bs("model").trim().is_empty() {
            cfg.model = bs("model").trim().to_string();
        }
        if body.get("apiKey").is_some() {
            cfg.api_key = bs("apiKey").trim().to_string();
        }
        if let Some(t) = body.get("temperature").and_then(|v| v.as_f64()) {
            cfg.temperature = t.clamp(0.0, 2.0);
        }
        app.save_llm(&cfg).map_err(|e| err(500, "IO", e.to_string()))?;
        app.log(
            "llm-cfg",
            &format!("已保存 LLM 配置：{} · {}", cfg.base_url, cfg.model),
        );
        return Ok(json!({
            "ok": true, "baseUrl": cfg.base_url, "model": cfg.model,
            "apiKeySet": !cfg.api_key.is_empty(),
        }));
    }

    if route == "llm/test" && method == "POST" {
        return llm::test(app);
    }

    if route == "llm/models" && method == "GET" {
        return Ok(llm::models(app));
    }

    /* ---------- 会话 ---------- */

    if route == "sessions" && method == "GET" {
        return Ok(session::list(app));
    }

    if route == "sessions" && method == "POST" {
        let name = bs("name");
        return Ok(session::create(app, &name));
    }

    if let Some(rest) = route.strip_prefix("sessions/") {
        let mut parts = rest.splitn(2, '/');
        let sid = parts.next().unwrap_or("");
        let action = parts
            .next()
            .map(|s| s.to_string())
            .unwrap_or_else(|| if method == "GET" { "get".into() } else { String::new() });
        match (action.as_str(), method) {
            ("get", "GET") => return session::get(app, sid),
            ("rename", "POST") => return session::rename(app, sid, &bs("name")),
            ("delete", "POST") => return session::delete(app, sid),
            ("focus", "POST") => return session::focus(app, sid, &bs("nodeId")),
            ("send", "POST") => {
                let parent = body
                    .get("parentId")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                return session::send(app, sid, parent, &bs("content"));
            }
            _ => {}
        }
    }

    /* ---------- 快捷键 / 运行环境 ---------- */

    if route == "shortcuts" && method == "GET" {
        return Ok(shortcuts::get(app));
    }

    /* ---------- 截图（全局热键，Rust 原生实现） ---------- */

    if route == "screencut" && method == "GET" {
        return Ok(screencut::status(app));
    }

    if route == "screencut" && method == "POST" {
        let action = bs("action");
        if action.is_empty() || action == "trigger" {
            return screencut::trigger(app);
        }
        return Err(err(400, "BAD_ACTION", "未知操作（支持 trigger）"));
    }

    if route == "runtime" && method == "GET" {
        let list = run::get(app);
        let items: Vec<Value> = list.iter().map(|r| r.to_json()).collect();
        return Ok(json!({
            "ok": true, "runtimes": items, "count": items.len(),
            "scannedAt": app.scanned_at.lock().unwrap().clone(),
            "configPath": "config/runtime.yml",
        }));
    }

    if route == "rescan" && method == "POST" {
        let list = run::scan(app);
        let items: Vec<Value> = list.iter().map(|r| r.to_json()).collect();
        return Ok(json!({
            "ok": true, "runtimes": items, "count": items.len(),
            "scannedAt": app.scanned_at.lock().unwrap().clone(),
            "configPath": "config/runtime.yml",
        }));
    }

    if route == "run" && method == "POST" {
        return run::run_file(app, &bs("path"), &bs("runtime"), truthy_abs(body, "abs"));
    }

    /* ---------- 终端 ---------- */

    if route == "term" && method == "POST" {
        let action = bs("action");
        match action.as_str() {
            "list" => {
                let list: Vec<Value> = app
                    .terms
                    .lock()
                    .unwrap()
                    .values()
                    .map(|t| t.to_json())
                    .collect();
                return Ok(json!({"ok": true, "sessions": list}));
            }
            "start" => {
                term_mod::reap(app);
                if app.terms.lock().unwrap().len() >= term_mod::TERM_MAX_SESSIONS {
                    return Err(err(
                        400,
                        "TOO_MANY",
                        format!(
                            "终端会话已达上限（{}），请先关闭一个（刷新页面可自动找回旧会话）",
                            term_mod::TERM_MAX_SESSIONS
                        ),
                    ));
                }
                let shell = if bs("shell") == "powershell" { "powershell" } else { "cmd" };
                let ws = app.ws();
                let mut cwd_abs = ws.clone();
                let mut cwd_rel = String::new();
                let sub = bs("cwd");
                if !sub.trim().is_empty() {
                    if let Some(abs) = util::resolve_in(&ws, sub.trim()) {
                        if abs.is_dir() {
                            cwd_abs = abs;
                            cwd_rel = sub.trim().to_string();
                        }
                    }
                }
                let origin = bs("origin");
                match term_mod::start(app, shell, &cwd_abs, &origin) {
                    Ok(t) => {
                        app.terms.lock().unwrap().insert(t.sid.clone(), t.clone());
                        return Ok(json!({
                            "ok": true, "sid": t.sid, "shell": t.shell,
                            "cwd": cwd_rel, "origin": t.origin,
                        }));
                    }
                    Err(e) => return Err(err(500, "IO", e)),
                }
            }
            "input" => {
                let sid = bs("sid");
                let Some(t) = app.terms.lock().unwrap().get(&sid).cloned() else {
                    return Err(err(404, "NO_SESSION", "会话不存在或已关闭"));
                };
                if t.exited.load(std::sync::atomic::Ordering::Relaxed) {
                    return Err(err(400, "EXITED", "进程已退出，请新建会话"));
                }
                let cmd = bs("cmd");
                if cmd.chars().count() > 8000 {
                    return Err(err(400, "TOO_LONG", "命令过长"));
                }
                return match term_mod::input(&t, &cmd) {
                    Ok(_) => Ok(json!({"ok": true})),
                    Err(e) => Err(err(400, "EXITED", e)),
                };
            }
            "output" => {
                let sid = bs("sid");
                let Some(t) = app.terms.lock().unwrap().get(&sid).cloned() else {
                    return Err(err(404, "NO_SESSION", "会话不存在或已关闭"));
                };
                let offset: usize = body
                    .get("offset")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(0);
                return Ok(term_mod::output(&t, offset));
            }
            "kill" => {
                let sid = bs("sid");
                // 先把 Arc 取出来再释放注册表锁：kill 内部还会再锁同一个表
                let target = app.terms.lock().unwrap().get(&sid).cloned();
                if let Some(t) = target {
                    term_mod::kill(app, &t);
                }
                return Ok(json!({"ok": true}));
            }
            _ => return Err(err(400, "BAD_ACTION", "未知终端操作")),
        }
    }

    /* ---------- 停止服务 ---------- */

    if route == "shutdown" && method == "POST" {
        app.log("shutdown", "收到停止服务请求");
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(120));
            for t in ["cmd", "powershell"] {
                let _ = t;
            }
            std::process::exit(0);
        });
        return Ok(json!({"ok": true, "note": "服务即将停止"}));
    }

    Err(err(404, "NOT_FOUND", "未知接口"))
}

/* ---------------- 文件树 ---------------- */

fn walk(ws: &Path, dir: &Path, depth: usize, budget: &mut i32) -> Vec<Value> {
    if depth > 12 {
        return Vec::new();
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut items: Vec<(String, bool, PathBuf)> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir && IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }
        if name.starts_with('.') && name != ".gitignore" {
            continue;
        }
        items.push((name, is_dir, e.path()));
    }
    items.sort_by(|a, b| match (a.1, b.1) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.0.to_lowercase().cmp(&b.0.to_lowercase()),
    });

    let mut out = Vec::new();
    for (name, is_dir, path) in items {
        if *budget <= 0 {
            break;
        }
        *budget -= 1;
        let rel = util::rel_to(ws, &path);
        if is_dir {
            let children = walk(ws, &path, depth + 1, budget);
            out.push(json!({"name": name, "path": rel, "dir": true, "children": children}));
        } else {
            let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            out.push(json!({"name": name, "path": rel, "dir": false, "size": size}));
        }
    }
    out
}

/* ---------------- Git / 懒加载树 辅助 ---------------- */

const GIT_TIMEOUT_MS: u64 = 20000;

fn git_exec(ws: &Path, args: &[&str]) -> util::ExecResult {
    let owned: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    util::exec_once("git", &owned, ws, GIT_TIMEOUT_MS)
}

/// git/show 专用：保留原始字节（按编码解码，与 read 接口同口径）；失败返回 None。
fn git_raw_bytes(ws: &Path, args: &[&str]) -> Option<Vec<u8>> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("git")
        .args(args)
        .current_dir(ws)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(out.stdout)
}

#[derive(Clone)]
struct GitStatic {
    ws: PathBuf,
    available: bool,
    is_repo: bool,
    root: String,
    prefix: String,
    version: String,
}

static GIT_STATIC: std::sync::OnceLock<std::sync::Mutex<Option<GitStatic>>> = std::sync::OnceLock::new();

fn git_static(ws: &Path) -> GitStatic {
    let cache = GIT_STATIC.get_or_init(|| std::sync::Mutex::new(None));
    {
        let g = cache.lock().unwrap();
        if let Some(c) = g.as_ref() {
            if c.ws == ws {
                return c.clone();
            }
        }
    }
    let mut info = GitStatic {
        ws: ws.to_path_buf(),
        available: true,
        is_repo: false,
        root: String::new(),
        prefix: String::new(),
        version: String::new(),
    };
    let ver = git_exec(ws, &["--version"]);
    if ver.exit != 0 {
        info.available = false;
    } else {
        info.version = ver.stdout.trim().to_string();
        let top = git_exec(ws, &["rev-parse", "--show-toplevel"]);
        if top.exit == 0 {
            info.is_repo = true;
            info.root = top.stdout.trim().replace('\\', "/").trim_end_matches('/').to_string();
            let ws_norm = ws.to_string_lossy().replace('\\', "/");
            let root_l = info.root.to_lowercase();
            let ws_l = ws_norm.to_lowercase();
            info.prefix = if ws_l == root_l {
                String::new()
            } else if ws_l.starts_with(&(root_l + "/")) {
                ws_norm[info.root.len() + 1..].to_string()
            } else {
                String::new()
            };
        }
    }
    *cache.lock().unwrap() = Some(info.clone());
    info
}

fn git_status_letter(x: char, y: char) -> &'static str {
    if x == '?' || y == '?' {
        "added"
    } else if x == 'D' || y == 'D' {
        "deleted"
    } else if x == 'R' || y == 'R' {
        "renamed"
    } else if x == 'A' || y == 'A' {
        "added"
    } else if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
        "unmerged"
    } else {
        "modified"
    }
}

/// 懒加载：只列一层目录（dir 节点带 hasChildren，不递归）；单层最多 2000 项。
fn list_level(ws: &Path, dir: &Path) -> Vec<Value> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut items: Vec<(String, bool, PathBuf)> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir && IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }
        if name.starts_with('.') && name != ".gitignore" {
            continue;
        }
        items.push((name, is_dir, e.path()));
    }
    items.sort_by(|a, b| match (a.1, b.1) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.0.to_lowercase().cmp(&b.0.to_lowercase()),
    });
    let mut out = Vec::new();
    for (name, is_dir, p) in items {
        if out.len() >= 2000 {
            break;
        }
        let rel = util::rel_to(ws, &p);
        if is_dir {
            let has_children = std::fs::read_dir(&p)
                .map(|rd| {
                    rd.flatten().any(|e| {
                        let n = e.file_name().to_string_lossy().to_string();
                        let d = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                        !(d && IGNORED_DIRS.contains(&n.as_str())) && (!n.starts_with('.') || n == ".gitignore")
                    })
                })
                .unwrap_or(false);
            out.push(json!({"name": name, "path": rel, "dir": true, "hasChildren": has_children}));
        } else {
            let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            out.push(json!({"name": name, "path": rel, "dir": false, "size": size}));
        }
    }
    out
}

/// 文件名搜索：递归扫描（深度/预算/结果数三重上限）。
fn find_scan(ws: &Path, dir: &Path, depth: usize, q: &str, exact: bool, budget: &mut i32, hits: &mut Vec<Value>) {
    if depth > 12 || hits.len() >= 200 || *budget <= 0 {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if *budget <= 0 || hits.len() >= 200 {
            break;
        }
        *budget -= 1;
        let name = e.file_name().to_string_lossy().to_string();
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir && IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }
        if name.starts_with('.') && name != ".gitignore" {
            continue;
        }
        let p = e.path();
        let rel = util::rel_to(ws, &p);
        if is_dir {
            find_scan(ws, &p, depth + 1, q, exact, budget, hits);
            continue;
        }
        let matched = if exact { name.to_lowercase() == q } else { rel.to_lowercase().contains(q) };
        if matched {
            hits.push(json!({"name": name, "path": rel}));
        }
    }
}

/* ---------------- 扩展系统（extensions/ 目录 + config/extensions.yml；与 node 版同语义） ---------------- */

/// 解析启用清单：`enabled:` 下的缩进行 `<id>: true|false`。
fn load_ext_enabled(app: &App) -> Vec<(String, bool)> {
    let mut out: Vec<(String, bool)> = Vec::new();
    let path = app.cfg_dir().join("extensions.yml");
    if let Ok(text) = std::fs::read_to_string(&path) {
        let mut inside = false;
        for raw in text.lines() {
            let t = raw.trim();
            if t.is_empty() || t.starts_with('#') { continue; }
            if !inside {
                if t == "enabled:" { inside = true; }
                continue;
            }
            // 缩进列表结束（回到顶格键）
            if !raw.starts_with(' ') && !raw.starts_with('-') { inside = false; continue; }
            let t = t.trim_start_matches('-').trim();
            let parts: Vec<&str> = t.splitn(2, ':').collect();
            if parts.len() == 2 {
                let id = parts[0].trim().trim_matches('"').to_string();
                let on = parts[1].trim().eq_ignore_ascii_case("true");
                if !id.is_empty() && !out.iter().any(|(k, _)| *k == id) {
                    out.push((id, on));
                }
            }
        }
    }
    out
}

fn save_ext_enabled(app: &App, map: &[(String, bool)]) {
    let mut text = String::new();
    text.push_str("# web-studio · 扩展启用清单（「帮助 → 扩展管理」或本文件控制启停；目录不存在 = 未安装）\r\n");
    text.push_str("# 缺失条目默认启用；改完即时生效（前端重新拉取 /api/extensions）\r\n");
    text.push_str("enabled:\r\n");
    for (id, on) in map {
        text.push_str(&format!("  {}: {}\r\n", id, if *on { "true" } else { "false" }));
    }
    let _ = std::fs::create_dir_all(app.cfg_dir());
    let _ = std::fs::write(app.cfg_dir().join("extensions.yml"), text);
}

/// 粗粒度 engine 检查：">=0.2" 与 VERSION（"0.2.0-rs"）主次位比较。
fn ext_engine_ok(spec: &str) -> bool {
    let spec = spec.trim();
    let need = match spec.strip_prefix(">=") {
        Some(rest) => rest.trim(),
        None => return true,
    };
    let have = crate::app::VERSION;
    let parse = |s: &str| -> Option<(u32, u32)> {
        let mut it = s.split(|c: char| !c.is_ascii_digit() && c != '.');
        let num = it.next().unwrap_or("");
        let mut parts = num.split('.');
        let major: u32 = parts.next().unwrap_or("0").parse().unwrap_or(0);
        let minor: u32 = parts.next().unwrap_or("0").parse().unwrap_or(0);
        Some((major, minor))
    };
    match (parse(need), parse(have)) {
        (Some(n), Some(h)) => h >= n,
        _ => true,
    }
}

/// 目录里是否存在合法的 manifest（目录名 = id；含 entry.client）。
fn ext_manifest(app: &App, id: &str) -> Option<Value> {
    if id.is_empty() || id.starts_with('.') || id.starts_with('_') { return None; }
    let mf = app.root.join("extensions").join(id).join("manifest.json");
    let text = std::fs::read_to_string(mf).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let mfid = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
    let client = v.pointer("/entry/client").and_then(|x| x.as_str()).unwrap_or("");
    if mfid == id && !client.is_empty() { Some(v) } else { None }
}

fn ext_known_id(app: &App, id: &str) -> bool {
    ext_manifest(app, id).is_some()
}

/// 扩展数据文件名安全：仅字母数字下划线连字符，杜绝越界写盘。
fn ext_data_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// 扫描 extensions/ 生成前端清单（GET /api/extensions 的 extensions 字段）。
fn ext_list(app: &App) -> Vec<Value> {
    let enabled_map = load_ext_enabled(app);
    let mut out: Vec<Value> = Vec::new();
    let dir = app.root.join("extensions");
    let entries = match std::fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(_) => return out,
    };
    let mut ids: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().to_string())
        .collect();
    ids.sort();
    for id in ids {
        let mf = match ext_manifest(app, &id) {
            Some(v) => v,
            None => continue,
        };
        let name = mf.get("name").and_then(|x| x.as_str()).unwrap_or(&id).to_string();
        let version = mf.get("version").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let description = mf.get("description").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let engine = mf.get("engine").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let entry = json!({
            "client": mf.pointer("/entry/client").and_then(|x| x.as_str()).unwrap_or(""),
            "style": mf.pointer("/entry/style").and_then(|x| x.as_str()).unwrap_or(""),
            "server": mf.pointer("/entry/server").and_then(|x| x.as_str()).unwrap_or(""),
        });
        let claims: Vec<String> = mf
            .get("claims")
            .and_then(|x| x.as_array())
            .map(|arr| arr.iter().filter_map(|c| c.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default();
        let contributes = mf.get("contributes").cloned().unwrap_or(json!({}));
        let engine_ok = ext_engine_ok(&engine);
        let mut on = engine_ok; // 未登记条目：engine 合规即默认启用
        if let Some((_, saved)) = enabled_map.iter().find(|(k, _)| *k == id) {
            on = *saved && engine_ok;
        }
        let reason = if !engine_ok {
            format!("主程序版本过低（engine {}）", engine)
        } else if !on {
            "手动停用".to_string()
        } else {
            String::new()
        };
        out.push(json!({
            "id": id, "name": name, "version": version, "description": description,
            "engine": engine, "entry": entry, "claims": claims, "contributes": contributes,
            "enabled": on, "reason": reason,
        }));
    }
    out
}

/* ---------------- 其它小工具 ---------------- */

fn cache_path_for(abs: &Path) -> PathBuf {
    let name = util::file_name_of(abs);
    abs.with_file_name(format!(".{}.studio-unsaved", name))
}

fn mtime_iso(m: &std::fs::Metadata) -> String {
    match m.modified() {
        Ok(t) => {
            let d = t
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            let secs = d.as_secs() as i64;
            let z = secs.div_euclid(86_400) + 719_468;
            let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
            let doe = z - era * 146_097;
            let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
            let y = yoe + era * 400;
            let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            let mp = (5 * doy + 2) / 153;
            let day = doy - (153 * mp + 2) / 5 + 1;
            let month = if mp < 10 { mp + 3 } else { mp - 9 };
            let year = if month <= 2 { y + 1 } else { y };
            let rem = secs.rem_euclid(86_400);
            format!(
                "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
                year,
                month,
                day,
                rem / 3600,
                (rem % 3600) / 60,
                rem % 60,
                d.subsec_millis()
            )
        }
        Err(_) => util::iso_now(),
    }
}

/* ---------------- 原生 Windows 对话框（文件夹 / 文件选择框共用底座） ---------------- */

/// 弹 WinForms 对话框：dialog_lines 为构造 $dlg 的语句，value_expr 为取结果的 PowerShell 表达式。
/// log_kind / err_label / ok_label 区分文件夹与文件两种调用（日志与错误文案）。
fn winforms_picker(
    app: &Arc<App>,
    log_kind: &str,
    err_label: &str,
    dialog_lines: &[&str],
    value_expr: &str,
    ok_label: &str,
) -> ApiResult {
    let cs = r#"using System; using System.Runtime.InteropServices;
public static class Fgp {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool f);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  public static IntPtr FindOwnedDialog(IntPtr ownerHwnd) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (GetWindow(h, 4) == ownerHwnd) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static bool ForceToFront(IntPtr h) {
    SetWindowPos(h, (IntPtr)(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010);
    IntPtr fg = GetForegroundWindow();
    uint fgPid;
    uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out fgPid);
    uint myThread = GetCurrentThreadId();
    bool attached = fgThread != 0 && fgThread != myThread && AttachThreadInput(fgThread, myThread, true);
    bool ok = SetForegroundWindow(h);
    if (!ok) BringWindowToTop(h);
    if (attached) AttachThreadInput(fgThread, myThread, false);
    return ok;
  }
}"#;

    let mut script: Vec<String> = vec![
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8".to_string(),
        "try {".to_string(),
        "  Add-Type -AssemblyName System.Windows.Forms".to_string(),
        format!("  Add-Type -TypeDefinition '{}'", cs),
        "  $owner = New-Object System.Windows.Forms.Form".to_string(),
        "  $owner.TopMost = $true".to_string(),
        "  $owner.ShowInTaskbar = $false".to_string(),
        "  $owner.Size = New-Object System.Drawing.Size(1,1)".to_string(),
        "  $owner.StartPosition = \"Manual\"".to_string(),
        "  $owner.Location = New-Object System.Drawing.Point(-32000,-32000)".to_string(),
        "  $owner.Show()".to_string(),
        "  [System.Windows.Forms.Application]::DoEvents()".to_string(),
    ];
    for l in dialog_lines {
        script.push(l.to_string());
    }
    script.extend(
        [
            "  $global:pumpOwner = $owner",
            "  $global:pumpRounds = 0",
            "  $pump = New-Object System.Windows.Forms.Timer",
            "  $global:pumpTimer = $pump",
            "  $pump.Interval = 400",
            "  $pump.Add_Tick({",
            "    $global:pumpRounds++",
            "    $h = [Fgp]::FindOwnedDialog($global:pumpOwner.Handle)",
            "    if ($h -ne [IntPtr]::Zero) { [Fgp]::ForceToFront($h) | Out-Null }",
            "    if ($global:pumpRounds -ge 10) { $global:pumpTimer.Stop() }",
            "  })",
            "  $pump.Start()",
            "  [void]$dlg.ShowDialog($owner)",
            "  $pump.Stop()",
            "  $owner.Close()",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    script.push(format!("  Write-Output ('PICKPATH:' + ({}))", value_expr));
    script.extend(
        [
            "} catch {",
            "  Write-Output ('PICKERROR:' + $_.Exception.Message)",
            "  exit 1",
            "}",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    let script = script.join("\n");

    let cwd = app.ws();
    let res = util::exec_once(
        "powershell",
        &[
            "-NoProfile".into(),
            "-STA".into(),
            "-ExecutionPolicy".into(),
            "Bypass".into(),
            "-Command".into(),
            script,
        ],
        &cwd,
        180_000,
    );
    let line = res.stdout.lines().last().unwrap_or("").trim().to_string();
    if let Some(p) = line.strip_prefix("PICKPATH:") {
        let p = p.trim();
        if p.is_empty() {
            return Ok(json!({"ok": true, "cancelled": true}));
        }
        app.log(log_kind, &format!("{}：{}", ok_label, p));
        return Ok(json!({"ok": true, "path": p}));
    }
    if let Some(e) = line.strip_prefix("PICKERROR:") {
        let stderr = if res.stderr.trim().is_empty() {
            String::new()
        } else {
            format!(" | PowerShell stderr: {}", res.stderr.chars().take(300).collect::<String>())
        };
        app.log(&format!("{}-err", log_kind), &format!("选择器无法打开：{}{}", e, stderr));
        return Err(err(502, "PICK_FAIL", format!("{}无法打开：{}{}", err_label, e, stderr)));
    }
    if res.timed_out {
        return Err(err(502, "PICK_FAIL", format!("{}无法打开：已超时（180 秒）", err_label)));
    }
    Err(err(
        502,
        "PICK_FAIL",
        format!("{}无法打开：退出码 {}", err_label, res.exit),
    ))
}
