//! HTTP 层：内嵌前端静态资源 + /api 单入口分发（业务实现全在 api 模块，同步执行）。

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;

use crate::api;
use crate::app::App;
use crate::util;

const INDEX_HTML: &[u8] = include_bytes!("../../public/index.html");
const APP_JS: &[u8] = include_bytes!("../../public/app.js");
const STYLE_CSS: &[u8] = include_bytes!("../../public/style.css");

/// 前端构建指纹（内嵌三资源的 FNV-1a 哈希）：exe 重编后指纹变化，
/// 在线旧窗口经 open-queue 轮询发现并自动刷新，避免单实例置前的旧窗口一直跑旧版 JS。
pub fn build_token() -> &'static str {
    static TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    TOKEN.get_or_init(|| {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for b in INDEX_HTML.iter().chain(APP_JS.iter()).chain(STYLE_CSS.iter()) {
            h ^= *b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        format!("{:016x}", h)
    })
}

pub fn build_router(app: Arc<App>) -> Router {
    Router::new()
        .route("/api/{*rest}", any(api_entry))
        .route("/", get(index))
        .route("/index.html", get(index))
        .route("/app.js", get(app_js))
        .route("/style.css", get(style_css))
        .route("/ext/{*rest}", get(ext_asset))
        .route("/ext-art/{*rest}", get(ext_art_asset))
        .fallback(any(not_found))
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024))
        .with_state(app)
}

fn asset(content_type: &str, bytes: &'static [u8]) -> Response {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, content_type.to_string()),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
        bytes,
    )
        .into_response()
}

async fn index() -> Response {
    asset("text/html; charset=utf-8", INDEX_HTML)
}

async fn app_js() -> Response {
    asset("text/javascript; charset=utf-8", APP_JS)
}

async fn style_css() -> Response {
    asset("text/css; charset=utf-8", STYLE_CSS)
}

/* ---------------- 扩展静态资源（磁盘 extensions/<id>/ 目录，不编进 exe；与 node 版同一目录） ---------------- */

fn ext_mime(ext: &str) -> &'static str {
    match ext {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "properties" | "txt" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "gif" => "image/gif",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" | "cur" => "image/x-icon",
        "bmp" => "image/bmp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "eot" => "application/vnd.ms-fontobject",
        "wasm" => "application/wasm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

async fn ext_asset(State(app): State<Arc<App>>, axum::extract::Path(rest): axum::extract::Path<String>) -> Response {
    serve_ext_path(&app, &rest)
}

/// /ext/<id>/<相对路径>：静态托管 extensions/<id>/ 下的资源（拒隐藏段、拒越界；目录回退 index.html）。
fn serve_ext_path(app: &App, rel: &str) -> Response {
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        return json_response(404, serde_json::json!({"ok": false, "code": "NOT_FOUND", "message": "扩展资源不存在（请确认 extensions/ 目录已就位）"}));
    }
    let (id, path) = match rel.find('/') {
        Some(i) => (&rel[..i], &rel[i + 1..]),
        None => (rel, "index.html"),
    };
    let path = if path.is_empty() { "index.html" } else { path };
    if id.is_empty() || id.starts_with('.') || id.starts_with('_') || id.contains("..") {
        return json_response(404, serde_json::json!({"ok": false, "code": "NOT_FOUND", "message": "扩展资源不存在"}));
    }
    // 拒绝隐藏文件 / 路径穿越
    if path.split('/').any(|s| s.starts_with('.') || s == "..") {
        return json_response(404, serde_json::json!({"ok": false, "code": "NOT_FOUND", "message": "文件不存在"}));
    }
    let root = app.root.join("extensions").join(id);
    let abs = util::normalize_abs(&root.join(path));
    if !util::path_starts_with(&abs, &root) {
        return json_response(403, serde_json::json!({"ok": false, "code": "FORBIDDEN", "message": "越界路径"}));
    }
    let abs = if abs.is_dir() { abs.join("index.html") } else { abs };
    match std::fs::read(&abs) {
        Ok(bytes) => {
            let ext = abs.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, ext_mime(&ext).to_string()),
                    (header::CACHE_CONTROL, "no-store".to_string()),
                ],
                bytes,
            )
                .into_response()
        }
        Err(_) => json_response(404, serde_json::json!({"ok": false, "code": "NOT_FOUND", "message": format!("扩展资源不存在（请确认 extensions/{}/ 目录已就位）", id)})),
    }
}

/* ---------------- 本地素材包（卡图等）：config/ext-art/<id>/ ----------------
   本机自用、不随仓库与发布包分发（已 gitignore）；只放行图片扩展名，
   缺图返回 404，由应用侧兜底占位，功能不受影响。与 node 版同一目录同一口径。 */

fn art_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

async fn ext_art_asset(
    State(app): State<Arc<App>>,
    axum::extract::Path(rest): axum::extract::Path<String>,
) -> Response {
    let nf = || {
        json_response(
            404,
            serde_json::json!({"ok": false, "code": "NOT_FOUND", "message": "本地素材未安装"}),
        )
    };
    let rel = rest.trim_start_matches('/');
    let (id, path) = match rel.find('/') {
        Some(i) => (&rel[..i], &rel[i + 1..]),
        None => return nf(),
    };
    if id.is_empty()
        || id.len() > 64
        || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return nf();
    }
    if path.is_empty() || path.split('/').any(|s| s.is_empty() || s.starts_with('.') || s == "..") {
        return nf();
    }
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match art_mime(&ext) {
        Some(m) => m,
        None => {
            return json_response(
                403,
                serde_json::json!({"ok": false, "code": "FORBIDDEN", "message": "本地素材目录只放行图片"}),
            )
        }
    };
    let root = app.cfg_dir().join("ext-art").join(id);
    let abs = util::normalize_abs(&root.join(path));
    if !util::path_starts_with(&abs, &root) {
        return json_response(
            403,
            serde_json::json!({"ok": false, "code": "FORBIDDEN", "message": "越界路径"}),
        );
    }
    match std::fs::read(&abs) {
        Ok(bytes) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, mime.to_string()),
                (header::CACHE_CONTROL, "no-store".to_string()),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => nf(),
    }
}

async fn not_found(uri: Uri) -> Response {
    let body = serde_json::json!({
        "ok": false, "code": "NOT_FOUND",
        "message": format!("文件不存在：{}", uri.path()),
    });
    json_response(404, body)
}

fn json_response(status: u16, body: serde_json::Value) -> Response {
    let text = body.to_string();
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8".to_string()),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
        text,
    )
        .into_response()
}

async fn api_entry(
    State(app): State<Arc<App>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if headers.get("x-studio").and_then(|v| v.to_str().ok()) != Some("1") {
        return json_response(
            403,
            serde_json::json!({"ok": false, "code": "FORBIDDEN", "message": "缺少 X-Studio 请求头"}),
        );
    }

    let raw_route = uri.path().trim_start_matches("/api/");
    let route = util::pct_decode(raw_route);
    let query: HashMap<String, String> = util::parse_query(uri.query());
    let parsed: serde_json::Value = if body.is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_slice(&body).unwrap_or_else(|_| serde_json::json!({}))
    };
    let m = method.as_str().to_string();

    // 图片原始字节：二进制响应（不走 JSON 分发）
    if route == "raw" && m == "GET" {
        let app2 = app.clone();
        let q2 = query.clone();
        let joined = tokio::task::spawn_blocking(move || api::raw_image(&app2, &q2)).await;
        return match joined {
            Ok(Ok((mime, bytes))) => (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, mime.to_string()),
                    (header::CACHE_CONTROL, "no-store".to_string()),
                ],
                bytes,
            )
                .into_response(),
            Ok(Err((status, code, message))) => json_response(
                status,
                serde_json::json!({"ok": false, "code": code, "message": message}),
            ),
            Err(e) => json_response(
                500,
                serde_json::json!({"ok": false, "code": "INTERNAL", "message": e.to_string()}),
            ),
        };
    }

    let app2 = app.clone();
    let joined = tokio::task::spawn_blocking(move || api::handle(&app2, &m, &route, &query, &parsed))
        .await;

    match joined {
        Ok((status, value)) => json_response(status, value),
        Err(e) => json_response(
            500,
            serde_json::json!({"ok": false, "code": "INTERNAL", "message": e.to_string()}),
        ),
    }
}

/// 请求日志（暂未接入 axum middleware，保留备用）。
#[allow(dead_code)]
pub fn log_request(app: &App, method: &str, path: &str, status: u16) {
    if path.starts_with("/api/term") && path.contains("output") {
        return; // 终端轮询太频繁
    }
    app.log("http", &format!("{} {} → {}", method, path, status));
}

