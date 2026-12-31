//! studio.exe —— web-studio 的本地 Rust 版启动器 + 服务端。
//!
//! 首开逻辑：
//!   1. 探测 http://127.0.0.1:14999/api/ping（带 X-Studio: 1）；
//!   2. 已在运行（node 版或本 exe）→ 直接开窗使用，不重复起服务；
//!   3. 未运行 → 绑定 14999，内嵌前端 + Rust 服务端，再开窗。
//!
//! 数据目录 = exe 所在目录（可用 STUDIO_HOME 覆盖），因此把 exe 放进 web-studio 根目录时，
//! 与 node 版共用同一份 workspace/ 与 config/。

#![windows_subsystem = "windows"]

mod api;
mod app;
mod http;
mod llm;
mod run;
mod screencut;
mod session;
mod shortcuts;
mod term;
mod util;

use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;

use app::App;

fn main() {
    let mut port: u16 = std::env::var("STUDIO_PORT")
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .unwrap_or(14999);
    let mut stop = false;
    let mut no_window = false;
    let mut snip = false;
    let mut snip_port: u16 = 14998;
    let mut parent_pid: u32 = 0;
    // 双击关联文件时，系统多以 `studio.exe "C:\path\file.md"` 方式拉起；收集全部实存文件参数
    let mut files: Vec<String> = Vec::new();
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--stop" => stop = true,
            "--no-window" => no_window = true,
            "--snip" => snip = true,
            "--snip-port" => {
                if let Some(v) = args.next() {
                    if let Ok(p) = v.parse() {
                        snip_port = p;
                    }
                }
            }
            "--parent-pid" => {
                if let Some(v) = args.next() {
                    if let Ok(p) = v.parse() {
                        parent_pid = p;
                    }
                }
            }
            "--port" => {
                if let Some(v) = args.next() {
                    if let Ok(p) = v.parse() {
                        port = p;
                    }
                }
            }
            _ => {
                if !a.starts_with('-')
                    && std::fs::metadata(&a).map(|m| m.is_file()).unwrap_or(false)
                {
                    files.push(a);
                }
            }
        }
    }

    let root = data_root();
    let app = Arc::new(App::new(root.clone()));

    // 截图助手模式：只跑截图子系统，不起主服务不开窗（node 版服务自动拉起）
    if snip {
        run_snip_helper(app, snip_port, parent_pid);
        return;
    }

    if files.is_empty() {
        app.log(
            "boot",
            &format!(
                "studio {} 启动：数据目录 {} · 端口 {}",
                app::VERSION,
                root.display(),
                port
            ),
        );
    } else {
        app.log(
            "boot",
            &format!(
                "studio {} 启动（命令行要求打开 {} 个文件）：数据目录 {} · 端口 {}",
                app::VERSION,
                files.len(),
                root.display(),
                port
            ),
        );
    }

    if stop {
        let ok = post_shutdown(port);
        app.log(
            "stop",
            &format!("--stop：{}", if ok { "已请求停止" } else { "服务未响应" }),
        );
        return;
    }

    // 1) 已有服务（node 版或上一个实例）：单实例协作——
    //    把命令行文件推入服务队列；若已有活跃窗口（10s 内有界面心跳）则聚焦原窗口，不开新窗。
    if let Some(ver) = util::probe_studio(port, Duration::from_millis(800)) {
        app.log(
            "reuse",
            &format!("检测到 127.0.0.1:{} 已在运行（v{}），直接使用", port, ver),
        );
        reuse_existing(&app, port, &files, no_window);
        return;
    }

    // 2) 未运行：绑定端口后自己起服务
    let listener = match std::net::TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(e) => {
            // 同时打开多个文件时，另一个 studio 实例可能刚绑走端口：
            // 重试探测，是 studio 服务则转复用流程（不报错、不开窗，文件交给已有实例）
            let mut ver = None;
            for _ in 0..6 {
                std::thread::sleep(Duration::from_millis(400));
                if let Some(v) = util::probe_studio(port, Duration::from_millis(600)) {
                    ver = Some(v);
                    break;
                }
            }
            if let Some(v) = ver {
                app.log(
                    "reuse",
                    &format!("端口刚被另一 studio 实例接管（v{}），转复用", v),
                );
                reuse_existing(&app, port, &files, no_window);
                return;
            }
            let text = format!(
                "端口 {} 已被占用且不是 web-studio 服务：{}\n\n可设置环境变量 STUDIO_PORT 换一个端口。\n日志：{}",
                port,
                e,
                app.log_path.display()
            );
            app.log("bind-err", &text);
            util::msgbox("studio 无法启动", &text);
            return;
        }
    };
    if let Err(e) = listener.set_nonblocking(true) {
        app.log("listen-err", &e.to_string());
    }
    serve(app, listener, port, no_window, files);
}

fn serve(app: Arc<App>, listener: std::net::TcpListener, port: u16, no_window: bool, files: Vec<String>) {
    let _ = std::fs::create_dir_all(app.default_workspace());
    app.apply_workspace_at_boot();
    shortcuts::ensure_file(&app);
    app.ensure_llm_file();
    screencut::ensure_file(&app);

    // 冷启动自起服务：命令行文件预置进队列，界面起来后轮询拿走（窗口用基址即可）
    if !files.is_empty() {
        *app.pending_opens.lock().unwrap() = files.clone();
        app.log(
            "open-queue",
            &format!("预置 {} 个命令行文件，界面启动后自动打开", files.len()),
        );
    }

    // 后台：扫描 PATH 运行环境
    {
        let a = app.clone();
        std::thread::spawn(move || {
            run::scan(&a);
        });
    }
    // 后台：终端会话回收
    {
        let a = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(60));
            term::reap(&a);
        });
    }
    // 后台：截图（全局热键 Ctrl+F1，服务在线期间生效）
    {
        let a = app.clone();
        std::thread::spawn(move || {
            screencut::run(a);
        });
    }
    // 后台：稍等服务起来再开窗（文件已预置队列，窗口用基址）
    if !no_window {
        // 本实例将开窗：先认领，避免同时启动的其他实例重复开窗
        *app.ui_claimed_at.lock().unwrap() = Some(std::time::Instant::now());
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            // 已有 studio 窗口（心跳可能尚未上线）则不新开，直接置前最大化
            if !studio_window_exists() {
                open_window(port, &[]);
            }
            // 已有窗口可能是死窗（无心跳）：等不到上线就强制开新窗
            if !wait_ui_alive(port, 12) {
                open_window(port, &[]);
            }
            // Edge 建窗慢 / 复用旧窗口时最大化参数可能不生效：多次重试置前 + 最大化
            focus_studio_windows_retry();
        });
    }

    app.log(
        "serve",
        &format!(
            "界面地址 http://127.0.0.1:{}/ · 工作目录 {}{}",
            port,
            app.ws().display(),
            if files.is_empty() {
                String::new()
            } else {
                format!("（将在窗口中打开 {} 个文件）", files.len())
            }
        ),
    );

    let rt = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            util::msgbox("studio 无法启动", &format!("创建运行时失败：{}", e));
            return;
        }
    };
    rt.block_on(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(l) => l,
            Err(e) => {
                app.log("listen-err", &e.to_string());
                return;
            }
        };
        let router = http::build_router(app.clone());
        if let Err(e) = axum::serve(listener, router).await {
            app.log("serve-err", &e.to_string());
        }
    });
}

/// 复用已运行服务：推文件入队 → 等窗口上线 → 置前最大化；确实无窗口才开新窗。
/// 宽限等待防止同时打开多个文件时多个实例各自开窗（首个实例可能正在开窗）。
fn reuse_existing(app: &App, port: u16, files: &[String], no_window: bool) {
    // 先推队列（旧版服务无此接口时 push_ok=false，回退用 ?open= URL 开窗）
    let mut push_ok = true;
    if !files.is_empty() {
        push_ok = post_open_queue(port, files);
        app.log(
            "open-push",
            &format!(
                "向已运行服务推送 {} 个待打开文件：{}",
                files.len(),
                if push_ok { "成功" } else { "失败（接口不支持，改用 URL 参数）" }
            ),
        );
    }
    let mut ui_alive = probe_ui_alive(port);
    if !ui_alive {
        // 首个实例冷启动开窗约需 0.5~3s：等它上线，避免重复开窗
        for _ in 0..6 {
            std::thread::sleep(Duration::from_millis(500));
            if probe_ui_alive(port) {
                ui_alive = true;
                break;
            }
        }
    }
    if ui_alive {
        app.log(
            "reuse",
            "检测到界面窗口在线：聚焦现有窗口，不新开（待打开文件已进入队列，窗口内自动打开）",
        );
        focus_studio_windows_retry();
        return;
    }
    if !no_window {
        // 向服务认领开窗权：另一实例已认领 / 窗口在线 → 不新开，只置前
        let claimed = post_ui_claim(port);
        if claimed {
            let urls: &[String] = if push_ok { &[] } else { files };
            if !studio_window_exists() {
                open_window(port, urls);
            }
            // 已有窗口可能是死窗（冻结/断连、无心跳）：等它上线，等不到就强制开新窗
            if !wait_ui_alive(port, 12) {
                open_window(port, urls);
            }
        }
        focus_studio_windows_retry();
    }
}

/// 轮询等待界面心跳上线（窗口可能正在加载）；rounds 次×500ms。
fn wait_ui_alive(port: u16, rounds: u32) -> bool {
    for _ in 0..rounds {
        if probe_ui_alive(port) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    probe_ui_alive(port)
}

/// 数据根目录：默认 exe 所在目录（便携），可用 STUDIO_HOME 指定。
fn data_root() -> PathBuf {
    if let Ok(v) = std::env::var("STUDIO_HOME") {
        if !v.trim().is_empty() {
            return PathBuf::from(v.trim());
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

/* ---------------- 截图助手模式（--snip） ---------------- */

/// 只跑截图子系统（全局热键 + 框选 + 剪贴板/缓存），不起主服务、不开窗。
/// node 版服务启动时自动拉起本模式，让 Ctrl+F1 截图在两版服务下都可用；
/// 另监听本地触发端口（默认 14998）供 node 版代理 /api/screencut；父进程退出时自动退出。
fn run_snip_helper(app: Arc<App>, port: u16, parent_pid: u32) {
    screencut::ensure_file(&app);
    // 触发端口已被占用 = 已有助手在跑（全局热键唯一）→ 本实例退出
    let listener = match std::net::TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(_) => {
            app.log("screencut", "截图助手已在运行（触发端口被占用），本实例退出");
            return;
        }
    };
    let _ = listener.set_nonblocking(true);
    app.log(
        "screencut",
        &format!("截图助手模式（--snip）：触发端口 {} · 父进程 {}", port, parent_pid),
    );

    // 父进程守护：node 服务退出（含崩溃）时自动退出，避免残留全局热键
    if parent_pid != 0 {
        std::thread::spawn(move || unsafe {
            use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
            use windows_sys::Win32::System::Threading::{
                OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
            };
            let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, parent_pid);
            if h.is_null() {
                std::process::exit(0);
            }
            while WaitForSingleObject(h, 3000) != WAIT_OBJECT_0 {}
            CloseHandle(h);
            std::process::exit(0);
        });
    }

    // 迷你触发服务（node 版 /api/screencut 代理到这里）
    {
        let a = app.clone();
        std::thread::spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_multi_thread().enable_all().build() else { return };
            rt.block_on(async move {
                let Ok(l) = tokio::net::TcpListener::from_std(listener) else { return };
                let router = axum::Router::new()
                    .route("/status", axum::routing::get(snip_status))
                    .route("/trigger", axum::routing::post(snip_trigger))
                    .with_state(a);
                let _ = axum::serve(l, router).await;
            });
        });
    }

    // 热键注册必须在带消息泵的线程上 → 主线程跑截图消息循环直到进程退出
    screencut::run(app);
}

fn snip_head_ok(headers: &axum::http::HeaderMap) -> bool {
    headers.get("x-studio").and_then(|v| v.to_str().ok()) == Some("1")
}

async fn snip_status(
    headers: axum::http::HeaderMap,
    axum::extract::State(app): axum::extract::State<Arc<App>>,
) -> axum::Json<serde_json::Value> {
    if !snip_head_ok(&headers) {
        return axum::Json(json!({"ok": false, "code": "FORBIDDEN", "message": "缺少 X-Studio 请求头"}));
    }
    axum::Json(screencut::status(&app))
}

async fn snip_trigger(
    headers: axum::http::HeaderMap,
    axum::extract::State(app): axum::extract::State<Arc<App>>,
) -> (axum::http::StatusCode, axum::Json<serde_json::Value>) {
    if !snip_head_ok(&headers) {
        return (
            axum::http::StatusCode::FORBIDDEN,
            axum::Json(json!({"ok": false, "code": "FORBIDDEN", "message": "缺少 X-Studio 请求头"})),
        );
    }
    match screencut::trigger(&app) {
        Ok(v) => (axum::http::StatusCode::OK, axum::Json(v)),
        Err((code, ecode, msg)) => (
            axum::http::StatusCode::from_u16(code).unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
            axum::Json(json!({"ok": false, "code": ecode, "message": msg})),
        ),
    }
}

/// 界面 URL：无文件 → 根路径；带文件 → ?open=<percent 编码的绝对路径>（中文/空格均安全）。
fn ui_url(port: u16, files: &[String]) -> String {
    if files.is_empty() {
        return format!("http://127.0.0.1:{}/", port);
    }
    let qs: Vec<String> = files
        .iter()
        .map(|f| format!("open={}", pct_encode(f)))
        .collect();
    format!("http://127.0.0.1:{}/?{}", port, qs.join("&"))
}

/// 仅保留 URL 安全的未保留字符，其余按 UTF-8 字节 percent 编码。
fn pct_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// 打开 UI 窗口：优先 Edge 应用模式（无地址栏，像桌面应用），否则退回默认浏览器。
fn open_window(port: u16, files: &[String]) {
    let url = ui_url(port, files);
    let edges = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ];
    for e in edges {
        if Path::new(e).exists() {
            let app_arg = format!("--app={}", url);
            let spawned = std::process::Command::new(e)
                .args([app_arg.as_str(), "--start-maximized"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .creation_flags(util::CREATE_NO_WINDOW)
                .spawn();
            if spawned.is_ok() {
                return;
            }
        }
    }
    // 用户级安装 Edge（%LocalAppData%）
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let e = Path::new(&local).join("Microsoft").join("Edge").join("Application").join("msedge.exe");
        if e.exists() {
            let app_arg = format!("--app={}", url);
            let spawned = std::process::Command::new(&e)
                .args([app_arg.as_str(), "--start-maximized"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .creation_flags(util::CREATE_NO_WINDOW)
                .spawn();
            if spawned.is_ok() {
                return;
            }
        }
    }
    let _ = std::process::Command::new("cmd")
        .args(["/c", "start", "", &url])
        .creation_flags(util::CREATE_NO_WINDOW)
        .spawn();
}

/// 本地发送 POST /api/shutdown（--stop 用）。
fn post_shutdown(port: u16) -> bool {
    let addr = format!("127.0.0.1:{}", port);
    let Ok(sa) = addr.parse::<std::net::SocketAddr>() else {
        return false;
    };
    let mut s = match TcpStream::connect_timeout(&sa, Duration::from_millis(800)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let req = format!(
        "POST /api/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Studio: 1\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
        port
    );
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let mut raw = Vec::new();
    let mut buf = [0u8; 1024];
    loop {
        match s.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > 8192 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&raw).contains(" 200 ")
}

/* ---------------- 单实例协作：HTTP 工具与窗口聚焦 ---------------- */

/// 向已运行服务 POST /api/open-queue，把命令行文件推给已有界面打开。
fn post_open_queue(port: u16, files: &[String]) -> bool {
    let body = serde_json::json!({ "files": files }).to_string();
    let req = format!(
        "POST /api/open-queue HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Studio: 1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        port,
        body.as_bytes().len(),
        body
    );
    http_roundtrip(port, &req).map(|raw| String::from_utf8_lossy(&raw).contains(" 200 ")).unwrap_or(false)
}

/// GET /api/alive → uiAlive（10s 内有界面心跳即视为窗口在线）。
fn probe_ui_alive(port: u16) -> bool {
    let req = format!(
        "GET /api/alive HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Studio: 1\r\nConnection: close\r\n\r\n",
        port
    );
    let Some(raw) = http_roundtrip(port, &req) else {
        return false;
    };
    let text = String::from_utf8_lossy(&raw);
    let body = text.split("\r\n\r\n").nth(1).unwrap_or("");
    serde_json::from_str::<serde_json::Value>(body)
        .map(|v| v.get("uiAlive").and_then(|x| x.as_bool()).unwrap_or(false))
        .unwrap_or(false)
}

fn http_roundtrip(port: u16, req: &str) -> Option<Vec<u8>> {
    let addr = format!("127.0.0.1:{}", port);
    let sa: std::net::SocketAddr = addr.parse().ok()?;
    let mut s = TcpStream::connect_timeout(&sa, Duration::from_millis(800)).ok()?;
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    s.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match s.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > 64 * 1024 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    Some(raw)
}

/// 把标题含「web-studio」的可见顶层窗口最大化并置前（单实例：聚焦已有界面窗口）。
fn focus_studio_windows() {
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows(Some(focus_enum_proc), 0);
    }
}

/// ~8s 内多次重试置前 + 最大化：覆盖 Edge 建窗慢、复用旧窗口忽略最大化参数、
/// 窗口状态随后被浏览器恢复等情况。
fn focus_studio_windows_retry() {
    for delta in [0u64, 800, 800, 1400, 2000, 3000] {
        if delta > 0 {
            std::thread::sleep(Duration::from_millis(delta));
        }
        focus_studio_windows();
    }
}

/// 是否已有可见的 studio 界面窗口（标题含 web-studio）。
fn studio_window_exists() -> bool {
    extern "system" fn exists_proc(
        hwnd: windows_sys::Win32::Foundation::HWND,
        l: windows_sys::Win32::Foundation::LPARAM,
    ) -> windows_sys::Win32::Foundation::BOOL {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowTextW, IsWindowVisible};
        unsafe {
            if IsWindowVisible(hwnd) != 0 {
                let mut buf = [0u16; 512];
                let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), 512);
                if n > 0 && String::from_utf16_lossy(&buf[..n as usize]).contains("web-studio") {
                    *(l as *mut bool) = true;
                    return 0; // 找到即停
                }
            }
            1
        }
    }
    let mut found = false;
    unsafe {
        windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows(
            Some(exists_proc),
            &mut found as *mut bool as windows_sys::Win32::Foundation::LPARAM,
        );
    }
    found
}

/// POST /api/ui-claim：认领开窗权（claimed=true 才允许开窗）。旧版服务无此接口时默认允许。
fn post_ui_claim(port: u16) -> bool {
    let req = format!(
        "POST /api/ui-claim HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Studio: 1\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
        port
    );
    match http_roundtrip(port, &req) {
        Some(raw) => {
            let text = String::from_utf8_lossy(&raw);
            let body = text.split("\r\n\r\n").nth(1).unwrap_or("");
            serde_json::from_str::<serde_json::Value>(body)
                .map(|v| v.get("claimed").and_then(|x| x.as_bool()).unwrap_or(true))
                .unwrap_or(true)
        }
        None => true,
    }
}

extern "system" fn focus_enum_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    _l: windows_sys::Win32::Foundation::LPARAM,
) -> windows_sys::Win32::Foundation::BOOL {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowTextW, IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindowAsync,
    };
    unsafe {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut buf = [0u16; 512];
        let n = GetWindowTextW(hwnd, buf.as_mut_ptr(), 512);
        if n <= 0 {
            return 1;
        }
        let title = String::from_utf16_lossy(&buf[..n as usize]);
        if title.contains("web-studio") {
            // 最小化先还原；不能用 SW_RESTORE 处理已最大化窗口（会被还原成旧尺寸），
            // 统一 SW_MAXIMIZE 保证打开文件时窗口全屏
            if IsIconic(hwnd) != 0 {
                ShowWindowAsync(hwnd, 9); // SW_RESTORE
            }
            ShowWindowAsync(hwnd, 3); // SW_MAXIMIZE（已最大化时为空操作）
            SetForegroundWindow(hwnd);
        }
        1
    }
}
