//! 截图（Snipaste 式）：全局热键（默认 Ctrl+F1）→ 冻结全屏 → 拖框选区 → 自动处理。
//!
//! 流程：
//!   1. 后台线程注册 RegisterHotKey（服务在线期间全局生效，与前端页面无关）；
//!   2. 触发时 GDI BitBlt 抓取整个虚拟屏幕（多显示器），生成「原图 + 50% 暗化图」两份 DIB；
//!   3. 弹出无边框置顶覆盖窗显示冻结画面，拖动鼠标框选（带放大镜、尺寸标注），Esc / 右键取消；
//!   4. 松开左键进入确认态：工具面板可选方框 / 圆角框 / 圆框 / 直线 / 虚线 / 波浪线 / 单向·双向箭头 / 打码 / 文本 / 符号，
//!      颜色 / 线宽 / 打码块大小 / 字号可调（Ctrl+Z 撤销），再另存为 / 复制到剪贴板 / 取消；
//!      askAfterSnip: false 时跳过确认态，直接按配置写缓存 + 进剪贴板 / 另存。
//!
//! 配置（首次启动生成 config/screencut.yml，改动即时生效，无需重启）：
//!   enabled / hotkey / cachePath / clipboard / savePath
//!   hotkey 变更在下一次触发时自动重注册。
//!
//! 另提供 /api/screencut：GET 查看状态，POST {action:"trigger"} 从前端触发。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::app::App;
use crate::util;

use windows_sys::Win32::Foundation::{GetLastError, GlobalFree, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, SYSTEMTIME, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateDIBSection,
    CreateFontW, CreatePen, CreateSolidBrush, DeleteDC, DeleteObject, Ellipse, EndPaint, FillRect,
    FrameRect, GetDC, GetStockObject, GetTextExtentPoint32W, IntersectClipRect, InvalidateRect,
    LineTo, MoveToEx, PAINTSTRUCT, Rectangle, ReleaseDC, RoundRect, ScreenToClient, SelectClipRgn,
    SelectObject, SetBkMode, SetStretchBltMode, SetTextColor, StretchBlt, TextOutW, UpdateWindow,
    BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, COLORONCOLOR, DIB_RGB_COLORS, DEFAULT_GUI_FONT,
    HBITMAP, HDC, HGDIOBJ, NULL_BRUSH, PS_SOLID, SRCCOPY, TRANSPARENT,
};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Ole::CF_DIB;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
};
use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows_sys::Win32::System::SystemInformation::GetLocalTime;
use windows_sys::Win32::UI::Controls::Dialogs::{
    GetSaveFileNameW, OPENFILENAMEW, OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST,
};
use windows_sys::Win32::UI::HiDpi::SetProcessDpiAwarenessContext;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, RegisterHotKey, ReleaseCapture, SetActiveWindow, SetCapture, SetFocus,
    UnregisterHotKey, VK_CONTROL, VK_ESCAPE, MOD_ALT, MOD_CONTROL, MOD_SHIFT, MOD_WIN,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallWindowProcW, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW,
    GetCursorPos, GetForegroundWindow, GetMessageW, GetParent, GetSystemMetrics, GetWindowLongPtrW,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, LoadCursorW, PostThreadMessageW,
    RegisterClassW, SendMessageW, SetForegroundWindow, SetProcessDPIAware, SetWindowLongPtrW,
    ShowWindow, TranslateMessage, ES_AUTOHSCROLL, GWLP_USERDATA, GWLP_WNDPROC, IDC_CROSS, MSG,
    SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_SHOW, WNDCLASSW,
    WNDPROC, WM_CHAR, WM_DESTROY, WM_ERASEBKGND, WM_HOTKEY, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP,
    WM_MOUSEMOVE, WM_PAINT, WM_RBUTTONUP, WM_SETFONT, WS_CHILD, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    WS_POPUP, WS_VISIBLE,
};

const HOTKEY_ID: i32 = 0x0001;
const CLASS_NAME: &str = "studio-snip-window";
/// 线程消息：API 触发截图（PostThreadMessageW 用）
const TRIGGER_MSG: u32 = 0x8000 + 0x51;
/// 覆盖窗销毁后唤醒消息泵（GetMessageW 可能阻塞在等待）
const SNIP_WAKE: u32 = 0x8000 + 0x52;

static THREAD_ID: AtomicU32 = AtomicU32::new(0);
static SNIPPING: AtomicBool = AtomicBool::new(false);
static CLASS_OK: AtomicBool = AtomicBool::new(false);
static REG_OK: AtomicBool = AtomicBool::new(false);
static REG_FAIL_LOGGED: AtomicBool = AtomicBool::new(false);

pub type ApiErr = (u16, String, String);

/* ---------------- 配置：config/screencut.yml ---------------- */

#[derive(Clone)]
pub struct Cfg {
    pub enabled: bool,
    pub hotkey: String,
    pub cache_path: String,
    pub clipboard: bool,
    pub save_path: String,
    /// 框选完成后弹操作条（另存为… / 复制到剪贴板 / 取消）；false = 旧版自动行为
    pub ask_after_snip: bool,
}

impl Default for Cfg {
    fn default() -> Self {
        Cfg {
            enabled: true,
            hotkey: "ctrl+f1".into(),
            cache_path: ".temp/screencut/last.bmp".into(),
            clipboard: true,
            save_path: String::new(),
            ask_after_snip: true,
        }
    }
}

fn emit() -> String {
    let lines = vec![
        "# web-studio · 截图配置（Snipaste 式全屏截图，服务在线期间全局生效）".to_string(),
        "#".to_string(),
        "# 触发：按下 hotkey 冻结全屏 → 拖动鼠标框选区域（松开进入确认态，可标注后保存/复制）；Esc / 右键取消。".to_string(),
        "#".to_string(),
        "# enabled   : true / false，是否启用截图功能".to_string(),
        "# hotkey    : 全局热键，修饰键 ctrl/alt/shift/win 用「+」连接，尾键支持 F1-F24、A-Z、0-9".to_string(),
        "# cachePath : 截图缓存位图保存路径（每次截图覆盖写入最近一次结果）".to_string(),
        "#             相对路径基于 web-studio 根目录；给到目录时自动命名为 last.bmp；".to_string(),
        "#             扩展名 .bmp / .png 决定缓存格式".to_string(),
        "# clipboard : true = 截图完成后把选中区域放入系统剪贴板（askAfterSnip: false 时生效）".to_string(),
        "# savePath  : 指定保存文件路径（每次覆盖），如 \"E:/shots/latest.png\"；留空则不另存（askAfterSnip: false 时生效）".to_string(),
        "# askAfterSnip : true = 框选后进入确认态：工具面板（方框/圆角框/圆框/直线/虚线/波浪线/单双向箭头/打码/文本/符号/撤销/清空）；".to_string(),
        "#                属性行可调颜色/线宽/打码块大小/字号；操作行（另存为…/复制到剪贴板/取消）；".to_string(),
        "#                快捷键：Enter = 复制，S = 另存为，Ctrl+Z = 撤销标注，Esc = 取消；false = 松开即按 clipboard/savePath 自动处理".to_string(),
        "#".to_string(),
        "# 所有改动即时生效；hotkey 变更在下一次截图时自动重注册，无需重启服务。".to_string(),
        "version: \"1\"".to_string(),
        "enabled: true".to_string(),
        "hotkey: \"ctrl+f1\"".to_string(),
        "cachePath: \".temp/screencut/last.bmp\"".to_string(),
        "clipboard: true".to_string(),
        "savePath: \"\"".to_string(),
        "askAfterSnip: true".to_string(),
    ];
    lines.join("\r\n") + "\r\n"
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        serde_json::from_str::<String>(v).unwrap_or_else(|_| v[1..v.len() - 1].to_string())
    } else if v.len() >= 2 && v.starts_with('\'') && v.ends_with('\'') {
        v[1..v.len() - 1].to_string()
    } else {
        v.to_string()
    }
}

fn truthy(v: &str, cur: bool) -> bool {
    match v.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => true,
        "false" | "0" | "no" | "off" => false,
        _ => cur,
    }
}

fn parse_cfg(text: &str) -> Cfg {
    let text = text.trim_start_matches('\u{FEFF}'); // 记事本保存的 UTF-8 BOM
    let mut cfg = Cfg::default();
    for raw in text.lines() {
        let t = raw.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let Some((k, v)) = t.split_once(':') else { continue };
        let v = unquote(v);
        match k.trim() {
            "enabled" | "enable" => cfg.enabled = truthy(&v, cfg.enabled),
            "hotkey" | "key" => {
                if !v.is_empty() {
                    cfg.hotkey = v;
                }
            }
            "cachePath" | "cache_path" | "cache" => {
                if !v.is_empty() {
                    cfg.cache_path = v;
                }
            }
            "clipboard" => cfg.clipboard = truthy(&v, cfg.clipboard),
            "savePath" | "save_path" | "saveFile" | "save" => cfg.save_path = v,
            "askAfterSnip" | "ask_after_snip" | "ask" | "prompt" => cfg.ask_after_snip = truthy(&v, cfg.ask_after_snip),
            _ => {}
        }
    }
    cfg
}

/// 首次启动生成默认配置文件。
pub fn ensure_file(app: &App) {
    if !app.screencut_yml().exists() {
        if util::write_text(&app.screencut_yml(), &emit()).is_ok() {
            app.log("screencut", "已生成 config/screencut.yml（默认 Ctrl+F1 全局截图）");
        }
    }
}

/// 每次触发都重读配置（手改 yml 即时生效，无需重启）。
pub fn load_cfg(app: &App) -> Cfg {
    match util::read_text(&app.screencut_yml()) {
        Ok(t) => parse_cfg(&t),
        Err(_) => Cfg::default(),
    }
}

/* ---------------- 热键解析与注册 ---------------- */

struct HotKey {
    mods: u32,
    vk: u32,
}

/// 解析 "ctrl+f1" / "ctrl+shift+s" 等；不支持的多键 / 未知尾键返回 None。
fn parse_hotkey(s: &str) -> Option<HotKey> {
    let mut mods = 0u32;
    let mut vk: Option<u32> = None;
    for part in s.split('+') {
        let p = part.trim().to_ascii_lowercase();
        if p.is_empty() {
            continue;
        }
        match p.as_str() {
            "ctrl" | "control" => mods |= MOD_CONTROL,
            "alt" => mods |= MOD_ALT,
            "shift" => mods |= MOD_SHIFT,
            "win" | "super" | "meta" => mods |= MOD_WIN,
            _ => {
                if vk.is_some() {
                    return None;
                }
                if p.len() == 1 {
                    let c = p.as_bytes()[0];
                    if c.is_ascii_digit() {
                        vk = Some(c as u32);
                    } else if c.is_ascii_alphabetic() {
                        vk = Some(c.to_ascii_uppercase() as u32);
                    } else {
                        return None;
                    }
                } else if let Some(rest) = p.strip_prefix('f') {
                    match rest.parse::<u32>() {
                        Ok(n) if (1..=24).contains(&n) => vk = Some(0x6F + n),
                        _ => return None,
                    }
                } else {
                    return None;
                }
            }
        }
    }
    vk.map(|vk| HotKey { mods, vk })
}

/// 目标热键与当前已注册不同 → 注销旧的、注册新的。失败只记一次日志（下次触发仍会重试）。
fn update_registration(app: &App, cfg: &Cfg, cur: &mut Option<HotKey>) {
    let want = if cfg.enabled { parse_hotkey(&cfg.hotkey) } else { None };
    let same = match (cur.as_ref(), want.as_ref()) {
        (Some(a), Some(b)) => a.mods == b.mods && a.vk == b.vk,
        (None, None) => true,
        _ => false,
    };
    if same {
        return;
    }
    unsafe {
        if cur.is_some() {
            UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID);
        }
        *cur = None;
        REG_OK.store(false, Ordering::SeqCst);
        if let Some(hk) = want {
            if RegisterHotKey(std::ptr::null_mut(), HOTKEY_ID, hk.mods, hk.vk) != 0 {
                *cur = Some(hk);
                REG_OK.store(true, Ordering::SeqCst);
                REG_FAIL_LOGGED.store(false, Ordering::SeqCst);
                app.log("screencut", &format!("全局热键 {} 已注册（框选后自动缓存/进剪贴板）", cfg.hotkey));
            } else if !REG_FAIL_LOGGED.swap(true, Ordering::SeqCst) {
                let e = GetLastError();
                app.log(
                    "screencut-err",
                    &format!(
                        "热键 {} 注册失败（GetLastError={}，可能被其他程序占用）；仍可通过 /api/screencut trigger 触发，或改用其他键位后重试",
                        cfg.hotkey, e
                    ),
                );
            }
        } else {
            app.log("screencut", "截图功能已停用（enabled: false），热键已注销");
        }
    }
}

/* ---------------- 后台线程：热键 + 消息泵 ---------------- */

/// 服务端主循环里 spawn 一个线程跑到底（进程退出即随之终止）。
pub fn run(app: Arc<App>) {
    unsafe {
        // 截图要抓物理像素：在创建任何窗口前声明 DPI 感知（失败则退回系统感知）
        let ctx: *mut core::ffi::c_void = -4isize as *mut core::ffi::c_void; // PER_MONITOR_AWARE_V2
        if SetProcessDpiAwarenessContext(ctx) == 0 {
            SetProcessDPIAware();
        }
        THREAD_ID.store(GetCurrentThreadId(), Ordering::SeqCst);
        ensure_file(&app);
        app.log("screencut", "截图服务线程已启动（Ctrl+F1 冻结全屏 → 拖框选区）");
        let cfg = load_cfg(&app);
        let mut reg: Option<HotKey> = None;
        update_registration(&app, &cfg, &mut reg);

        let mut msg: MSG = std::mem::zeroed();
        loop {
            if GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) <= 0 {
                break;
            }
            match msg.message {
                WM_HOTKEY | TRIGGER_MSG => {
                    if !SNIPPING.swap(true, Ordering::SeqCst) {
                        maybe_snip(&app, &mut reg);
                        SNIPPING.store(false, Ordering::SeqCst);
                    }
                }
                _ => {
                    let _ = TranslateMessage(&mut msg);
                    DispatchMessageW(&mut msg);
                }
            }
        }
    }
}

/// 触发一次截图：抓屏 → 覆盖窗选区 → 结果落盘/进剪贴板（阻塞当前线程直到选完）。
unsafe fn maybe_snip(app: &Arc<App>, reg: &mut Option<HotKey>) {
    let cfg = load_cfg(app);
    update_registration(app, &cfg, reg);
    if !cfg.enabled {
        return;
    }
    let Some(cap) = capture_screen() else {
        app.log("screencut-err", "截屏失败：无法抓取虚拟屏幕（GDI BitBlt / DIB 创建失败）");
        return;
    };
    ensure_class();
    let (vx, vy, vw, vh, bits) = (cap.vx, cap.vy, cap.vw, cap.vh, cap.bits);
    let mut ui = Box::new(SnipUi {
        cap,
        drag_from: None,
        sel: None,
        result: None,
        done: false,
        hwnd: std::ptr::null_mut(),
        ask: cfg.ask_after_snip,
        confirmed: None,
        action: None,
        hover: -1,
        tool: -1,
        color: ANNO_COLOR,
        thick: 3,
        block: 10,
        font: 26,
        sym: String::new(),
        annos: Vec::new(),
        cur: None,
        sym_open: false,
        edit: std::ptr::null_mut(),
        edit_pos: (0, 0),
    });
    let name = widez(CLASS_NAME);
    let hwnd = CreateWindowExW(
        WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
        name.as_ptr(),
        name.as_ptr(),
        WS_POPUP | WS_VISIBLE,
        vx,
        vy,
        vw,
        vh,
        std::ptr::null_mut(),
        std::ptr::null_mut(),
        GetModuleHandleW(std::ptr::null()),
        std::ptr::null(),
    );
    if hwnd.is_null() {
        app.log("screencut-err", "截图覆盖窗口创建失败");
        ui.cap.free();
        return;
    }
    ui.hwnd = hwnd;
    let ui_ptr: *mut SnipUi = Box::into_raw(ui);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, ui_ptr as isize);
    ShowWindow(hwnd, SW_SHOW);
    // 后台进程直接 SetForegroundWindow 受系统限制：先挂接前台线程输入队列再置前，
    // 确保覆盖窗拿到键盘焦点（Esc / Enter / S 可用）
    let fg = GetForegroundWindow();
    let fg_tid = if fg.is_null() { 0 } else { GetWindowThreadProcessId(fg, std::ptr::null_mut()) };
    let cur_tid = GetCurrentThreadId();
    let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, 1) != 0;
    SetActiveWindow(hwnd);
    SetForegroundWindow(hwnd);
    SetFocus(hwnd);
    if attached {
        AttachThreadInput(cur_tid, fg_tid, 0);
    }
    UpdateWindow(hwnd);

    // 消息泵：窗口销毁（选完/取消）即退出
    let mut msg: MSG = std::mem::zeroed();
    loop {
        if (*ui_ptr).done {
            break;
        }
        if GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) <= 0 {
            break;
        }
        if msg.hwnd.is_null() {
            continue; // 选区期间路过的线程消息（重复热键、唤醒消息等），吞掉
        }
        let _ = TranslateMessage(&mut msg);
        DispatchMessageW(&mut msg);
    }

    let mut ui = Box::from_raw(ui_ptr);
    let sel = ui.result;
    let action = ui.action.take().unwrap_or(SnipAction::Auto);
    let annos = std::mem::take(&mut ui.annos);
    // 必须先从 DIB 提取选区像素，再释放截屏资源（free 后 bits 即悬空）
    let region = sel
        .filter(|(_, _, w, h)| *w >= 1 && *h >= 1)
        .map(|(x, y, w, h)| {
            let mut buf = extract_region(bits, vw as usize, x, y, w, h);
            apply_annotations(&mut buf, w, h, x, y, &annos);
            buf
        });
    ui.cap.free();
    drop(ui);
    if let (Some((x, y, w, h)), Some(region)) = (sel, region) {
        match action {
            SnipAction::Auto => finish_snip(app, &cfg, (x, y, w, h), (vx, vy), &region, cfg.clipboard, None),
            SnipAction::Clipboard => finish_snip(app, &cfg, (x, y, w, h), (vx, vy), &region, true, None),
            SnipAction::SaveAs(p) => finish_snip(app, &cfg, (x, y, w, h), (vx, vy), &region, false, Some(p.as_path())),
        }
    }
}

/* ---------------- 覆盖窗（冻结画面 + 框选） ---------------- */

struct Capture {
    vx: i32,
    vy: i32,
    vw: i32,
    vh: i32,
    raw_dc: HDC,
    dim_dc: HDC,
    raw_bmp: HBITMAP,
    dim_bmp: HBITMAP,
    raw_old: HGDIOBJ,
    dim_old: HGDIOBJ,
    /// 原图像素（top-down，32bpp BGRA），选区提取与取色用
    bits: *mut u8,
}

impl Capture {
    unsafe fn free(&mut self) {
        if !self.raw_dc.is_null() {
            SelectObject(self.raw_dc, self.raw_old);
        }
        if !self.dim_dc.is_null() {
            SelectObject(self.dim_dc, self.dim_old);
        }
        if !self.raw_bmp.is_null() {
            DeleteObject(self.raw_bmp);
        }
        if !self.dim_bmp.is_null() {
            DeleteObject(self.dim_bmp);
        }
        if !self.raw_dc.is_null() {
            DeleteDC(self.raw_dc);
        }
        if !self.dim_dc.is_null() {
            DeleteDC(self.dim_dc);
        }
        self.raw_dc = std::ptr::null_mut();
        self.dim_dc = std::ptr::null_mut();
    }
}

struct SnipUi {
    cap: Capture,
    drag_from: Option<(i32, i32)>,
    sel: Option<(i32, i32, i32, i32)>,
    result: Option<(i32, i32, i32, i32)>,
    done: bool,
    hwnd: HWND,
    /// 框选完成后进入确认态：显示工具面板 + 操作行
    ask: bool,
    confirmed: Option<(i32, i32, i32, i32)>,
    action: Option<SnipAction>,
    hover: i32,
    /// 当前标注工具：-1 无 / 见 KIND_* 常量
    tool: i32,
    /// 当前颜色 / 线宽 / 打码块大小 / 字号
    color: u32,
    thick: i32,
    block: i32,
    font: i32,
    /// 当前选中的符号（符号工具放置用）
    sym: String,
    annos: Vec<Anno>,
    cur: Option<Anno>,
    /// 符号选择面板是否展开
    sym_open: bool,
    /// 文本输入 EDIT 子控件（空=未在编辑）及其左上角位置
    edit: HWND,
    edit_pos: (i32, i32),
}

/// 标注图形（覆盖窗客户区坐标，即虚拟屏幕坐标减窗口原点）
#[derive(Clone)]
struct Anno {
    kind: i32,
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    color: u32,
    thick: i32,
    block: i32,
    font: i32,
    text: String,
}

/// 工具种类
const KIND_RECT: i32 = 0;
const KIND_ELLIPSE: i32 = 1;
const KIND_WAVE: i32 = 2;
const KIND_MOSAIC: i32 = 3;
const KIND_LINE: i32 = 4;
const KIND_DASH: i32 = 5;
const KIND_ARROW: i32 = 6;
const KIND_ARROW2: i32 = 7;
const KIND_RRECT: i32 = 8;
const KIND_TEXT: i32 = 9;
const KIND_SYM: i32 = 10;

/// 默认标注颜色 #FF3B30（COLORREF 0x00BBGGRR，低字节=R）
const ANNO_COLOR: u32 = 0x0030_3BFF;
/// 可选颜色：红 橙 黄 绿 蓝 紫 黑 白
const COLORS: [u32; 8] = [
    0x0030_3BFF, 0x0000_8CFF, 0x0000_D7FF, 0x0050_C832,
    0x00FF_7832, 0x00B4_50FF, 0x0000_0000, 0x00FF_FFFF,
];
/// 可选线宽 / 打码块大小 / 字号
const THICKS: [i32; 4] = [2, 3, 5, 8];
const BLOCKS: [i32; 4] = [6, 10, 16, 24];
const FONTS: [i32; 4] = [18, 26, 36, 52];
/// 符号面板候选（Segoe UI Symbol 可渲染）
const SYMBOLS: &str = "☆★●○▲△▼▽◆■□♣♠♥♦☺☻☂☀☁☎✈✉✎✔✖✚❤❄♪♫⚑⚠☯✿❀✦✧➤➜";

/// 以当前工具参数生成一个标注
fn make_anno(ui: &SnipUi, kind: i32, x1: i32, y1: i32, x2: i32, y2: i32) -> Anno {
    Anno { kind, x1, y1, x2, y2, color: ui.color, thick: ui.thick, block: ui.block, font: ui.font, text: String::new() }
}

/// 确认态下用户选择的处理方式
enum SnipAction {
    Auto,
    Clipboard,
    SaveAs(PathBuf),
}

fn widez(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn ensure_class() {
    if CLASS_OK.load(Ordering::SeqCst) {
        return;
    }
    let name = widez(CLASS_NAME);
    let wc = WNDCLASSW {
        style: 0,
        lpfnWndProc: Some(snip_proc),
        cbClsExtra: 0,
        cbWndExtra: 0,
        hInstance: GetModuleHandleW(std::ptr::null()),
        hIcon: std::ptr::null_mut(),
        hCursor: LoadCursorW(std::ptr::null_mut(), IDC_CROSS),
        hbrBackground: std::ptr::null_mut(),
        lpszMenuName: std::ptr::null(),
        lpszClassName: name.as_ptr(),
    };
    if RegisterClassW(&wc) != 0 {
        CLASS_OK.store(true, Ordering::SeqCst);
    }
}

unsafe fn ui_of(hwnd: HWND) -> Option<&'static mut SnipUi> {
    let p = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut SnipUi;
    if p.is_null() {
        None
    } else {
        Some(&mut *p)
    }
}

fn lp_x(lp: LPARAM) -> i32 {
    lp as u16 as i16 as i32
}

fn lp_y(lp: LPARAM) -> i32 {
    ((lp as usize) >> 16) as u16 as i16 as i32
}

fn norm_rect(a: (i32, i32), b: (i32, i32)) -> (i32, i32, i32, i32) {
    let x = a.0.min(b.0);
    let y = a.1.min(b.1);
    (x, y, (a.0 - b.0).abs(), (a.1 - b.1).abs())
}

/// 关闭覆盖窗；keep = Some(选区) 表示确定选区，None 表示取消。
unsafe fn close_snip(hwnd: HWND, keep: Option<(i32, i32, i32, i32)>) {
    if let Some(ui) = ui_of(hwnd) {
        if !ui.done {
            if keep.is_some() {
                ui.result = keep;
            }
            DestroyWindow(hwnd); // WM_DESTROY 里置 done 并唤醒消息泵
        }
    }
}

unsafe extern "system" fn snip_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => 1, // 自绘，全部交给 WM_PAINT（防闪烁）
        WM_PAINT => {
            paint(hwnd);
            0
        }
        WM_LBUTTONDOWN => {
            let mut decision: Option<i32> = None;
            let mut skip_drag = false;
            if let Some(ui) = ui_of(hwnd) {
                if ui.confirmed.is_some() {
                    // 点击覆盖窗（非 EDIT 子控件）= 先提交正在编辑的文本
                    if !ui.edit.is_null() {
                        commit_edit(hwnd);
                    }
                    let (px, py) = (lp_x(lp), lp_y(lp));
                    let btns = panel_buttons(ui);
                    let hit = btns.iter().position(|b| px >= b.r.left && px < b.r.right && py >= b.r.top && py < b.r.bottom);
                    if let Some(i) = hit {
                        decision = Some(btns[i].id);
                        skip_drag = true;
                    } else if ui.tool == KIND_TEXT {
                        start_text_edit(hwnd, px, py);
                        skip_drag = true;
                    } else if ui.tool == KIND_SYM {
                        if ui.sym.is_empty() {
                            ui.sym_open = true;
                        } else {
                            let mut a = make_anno(ui, KIND_SYM, px, py, px, py);
                            a.text = ui.sym.clone();
                            ui.annos.push(a);
                        }
                        skip_drag = true;
                        InvalidateRect(hwnd, std::ptr::null(), 0);
                        UpdateWindow(hwnd);
                    } else if ui.tool >= 0 {
                        ui.cur = Some(make_anno(ui, ui.tool, px, py, px, py));
                        skip_drag = true;
                        SetCapture(hwnd);
                        InvalidateRect(hwnd, std::ptr::null(), 0);
                        UpdateWindow(hwnd);
                    } else {
                        // 无工具点空白 = 重新框选
                        ui.confirmed = None;
                        ui.hover = -1;
                        ui.annos.clear();
                        ui.cur = None;
                        ui.tool = -1;
                        ui.sym_open = false;
                    }
                }
                if !skip_drag {
                    ui.drag_from = Some((lp_x(lp), lp_y(lp)));
                    ui.sel = None;
                    SetCapture(hwnd);
                    InvalidateRect(hwnd, std::ptr::null(), 0);
                    UpdateWindow(hwnd);
                }
            }
            if let Some(id) = decision {
                route_button(hwnd, id);
            }
            0
        }
        WM_MOUSEMOVE => {
            if let Some(ui) = ui_of(hwnd) {
                if ui.cur.is_some() {
                    let (px, py) = (lp_x(lp), lp_y(lp));
                    if let Some(c) = ui.cur.as_mut() {
                        c.x2 = px;
                        c.y2 = py;
                    }
                    InvalidateRect(hwnd, std::ptr::null(), 0);
                    UpdateWindow(hwnd);
                } else if ui.confirmed.is_some() {
                    let (px, py) = (lp_x(lp), lp_y(lp));
                    let btns = panel_buttons(ui);
                    let h = btns.iter().position(|b| px >= b.r.left && px < b.r.right && py >= b.r.top && py < b.r.bottom)
                        .map(|i| i as i32).unwrap_or(-1);
                    if h != ui.hover {
                        ui.hover = h;
                        InvalidateRect(hwnd, std::ptr::null(), 0);
                        UpdateWindow(hwnd);
                    }
                } else if let Some(from) = ui.drag_from {
                    ui.sel = Some(norm_rect(from, (lp_x(lp), lp_y(lp))));
                    InvalidateRect(hwnd, std::ptr::null(), 0);
                    UpdateWindow(hwnd);
                }
            }
            0
        }
        WM_LBUTTONUP => {
            // 标注拖动优先：松开提交当前标注
            let cur = ui_of(hwnd).and_then(|u| u.cur.clone());
            if let Some(c) = cur {
                ReleaseCapture();
                if let Some(ui) = ui_of(hwnd) {
                    ui.cur = None;
                    if (c.x2 - c.x1).abs() >= 3 || (c.y2 - c.y1).abs() >= 3 {
                        ui.annos.push(c);
                    }
                }
                InvalidateRect(hwnd, std::ptr::null(), 0);
                UpdateWindow(hwnd);
                return 0;
            }
            // 选区 ≥3×3 才算有效；ask 模式进入确认态，否则松开即完成
            let sel = ui_of(hwnd).and_then(|u| u.sel).filter(|(_, _, w, h)| *w >= 3 && *h >= 3);
            ReleaseCapture();
            let ask = ui_of(hwnd).map(|u| u.ask).unwrap_or(false);
            if ask {
                if let Some(s) = sel {
                    if let Some(ui) = ui_of(hwnd) {
                        ui.confirmed = Some(s);
                        ui.drag_from = None;
                        ui.hover = -1;
                    }
                    InvalidateRect(hwnd, std::ptr::null(), 0);
                    UpdateWindow(hwnd);
                } else {
                    close_snip(hwnd, None); // 纯点击视为取消
                }
            } else {
                close_snip(hwnd, sel);
            }
            0
        }
        WM_RBUTTONUP => {
            ReleaseCapture();
            close_snip(hwnd, None);
            0
        }
        WM_KEYDOWN => {
            let key = wp as u32;
            let sym_open = ui_of(hwnd).map(|u| u.sym_open).unwrap_or(false);
            if key == VK_ESCAPE as u32 {
                if sym_open {
                    if let Some(ui) = ui_of(hwnd) {
                        ui.sym_open = false;
                    }
                    InvalidateRect(hwnd, std::ptr::null(), 0);
                } else {
                    close_snip(hwnd, None);
                }
            } else if ui_of(hwnd).map(|u| u.confirmed.is_some()).unwrap_or(false) {
                if key == 0x0D {
                    // Enter = 复制到剪贴板
                    if !ui_of(hwnd).map(|u| u.edit.is_null()).unwrap_or(true) {
                        commit_edit(hwnd);
                    }
                    if let Some(ui) = ui_of(hwnd) {
                        ui.action = Some(SnipAction::Clipboard);
                    }
                    let sel = ui_of(hwnd).and_then(|u| u.confirmed);
                    close_snip(hwnd, sel);
                } else if key == 0x53 {
                    // S = 另存为…
                    if let Some(p) = save_dialog(hwnd) {
                        if let Some(ui) = ui_of(hwnd) {
                            ui.action = Some(SnipAction::SaveAs(p));
                        }
                        let sel = ui_of(hwnd).and_then(|u| u.confirmed);
                        close_snip(hwnd, sel);
                    }
                } else if key == 0x5A && GetKeyState(VK_CONTROL as i32) < 0 {
                    // Ctrl+Z = 撤销上一个标注
                    if let Some(ui) = ui_of(hwnd) {
                        ui.annos.pop();
                    }
                    InvalidateRect(hwnd, std::ptr::null(), 0);
                }
            }
            0
        }
        WM_DESTROY => {
            if let Some(ui) = ui_of(hwnd) {
                if !ui.edit.is_null() {
                    let e = ui.edit;
                    ui.edit = std::ptr::null_mut();
                    DestroyWindow(e);
                }
                ui.done = true;
            }
            // 唤醒可能阻塞在 GetMessageW 的选区消息泵
            PostThreadMessageW(GetCurrentThreadId(), SNIP_WAKE, 0, 0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

/// 工具面板按钮路由：工具切换 / 属性设置 / 撤销清空 / 符号选择 / 保存复制取消。
unsafe fn route_button(hwnd: HWND, id: i32) {
    match id {
        0..=10 => {
            if let Some(ui) = ui_of(hwnd) {
                if id == KIND_SYM {
                    ui.tool = KIND_SYM;
                    ui.sym_open = !ui.sym_open;
                } else {
                    ui.tool = if ui.tool == id { -1 } else { id };
                    ui.sym_open = false;
                }
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
        11 => {
            if let Some(ui) = ui_of(hwnd) {
                ui.annos.pop();
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
        12 => {
            if let Some(ui) = ui_of(hwnd) {
                ui.annos.clear();
                ui.cur = None;
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
        20..=27 => {
            if let Some(ui) = ui_of(hwnd) {
                ui.color = COLORS[(id - 20) as usize];
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
        30..=33 => {
            if let Some(ui) = ui_of(hwnd) {
                ui.thick = THICKS[(id - 30) as usize];
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
        40..=43 => {
            if let Some(ui) = ui_of(hwnd) {
                ui.block = BLOCKS[(id - 40) as usize];
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
        50..=53 => {
            if let Some(ui) = ui_of(hwnd) {
                ui.font = FONTS[(id - 50) as usize];
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
        60 => {
            if let Some(p) = save_dialog(hwnd) {
                if let Some(ui) = ui_of(hwnd) {
                    ui.action = Some(SnipAction::SaveAs(p));
                }
                let sel = ui_of(hwnd).and_then(|u| u.confirmed);
                close_snip(hwnd, sel);
            }
        }
        61 => {
            if let Some(ui) = ui_of(hwnd) {
                ui.action = Some(SnipAction::Clipboard);
            }
            let sel = ui_of(hwnd).and_then(|u| u.confirmed);
            close_snip(hwnd, sel);
        }
        100..=199 => {
            let chars: Vec<char> = SYMBOLS.chars().collect();
            let i = (id - 100) as usize;
            if let Some(ui) = ui_of(hwnd) {
                if i < chars.len() {
                    ui.sym = chars[i].to_string();
                    ui.sym_open = false;
                    ui.tool = KIND_SYM;
                }
            }
            InvalidateRect(hwnd, std::ptr::null(), 0);
        }
        _ => close_snip(hwnd, None),
    }
}

/* ---------------- 确认态工具面板：工具分组 + 属性行（颜色/粗细/打码块/字号）+ 操作行 ---------------- */

const BTN_H: i32 = 28;

/// 面板按钮：位置 / 文案 / 编号 / 色板填充色 / 是否符号字体
struct Btn {
    r: RECT,
    label: String,
    id: i32,
    swatch: Option<u32>,
    symfont: bool,
}

/// 按钮是否处于选中态
fn btn_active(ui: &SnipUi, id: i32) -> bool {
    match id {
        0..=10 => ui.tool == id,
        20..=27 => ui.color == COLORS[(id - 20) as usize],
        30..=33 => ui.thick == THICKS[(id - 30) as usize],
        40..=43 => ui.block == BLOCKS[(id - 40) as usize],
        50..=53 => ui.font == FONTS[(id - 50) as usize],
        _ => false,
    }
}

/// 工具面板全部按钮（含展开的符号网格）。编号：0-10 工具，11 撤销，12 清空，
/// 20-27 颜色，30-33 粗细，40-43 打码块，50-53 字号，60 另存为，61 复制，62 取消，100+ 符号。
fn panel_buttons(ui: &SnipUi) -> Vec<Btn> {
    let (x, y, w, h) = ui.confirmed.unwrap_or((0, 0, 0, 0));
    let (vw, vh) = (ui.cap.vw, ui.cap.vh);
    let gap = 5;
    let rowgap = 5;
    let t = |label: &str, id: i32| (50i32, label.to_string(), id, None, false);
    let mut rows: Vec<Vec<(i32, String, i32, Option<u32>, bool)>> = vec![
        vec![t("方框", 0), t("圆角", 8), t("圆框", 1), t("直线", 4), t("虚线", 5), t("波浪", 2)],
        vec![t("箭头", 6), t("双箭", 7), t("打码", 3), t("文本", 9), t("符号", 10), t("撤销", 11), t("清空", 12)],
    ];
    // 属性行：颜色色板 + 粗细 + （打码块 / 字号 依工具上下文）
    let mut props: Vec<(i32, String, i32, Option<u32>, bool)> = Vec::new();
    for i in 0..COLORS.len() {
        props.push((24, String::new(), 20 + i as i32, Some(COLORS[i]), false));
    }
    for i in 0..THICKS.len() {
        props.push((38, format!("{}", THICKS[i]), 30 + i as i32, None, false));
    }
    if ui.tool == KIND_MOSAIC {
        for i in 0..BLOCKS.len() {
            props.push((38, format!("{}", BLOCKS[i]), 40 + i as i32, None, false));
        }
    } else if ui.tool == KIND_TEXT || ui.tool == KIND_SYM {
        for i in 0..FONTS.len() {
            props.push((38, format!("{}", FONTS[i]), 50 + i as i32, None, false));
        }
    }
    rows.push(props);
    rows.push(vec![
        (90, "另存为…".to_string(), 60, None, false),
        (120, "复制到剪贴板".to_string(), 61, None, false),
        (60, "取消".to_string(), 62, None, false),
    ]);
    let row_w: Vec<i32> = rows.iter()
        .map(|r| r.iter().map(|b| b.0).sum::<i32>() + gap * (r.len() as i32 - 1))
        .collect();
    // 属性行按「色板8 + 粗细4 + 上下文4」满配预留宽度，切换工具时面板宽度恒定不跳动
    let props_full_w = 8 * 24 + 8 * 38 + gap * 15;
    let panel_w = (*row_w.iter().max().unwrap_or(&0)).max(props_full_w);
    let panel_h = BTN_H * rows.len() as i32 + rowgap * (rows.len() as i32 - 1);
    let mut by = y + h + 10;
    if by + panel_h > vh - 8 {
        by = (y - panel_h - 10).max(8);
    }
    let bx0 = (x + w - panel_w).max(8).min((vw - 8 - panel_w).max(8));
    let mut out = Vec::new();
    let mut ry = by;
    for row in rows.iter() {
        let mut rx = bx0; // 各行左对齐，位置稳定
        for (bw, label, id, sw, sf) in row {
            out.push(Btn {
                r: RECT { left: rx, top: ry, right: rx + bw, bottom: ry + BTN_H },
                label: label.clone(),
                id: *id,
                swatch: *sw,
                symfont: *sf,
            });
            rx += bw + gap;
        }
        ry += BTN_H + rowgap;
    }
    if let Some((_, cells)) = symbol_panel(ui) {
        out.extend(cells);
    }
    out
}

/// 符号选择面板（屏幕上方居中）：背景矩形 + 符号网格按钮。
fn symbol_panel(ui: &SnipUi) -> Option<(RECT, Vec<Btn>)> {
    if !ui.sym_open {
        return None;
    }
    let chars: Vec<char> = SYMBOLS.chars().collect();
    let (cols, cell, gap, pad) = (10i32, 32i32, 3i32, 8i32);
    let n = chars.len();
    let rows_n = (n as i32 + cols - 1) / cols;
    let sp_w = cols * cell + (cols - 1) * gap + pad * 2;
    let sp_h = rows_n * cell + (rows_n - 1) * gap + pad * 2;
    let sx = ((ui.cap.vw - sp_w) / 2).max(8);
    let sy = 50;
    let r = RECT { left: sx, top: sy, right: sx + sp_w, bottom: sy + sp_h };
    let mut cells = Vec::new();
    for i in 0..n {
        let cx = sx + pad + (i as i32 % cols) * (cell + gap);
        let cy = sy + pad + (i as i32 / cols) * (cell + gap);
        cells.push(Btn {
            r: RECT { left: cx, top: cy, right: cx + cell, bottom: cy + cell },
            label: chars[i].to_string(),
            id: 100 + i as i32,
            swatch: None,
            symfont: true,
        });
    }
    Some((r, cells))
}

/// 绘制单个按钮（色板 / 文本 / 符号），含选中、悬停、禁用态。
unsafe fn draw_btn(hdc: HDC, ui: &SnipUi, b: &Btn, idx: usize) {
    let active = btn_active(ui, b.id);
    let disabled = (b.id == 11 || b.id == 12) && ui.annos.is_empty();
    if let Some(c) = b.swatch {
        let brush = CreateSolidBrush(c);
        FillRect(hdc, &b.r, brush);
        DeleteObject(brush);
        frame(hdc, b.r, 0x0090_9090);
        if active {
            frame(hdc, RECT { left: b.r.left + 2, top: b.r.top + 2, right: b.r.right - 2, bottom: b.r.bottom - 2 }, 0x00FF_FFFF);
        }
        return;
    }
    let bg = if active {
        0x0071_4709
    } else if ui.hover == idx as i32 {
        0x0050_5050
    } else {
        0x002B_2B2B
    };
    let brush = CreateSolidBrush(bg);
    FillRect(hdc, &b.r, brush);
    DeleteObject(brush);
    frame(hdc, b.r, if active { ANNO_COLOR } else { 0x0090_9090 });
    let (face, fsize) = if b.symfont { ("Segoe UI Symbol", 18) } else { ("Microsoft YaHei UI", 13) };
    let font = CreateFontW(-fsize, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 4, 0, widez(face).as_ptr());
    let oldf = SelectObject(hdc, font as HGDIOBJ);
    SetBkMode(hdc, TRANSPARENT as i32);
    SetTextColor(hdc, if disabled { 0x0080_8080 } else { 0x00FF_FFFF });
    let txt: Vec<u16> = b.label.encode_utf16().collect();
    let mut sz = SIZE { cx: 0, cy: 0 };
    GetTextExtentPoint32W(hdc, txt.as_ptr(), txt.len() as i32, &mut sz);
    let tx = b.r.left + ((b.r.right - b.r.left) - sz.cx) / 2;
    let ty = b.r.top + ((b.r.bottom - b.r.top) - sz.cy) / 2;
    TextOutW(hdc, tx, ty, txt.as_ptr(), txt.len() as i32);
    SelectObject(hdc, oldf);
    DeleteObject(font);
}

/* ---------------- 文本输入：EDIT 子控件（原生 IME / Unicode） ---------------- */

const EDIT_W: i32 = 260;

/// 在 (x,y) 处创建单行 EDIT 开始输入文本；子类化拦截 Enter/Esc。
unsafe fn start_text_edit(hwnd: HWND, x: i32, y: i32) {
    let Some(ui) = ui_of(hwnd) else { return };
    if !ui.edit.is_null() {
        commit_edit(hwnd);
    }
    let h = ui.font + 12;
    let cls = widez("EDIT");
    let ex = CreateWindowExW(
        0,
        cls.as_ptr(),
        std::ptr::null(),
        WS_CHILD | WS_VISIBLE | (ES_AUTOHSCROLL as u32),
        x,
        y,
        EDIT_W,
        h,
        hwnd,
        std::ptr::null_mut(),
        GetModuleHandleW(std::ptr::null()),
        std::ptr::null(),
    );
    if ex.is_null() {
        return;
    }
    let font = CreateFontW(-ui.font, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 4, 0, widez("Microsoft YaHei UI").as_ptr());
    SendMessageW(ex, WM_SETFONT, font as usize, 1);
    let old = SetWindowLongPtrW(ex, GWLP_WNDPROC, edit_proc as unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT as isize);
    SetWindowLongPtrW(ex, GWLP_USERDATA, old);
    ui.edit = ex;
    ui.edit_pos = (x, y);
    SetFocus(ex);
    InvalidateRect(hwnd, std::ptr::null(), 0);
}

/// 提交文本：读 EDIT 内容生成文本标注，销毁控件。
unsafe fn commit_edit(hwnd: HWND) {
    let Some(ui) = ui_of(hwnd) else { return };
    if ui.edit.is_null() {
        return;
    }
    let ex = ui.edit;
    let len = GetWindowTextLengthW(ex);
    let mut buf = vec![0u16; (len + 1).max(1) as usize];
    GetWindowTextW(ex, buf.as_mut_ptr(), buf.len() as i32);
    let text = String::from_utf16_lossy(&buf[..len.max(0) as usize]);
    let (x, y) = ui.edit_pos;
    let (color, font) = (ui.color, ui.font);
    ui.edit = std::ptr::null_mut();
    DestroyWindow(ex);
    if !text.trim().is_empty() {
        ui.annos.push(Anno { kind: KIND_TEXT, x1: x, y1: y, x2: x, y2: y, color, thick: ui.thick, block: ui.block, font, text });
    }
    SetFocus(hwnd);
    InvalidateRect(hwnd, std::ptr::null(), 0);
    UpdateWindow(hwnd);
}

/// 取消文本输入（Esc）：销毁控件不生成标注。
unsafe fn cancel_edit(hwnd: HWND) {
    let Some(ui) = ui_of(hwnd) else { return };
    if ui.edit.is_null() {
        return;
    }
    let ex = ui.edit;
    ui.edit = std::ptr::null_mut();
    DestroyWindow(ex);
    SetFocus(hwnd);
    InvalidateRect(hwnd, std::ptr::null(), 0);
    UpdateWindow(hwnd);
}

/// EDIT 子类过程：Enter 提交、Esc 取消，其余转原过程。
unsafe extern "system" fn edit_proc(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if msg == WM_KEYDOWN {
        if wp as u32 == 0x0D {
            commit_edit(GetParent(h));
            return 0;
        }
        if wp as u32 == VK_ESCAPE as u32 {
            cancel_edit(GetParent(h));
            return 0;
        }
    }
    if msg == WM_CHAR && wp as u32 == 0x0D {
        return 0; // 吞掉回车字符
    }
    let old = GetWindowLongPtrW(h, GWLP_USERDATA);
    let prev: WNDPROC = std::mem::transmute(old);
    CallWindowProcW(prev, h, msg, wp, lp)
}

/// 默认文件名：screenshot-YYYYMMDD-HHMMSS.png（本地时间）。
fn default_shot_name() -> String {
    let mut st: SYSTEMTIME = unsafe { std::mem::zeroed() };
    unsafe { GetLocalTime(&mut st) };
    format!(
        "screenshot-{:04}{:02}{:02}-{:02}{:02}{:02}.png",
        st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond
    )
}

/// 系统「另存为」对话框（覆盖提示）；取消返回 None。
unsafe fn save_dialog(owner: HWND) -> Option<PathBuf> {
    let mut buf = [0u16; 1024];
    let name: Vec<u16> = default_shot_name().encode_utf16().collect();
    buf[..name.len()].copy_from_slice(&name);
    let filter: Vec<u16> = "PNG 图片 (*.png)\0*.png\0BMP 位图 (*.bmp)\0*.bmp\0\0".encode_utf16().collect();
    let defext: Vec<u16> = "png\0".encode_utf16().collect();
    let title: Vec<u16> = "截图另存为\0".encode_utf16().collect();
    let mut ofn: OPENFILENAMEW = std::mem::zeroed();
    ofn.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
    ofn.hwndOwner = owner;
    ofn.lpstrFilter = filter.as_ptr();
    ofn.lpstrFile = buf.as_mut_ptr();
    ofn.nMaxFile = buf.len() as u32;
    ofn.lpstrDefExt = defext.as_ptr();
    ofn.lpstrTitle = title.as_ptr();
    ofn.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;
    if GetSaveFileNameW(&mut ofn) == 0 {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let s = String::from_utf16_lossy(&buf[..end]);
    if s.trim().is_empty() {
        None
    } else {
        Some(PathBuf::from(s))
    }
}

unsafe fn paint(hwnd: HWND) {
    let Some(ui) = ui_of(hwnd) else { return };
    let (vw, vh) = (ui.cap.vw, ui.cap.vh);
    let mut ps: PAINTSTRUCT = std::mem::zeroed();
    let hdc = BeginPaint(hwnd, &mut ps);
    if hdc.is_null() {
        return;
    }
    // 双缓冲：全部画到内存位图再一次上屏
    let mem = CreateCompatibleDC(hdc);
    let bmp = CreateCompatibleBitmap(hdc, vw, vh);
    let old = SelectObject(mem, bmp);

    // 全屏暗化底图
    BitBlt(mem, 0, 0, vw, vh, ui.cap.dim_dc, 0, 0, SRCCOPY);
    // 选区恢复原图 + 白框 + 尺寸标注
    if let Some((x, y, w, h)) = ui.sel {
        if w > 0 && h > 0 {
            BitBlt(mem, x, y, w, h, ui.cap.raw_dc, x, y, SRCCOPY);
            frame(
                mem,
                RECT { left: x - 2, top: y - 2, right: x + w + 2, bottom: y + h + 2 },
                0x00000000,
            );
            frame(
                mem,
                RECT { left: x - 1, top: y - 1, right: x + w + 1, bottom: y + h + 1 },
                0x00FFFFFF,
            );
            // 确认态下方要放操作条，尺寸标注改到选区上方
            let mut ty = if ui.confirmed.is_some() { y - 28 } else { y + h + 8 };
            if ty + 20 > vh || ty < 0 {
                ty = (y - 28).max(4);
            }
            draw_text(mem, x.max(0), ty, &format!("{} × {}", w, h));
        }
    }
    // 确认态：标注（已提交 + 正在拖动，裁剪到选区内）+ 工具面板 + 符号面板
    if ui.confirmed.is_some() {
        if let Some((x, y, w, h)) = ui.sel {
            IntersectClipRect(mem, x, y, x + w, y + h);
            for a in ui.annos.iter().chain(ui.cur.iter()) {
                draw_anno_gdi(mem, ui, a);
            }
            SelectClipRgn(mem, std::ptr::null_mut());
        }
        if let Some((r, _)) = symbol_panel(ui) {
            let brush = CreateSolidBrush(0x0020_2020);
            FillRect(mem, &r, brush);
            DeleteObject(brush);
            frame(mem, r, 0x0090_9090);
        }
        let btns = panel_buttons(ui);
        for (i, b) in btns.iter().enumerate() {
            draw_btn(mem, ui, b, i);
        }
    }
    // 取色放大镜（拖框阶段跟随光标；确认态隐藏，避免遮挡操作条）
    if ui.confirmed.is_none() {
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) != 0 {
            if ScreenToClient(hwnd, &mut pt) != 0 {
                let cx = pt.x.clamp(0, vw - 1);
                let cy = pt.y.clamp(0, vh - 1);
                draw_magnifier(mem, ui, cx, cy);
            }
        }
    }

    BitBlt(hdc, 0, 0, vw, vh, mem, 0, 0, SRCCOPY);
    SelectObject(mem, old);
    DeleteObject(bmp);
    DeleteDC(mem);
    let _ = EndPaint(hwnd, &ps);
    // 文本 EDIT 子控件需要盖在覆盖窗之上：父窗重绘后强制其重绘
    if !ui.edit.is_null() {
        InvalidateRect(ui.edit, std::ptr::null(), 0);
        UpdateWindow(ui.edit);
    }
}

unsafe fn frame(hdc: HDC, r: RECT, color: u32) {
    let b = CreateSolidBrush(color);
    FrameRect(hdc, &r, b);
    DeleteObject(b);
}

unsafe fn draw_text(hdc: HDC, x: i32, y: i32, s: &str) {
    let w: Vec<u16> = s.encode_utf16().collect();
    let old = SelectObject(hdc, GetStockObject(DEFAULT_GUI_FONT));
    SetBkMode(hdc, TRANSPARENT as i32);
    SetTextColor(hdc, 0x00000000);
    TextOutW(hdc, x + 1, y + 1, w.as_ptr(), w.len() as i32);
    SetTextColor(hdc, 0x00FFFFFF);
    TextOutW(hdc, x, y, w.as_ptr(), w.len() as i32);
    SelectObject(hdc, old);
}

unsafe fn draw_magnifier(hdc: HDC, ui: &SnipUi, cx: i32, cy: i32) {
    let (vw, vh) = (ui.cap.vw, ui.cap.vh);
    const SRC: i32 = 11;
    const ZOOM: i32 = 8;
    let side = SRC * ZOOM;
    let mut mx = cx + 24;
    let mut my = cy + 24;
    if mx + side > vw {
        mx = cx - 24 - side;
    }
    if my + side > vh {
        my = cy - 24 - side;
    }
    if mx < 0 {
        mx = 0;
    }
    if my < 0 {
        my = 0;
    }
    let sx = cx - SRC / 2;
    let sy = cy - SRC / 2;
    if sx < 0 || sy < 0 || sx + SRC > vw || sy + SRC > vh {
        return;
    }
    SetStretchBltMode(hdc, COLORONCOLOR); // 最近邻，像素颗粒清晰
    StretchBlt(hdc, mx, my, side, side, ui.cap.raw_dc, sx, sy, SRC, SRC, SRCCOPY);
    frame(hdc, RECT { left: mx - 2, top: my - 2, right: mx + side + 2, bottom: my + side + 2 }, 0x00000000);
    frame(hdc, RECT { left: mx - 1, top: my - 1, right: mx + side + 1, bottom: my + side + 1 }, 0x00FFFFFF);
    // 中心像素 RGB + 虚拟屏幕坐标
    let idx = (cy as usize * vw as usize + cx as usize) * 4;
    let (b, g, r) = (
        *ui.cap.bits.add(idx),
        *ui.cap.bits.add(idx + 1),
        *ui.cap.bits.add(idx + 2),
    );
    let info = format!("#{:02X}{:02X}{:02X} ({},{})", r, g, b, cx + ui.cap.vx, cy + ui.cap.vy);
    let mut ty = my + side + 6;
    if ty + 20 > vh {
        ty = my - 26;
    }
    draw_text(hdc, mx.max(0), ty, &info);
}

/* ---------------- 标注：GDI 预览 + 落盘软件渲染（两者形状一致） ---------------- */

/// 块平均 BGR（bits 为 top-down BGRA，stride = 每行像素数）。空块返回黑。
fn avg_block(bits: &[u8], stride: usize, x1: i32, y1: i32, x2: i32, y2: i32) -> (u8, u8, u8) {
    let (mut sb, mut sg, mut sr, mut n) = (0u64, 0u64, 0u64, 0u64);
    for y in y1.max(0)..y2 {
        for x in x1.max(0)..x2 {
            let i = (y as usize * stride + x as usize) * 4;
            if i + 2 >= bits.len() {
                continue;
            }
            sb += bits[i] as u64;
            sg += bits[i + 1] as u64;
            sr += bits[i + 2] as u64;
            n += 1;
        }
    }
    if n == 0 {
        return (0, 0, 0);
    }
    ((sb / n) as u8, (sg / n) as u8, (sr / n) as u8)
}

/// 圆角半径
fn rrect_radius(w: i32, h: i32) -> i32 {
    let r = (w.min(h) / 4).clamp(2, 24);
    r.min(w / 2).min(h / 2).max(1)
}

/// 线段采样
fn line_pts(x1: i32, y1: i32, x2: i32, y2: i32, pts: &mut Vec<(i32, i32)>) {
    let (dx, dy) = ((x2 - x1) as f64, (y2 - y1) as f64);
    let len = (dx * dx + dy * dy).sqrt();
    let steps = (len as i32).max(1);
    for i in 0..=steps {
        let t = i as f64 / steps as f64;
        pts.push(((x1 as f64 + dx * t) as i32, (y1 as f64 + dy * t) as i32));
    }
}

/// 虚线采样（按线宽缩放段长与间隔）
fn dash_pts(x1: i32, y1: i32, x2: i32, y2: i32, thick: i32, pts: &mut Vec<(i32, i32)>) {
    let (dx, dy) = ((x2 - x1) as f64, (y2 - y1) as f64);
    let len = (dx * dx + dy * dy).sqrt();
    let steps = (len as i32).max(1);
    let dash = (thick * 3 + 4) as f64;
    let period = dash + (thick * 2 + 3) as f64;
    for i in 0..=steps {
        let t = i as f64 / steps as f64;
        if (t * len) % period < dash {
            pts.push(((x1 as f64 + dx * t) as i32, (y1 as f64 + dy * t) as i32));
        }
    }
}

/// 箭头头部：tip 为尖端，(ux,uy) 为指向尖端的单位方向；画两条倒钩。
fn arrow_head(tipx: i32, tipy: i32, ux: f64, uy: f64, thick: i32, pts: &mut Vec<(i32, i32)>) {
    let l = (10 + thick * 3) as f64;
    let (ca, sa) = (0.5f64.cos(), 0.5f64.sin());
    let b1 = (-ux * ca + uy * sa, -ux * sa - uy * ca);
    let b2 = (-ux * ca - uy * sa, ux * sa - uy * ca);
    line_pts(tipx, tipy, (tipx as f64 + l * b1.0) as i32, (tipy as f64 + l * b1.1) as i32, pts);
    line_pts(tipx, tipy, (tipx as f64 + l * b2.0) as i32, (tipy as f64 + l * b2.1) as i32, pts);
}

/// 圆弧采样
fn arc_pts(cx: i32, cy: i32, r: i32, a0: f64, a1: f64, pts: &mut Vec<(i32, i32)>) {
    let n = 12;
    for i in 0..=n {
        let a = a0 + (a1 - a0) * i as f64 / n as f64;
        pts.push(((cx as f64 + r as f64 * a.cos()) as i32, (cy as f64 + r as f64 * a.sin()) as i32));
    }
}

/// 圆角矩形轮廓
fn rrect_outline(lx: i32, ly: i32, rx: i32, ry: i32, pts: &mut Vec<(i32, i32)>) {
    let r = rrect_radius(rx - lx, ry - ly);
    line_pts(lx + r, ly, rx - r, ly, pts);
    line_pts(rx, ly + r, rx, ry - r, pts);
    line_pts(rx - r, ry, lx + r, ry, pts);
    line_pts(lx, ry - r, lx, ly + r, pts);
    let pi = std::f64::consts::PI;
    arc_pts(rx - r, ly + r, r, -pi / 2.0, 0.0, pts);
    arc_pts(rx - r, ry - r, r, 0.0, pi / 2.0, pts);
    arc_pts(lx + r, ry - r, r, pi / 2.0, pi, pts);
    arc_pts(lx + r, ly + r, r, pi, pi * 1.5, pts);
}

/// 标注轮廓采样点（thick 影响虚线间隔与箭头大小）。
fn anno_points(kind: i32, x1: i32, y1: i32, x2: i32, y2: i32, thick: i32) -> Vec<(i32, i32)> {
    let (lx, ly, rx, ry) = (x1.min(x2), y1.min(y2), x1.max(x2), y1.max(y2));
    let mut pts = Vec::new();
    match kind {
        KIND_RECT => {
            for x in lx..=rx {
                pts.push((x, ly));
                pts.push((x, ry));
            }
            for y in ly..=ry {
                pts.push((lx, y));
                pts.push((rx, y));
            }
        }
        KIND_ELLIPSE => {
            let (cx, cy) = ((lx + rx) as f64 / 2.0, (ly + ry) as f64 / 2.0);
            let (ax, ay) = ((rx - lx) as f64 / 2.0, (ry - ly) as f64 / 2.0);
            let n = (((rx - lx) + (ry - ly)) as usize).max(8) * 4;
            for i in 0..n {
                let t = i as f64 / n as f64 * std::f64::consts::TAU;
                pts.push(((cx + ax * t.cos()) as i32, (cy + ay * t.sin()) as i32));
            }
        }
        KIND_RRECT => rrect_outline(lx, ly, rx, ry, &mut pts),
        KIND_LINE => line_pts(x1, y1, x2, y2, &mut pts),
        KIND_DASH => dash_pts(x1, y1, x2, y2, thick, &mut pts),
        KIND_ARROW | KIND_ARROW2 => {
            line_pts(x1, y1, x2, y2, &mut pts);
            let (dx, dy) = ((x2 - x1) as f64, (y2 - y1) as f64);
            let len = (dx * dx + dy * dy).sqrt().max(1.0);
            let (ux, uy) = (dx / len, dy / len);
            arrow_head(x2, y2, ux, uy, thick, &mut pts);
            if kind == KIND_ARROW2 {
                arrow_head(x1, y1, -ux, -uy, thick, &mut pts);
            }
        }
        KIND_WAVE => {
            // 波浪线：沿起点→终点方向正弦（波长约 12px、振幅 4px）
            let (fx, fy) = (x1 as f64, y1 as f64);
            let (dx, dy) = ((x2 - x1) as f64, (y2 - y1) as f64);
            let len = (dx * dx + dy * dy).sqrt().max(1.0);
            let (nx, ny) = (-dy / len, dx / len);
            let waves = (len / 12.0).max(1.0);
            let steps = (len as i32).max(8);
            for i in 0..=steps {
                let t = i as f64 / steps as f64;
                let off = (t * waves * std::f64::consts::TAU).sin() * 4.0;
                pts.push(((fx + dx * t + nx * off) as i32, (fy + dy * t + ny * off) as i32));
            }
        }
        _ => {}
    }
    pts
}

/// GDI 绘制文本/符号（预览用）。
unsafe fn draw_text_gdi(hdc: HDC, x: i32, y: i32, text: &str, font: i32, color: u32, face: &str) {
    if text.is_empty() {
        return;
    }
    let f = CreateFontW(-font, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 4, 0, widez(face).as_ptr());
    let oldf = SelectObject(hdc, f as HGDIOBJ);
    SetBkMode(hdc, TRANSPARENT as i32);
    SetTextColor(hdc, color);
    let w: Vec<u16> = text.encode_utf16().collect();
    TextOutW(hdc, x, y, w.as_ptr(), w.len() as i32);
    SelectObject(hdc, oldf);
    DeleteObject(f);
}

/// GDI 预览标注（调用方已裁剪到选区；打码与落盘同为块平均色）。
unsafe fn draw_anno_gdi(hdc: HDC, ui: &SnipUi, a: &Anno) {
    let (lx, ly, rx, ry) = (a.x1.min(a.x2), a.y1.min(a.y2), a.x1.max(a.x2), a.y1.max(a.y2));
    match a.kind {
        KIND_MOSAIC => {
            let block = a.block.max(2);
            let (vw, vh) = (ui.cap.vw, ui.cap.vh);
            let screen = std::slice::from_raw_parts(ui.cap.bits, vw as usize * vh as usize * 4);
            let mut by = ly;
            while by < ry {
                let mut bx = lx;
                while bx < rx {
                    let (ex, ey) = ((bx + block).min(rx), (by + block).min(ry));
                    let (b, g, r) = avg_block(screen, vw as usize, bx, by, ex.min(vw), ey.min(vh));
                    let brush = CreateSolidBrush(((b as u32) << 16) | ((g as u32) << 8) | r as u32);
                    FillRect(hdc, &RECT { left: bx, top: by, right: ex, bottom: ey }, brush);
                    DeleteObject(brush);
                    bx += block;
                }
                by += block;
            }
        }
        KIND_TEXT => draw_text_gdi(hdc, a.x1, a.y1, &a.text, a.font, a.color, "Microsoft YaHei UI"),
        KIND_SYM => draw_text_gdi(hdc, a.x1, a.y1, &a.text, a.font, a.color, "Segoe UI Symbol"),
        _ => {
            let pen = CreatePen(PS_SOLID as i32, a.thick.max(1), a.color);
            let old_pen = SelectObject(hdc, pen);
            let old_brush = SelectObject(hdc, GetStockObject(NULL_BRUSH));
            match a.kind {
                KIND_RECT => {
                    Rectangle(hdc, lx, ly, rx + 1, ry + 1); // GDI 不含右/下边，+1 对齐
                }
                KIND_ELLIPSE => {
                    Ellipse(hdc, lx, ly, rx + 1, ry + 1);
                }
                KIND_RRECT => {
                    let r = rrect_radius(rx - lx, ry - ly);
                    RoundRect(hdc, lx, ly, rx + 1, ry + 1, r * 2, r * 2);
                }
                _ => {
                    for (i, (px, py)) in anno_points(a.kind, a.x1, a.y1, a.x2, a.y2, a.thick).into_iter().enumerate() {
                        if i == 0 {
                            MoveToEx(hdc, px, py, std::ptr::null_mut());
                        } else {
                            LineTo(hdc, px, py);
                        }
                    }
                }
            }
            SelectObject(hdc, old_pen);
            SelectObject(hdc, old_brush);
            DeleteObject(pen);
        }
    }
}

/// 实心圆盘（半径 r），COLORREF 0x00BBGGRR（低字节=R）→ BGRA；越界自动裁剪。
fn plot_disc(buf: &mut [u8], w: i32, h: i32, cx: i32, cy: i32, r: i32, color: u32) {
    let (rr, g, b) = ((color & 0xFF) as u8, ((color >> 8) & 0xFF) as u8, ((color >> 16) & 0xFF) as u8);
    for dy in -r..=r {
        for dx in -r..=r {
            if dx * dx + dy * dy > r * r {
                continue;
            }
            let (x, y) = (cx + dx, cy + dy);
            if x < 0 || y < 0 || x >= w || y >= h {
                continue;
            }
            let i = (y as usize * w as usize + x as usize) * 4;
            buf[i] = b;
            buf[i + 1] = g;
            buf[i + 2] = rr;
            buf[i + 3] = 255;
        }
    }
}

/// 打码：每个 block 块填块内平均色（与预览一致）。
fn mosaic_region(buf: &mut [u8], w: i32, h: i32, x1: i32, y1: i32, x2: i32, y2: i32, block: i32) {
    let block = block.max(2);
    let (x1, y1, x2, y2) = (x1.max(0), y1.max(0), x2.min(w), y2.min(h));
    let mut by = y1;
    while by < y2 {
        let mut bx = x1;
        while bx < x2 {
            let (ex, ey) = ((bx + block).min(x2), (by + block).min(y2));
            let (b, g, r) = avg_block(buf, w as usize, bx, by, ex, ey);
            for y in by..ey {
                for x in bx..ex {
                    let i = (y as usize * w as usize + x as usize) * 4;
                    buf[i] = b;
                    buf[i + 1] = g;
                    buf[i + 2] = r;
                    buf[i + 3] = 255;
                }
            }
            bx += block;
        }
        by += block;
    }
}

/// 文本/符号软件渲染：GDI 白字黑底栅格化 → 以灰度为 alpha 把颜色混入目标像素（抗锯齿无杂边）。
fn render_text_sw(buf: &mut [u8], w: i32, h: i32, x: i32, y: i32, text: &str, font: i32, color: u32, symfont: bool) {
    if text.trim().is_empty() {
        return;
    }
    unsafe {
        let face = if symfont { "Segoe UI Symbol" } else { "Microsoft YaHei UI" };
        let sdc = GetDC(std::ptr::null_mut());
        if sdc.is_null() {
            return;
        }
        let dc = CreateCompatibleDC(sdc);
        let f = CreateFontW(-font, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 4, 0, widez(face).as_ptr());
        let oldf = SelectObject(dc, f as HGDIOBJ);
        let wide: Vec<u16> = text.encode_utf16().collect();
        let mut sz = SIZE { cx: 0, cy: 0 };
        GetTextExtentPoint32W(dc, wide.as_ptr(), wide.len() as i32, &mut sz);
        let (tw, th) = (sz.cx.max(1), sz.cy.max(1));
        let mut bi: BITMAPINFO = std::mem::zeroed();
        bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bi.bmiHeader.biWidth = tw;
        bi.bmiHeader.biHeight = -th;
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = 0;
        bi.bmiHeader.biSizeImage = (tw * th * 4) as u32;
        let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
        let bmp = CreateDIBSection(sdc, &bi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
        if !bmp.is_null() && !bits.is_null() {
            let oldbmp = SelectObject(dc, bmp);
            let n = (tw * th * 4) as usize;
            let px = std::slice::from_raw_parts_mut(bits as *mut u8, n);
            for v in px.iter_mut() {
                *v = 0;
            }
            SetBkMode(dc, TRANSPARENT as i32);
            SetTextColor(dc, 0x00FF_FFFF);
            TextOutW(dc, 0, 0, wide.as_ptr(), wide.len() as i32);
            let (cr, cg, cb) = ((color & 0xFF) as u32, ((color >> 8) & 0xFF) as u32, ((color >> 16) & 0xFF) as u32);
            for py in 0..th {
                for pxx in 0..tw {
                    let a = px[((py * tw + pxx) * 4) as usize] as u32; // 白字灰度 = alpha
                    if a == 0 {
                        continue;
                    }
                    let (dx, dy) = (x + pxx, y + py);
                    if dx < 0 || dy < 0 || dx >= w || dy >= h {
                        continue;
                    }
                    let di = (dy as usize * w as usize + dx as usize) * 4;
                    let inv = 255 - a;
                    buf[di] = ((buf[di] as u32 * inv + cb * a) / 255) as u8;
                    buf[di + 1] = ((buf[di + 1] as u32 * inv + cg * a) / 255) as u8;
                    buf[di + 2] = ((buf[di + 2] as u32 * inv + cr * a) / 255) as u8;
                    buf[di + 3] = 255;
                }
            }
            SelectObject(dc, oldbmp);
            DeleteObject(bmp);
        }
        SelectObject(dc, oldf);
        DeleteObject(f);
        DeleteDC(dc);
        ReleaseDC(std::ptr::null_mut(), sdc);
    }
}

/// 把标注叠加进选区像素：ox/oy = 选区客户区原点，标注坐标减之即区域局部坐标。
/// 按绘制顺序叠加；超出选区的部分自然裁剪。
fn apply_annotations(buf: &mut [u8], w: i32, h: i32, ox: i32, oy: i32, annos: &[Anno]) {
    for a in annos {
        let (x1, y1, x2, y2) = (a.x1 - ox, a.y1 - oy, a.x2 - ox, a.y2 - oy);
        match a.kind {
            KIND_MOSAIC => mosaic_region(buf, w, h, x1.min(x2), y1.min(y2), x1.max(x2), y1.max(y2), a.block),
            KIND_TEXT => render_text_sw(buf, w, h, x1, y1, &a.text, a.font, a.color, false),
            KIND_SYM => render_text_sw(buf, w, h, x1, y1, &a.text, a.font, a.color, true),
            _ => {
                for (px, py) in anno_points(a.kind, x1, y1, x2, y2, a.thick) {
                    plot_disc(buf, w, h, px, py, (a.thick / 2).max(1), a.color);
                }
            }
        }
    }
}

/* ---------------- GDI 截屏 ---------------- */

unsafe fn capture_screen() -> Option<Capture> {
    let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
    let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if vw <= 0 || vh <= 0 {
        return None;
    }
    let sdc = GetDC(std::ptr::null_mut());
    if sdc.is_null() {
        return None;
    }
    let mut bi: BITMAPINFO = std::mem::zeroed();
    bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
    bi.bmiHeader.biWidth = vw;
    bi.bmiHeader.biHeight = -vh; // 负高 = top-down，屏幕坐标系一致
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = 0; // BI_RGB
    bi.bmiHeader.biSizeImage = (vw * vh * 4) as u32;

    let mut bits_raw: *mut core::ffi::c_void = std::ptr::null_mut();
    let mut bits_dim: *mut core::ffi::c_void = std::ptr::null_mut();
    let hbm_raw = CreateDIBSection(sdc, &bi, DIB_RGB_COLORS, &mut bits_raw, std::ptr::null_mut(), 0);
    let hbm_dim = CreateDIBSection(sdc, &bi, DIB_RGB_COLORS, &mut bits_dim, std::ptr::null_mut(), 0);
    if hbm_raw.is_null() || hbm_dim.is_null() || bits_raw.is_null() || bits_dim.is_null() {
        if !hbm_raw.is_null() {
            DeleteObject(hbm_raw);
        }
        if !hbm_dim.is_null() {
            DeleteObject(hbm_dim);
        }
        ReleaseDC(std::ptr::null_mut(), sdc);
        return None;
    }
    let raw_dc = CreateCompatibleDC(sdc);
    let dim_dc = CreateCompatibleDC(sdc);
    if raw_dc.is_null() || dim_dc.is_null() {
        DeleteObject(hbm_raw);
        DeleteObject(hbm_dim);
        if !raw_dc.is_null() {
            DeleteDC(raw_dc);
        }
        if !dim_dc.is_null() {
            DeleteDC(dim_dc);
        }
        ReleaseDC(std::ptr::null_mut(), sdc);
        return None;
    }
    let raw_old = SelectObject(raw_dc, hbm_raw);
    let dim_old = SelectObject(dim_dc, hbm_dim);
    // CAPTUREBLT 连分层窗口一起抓；个别驱动不支持时回退纯 SRCCOPY
    let mut ok = BitBlt(raw_dc, 0, 0, vw, vh, sdc, vx, vy, SRCCOPY | CAPTUREBLT) != 0;
    if !ok {
        ok = BitBlt(raw_dc, 0, 0, vw, vh, sdc, vx, vy, SRCCOPY) != 0;
    }
    if ok {
        BitBlt(dim_dc, 0, 0, vw, vh, sdc, vx, vy, SRCCOPY);
    }
    ReleaseDC(std::ptr::null_mut(), sdc);
    if !ok {
        SelectObject(raw_dc, raw_old);
        SelectObject(dim_dc, dim_old);
        DeleteObject(hbm_raw);
        DeleteObject(hbm_dim);
        DeleteDC(raw_dc);
        DeleteDC(dim_dc);
        return None;
    }
    // 暗化副本：区域外打 50% 暗罩（RGB 减半，视觉上即半透明黑罩）
    let n = (vw * vh * 4) as usize;
    let src = std::slice::from_raw_parts(bits_raw as *const u8, n);
    let dst = std::slice::from_raw_parts_mut(bits_dim as *mut u8, n);
    for i in 0..n {
        dst[i] = src[i] >> 1;
    }
    Some(Capture {
        vx,
        vy,
        vw,
        vh,
        raw_dc,
        dim_dc,
        raw_bmp: hbm_raw,
        dim_bmp: hbm_dim,
        raw_old,
        dim_old,
        bits: bits_raw as *mut u8,
    })
}

/// 从整屏 top-down BGRA 里抠出选区像素。
fn extract_region(bits: *const u8, vw: usize, x: i32, y: i32, w: i32, h: i32) -> Vec<u8> {
    let (w, h) = (w as usize, h as usize);
    let mut out = vec![0u8; w * h * 4];
    unsafe {
        for r in 0..h {
            let src_off = ((y as usize + r) * vw + x as usize) * 4;
            std::ptr::copy_nonoverlapping(bits.add(src_off), out.as_mut_ptr().add(r * w * 4), w * 4);
        }
    }
    out
}

/* ---------------- 结果处理：缓存 / 剪贴板 / 另存 ---------------- */

/// 相对路径 → web-studio 根目录；绝对路径原样。结尾无 .bmp/.png 时视为目录，落 last.bmp。
fn cache_or_save_path(root: &Path, raw: &str) -> PathBuf {
    let t = raw.trim().replace('\\', "/");
    let p: PathBuf = if t.is_empty() {
        root.join(".temp/screencut/last.bmp")
    } else if util::looks_absolute(&t) {
        PathBuf::from(&t)
    } else {
        root.join(&t)
    };
    let l = p.to_string_lossy().to_lowercase();
    if l.ends_with(".bmp") || l.ends_with(".png") {
        p
    } else {
        p.join("last.bmp")
    }
}

fn write_image(path: &Path, w: i32, h: i32, bgra: &[u8]) -> std::io::Result<()> {
    if path.to_string_lossy().to_lowercase().ends_with(".png") {
        write_png(path, w, h, bgra)
    } else {
        write_bmp(path, w, h, bgra)
    }
}

/// 24bpp 经典 BMP 位图（bottom-up + 行对齐）。
fn write_bmp(path: &Path, w: i32, h: i32, bgra: &[u8]) -> std::io::Result<()> {
    let (w, h) = (w as usize, h as usize);
    let row = (w * 3 + 3) / 4 * 4;
    let pad = row - w * 3;
    let image = row * h;
    let mut out = Vec::with_capacity(54 + image);
    out.extend_from_slice(&[0x42u8, 0x4D]); // "BM"
    out.extend_from_slice(&((54 + image) as u32).to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&54u32.to_le_bytes());
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&(w as i32).to_le_bytes());
    out.extend_from_slice(&(h as i32).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&24u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    out.extend_from_slice(&(image as u32).to_le_bytes());
    out.extend_from_slice(&[0u8; 16]); // 分辨率 / 调色板 / 重要色数
    for y in (0..h).rev() {
        let mut line = Vec::with_capacity(row);
        for x in 0..w {
            let i = (y * w + x) * 4;
            line.push(bgra[i]);
            line.push(bgra[i + 1]);
            line.push(bgra[i + 2]);
        }
        line.extend(std::iter::repeat(0u8).take(pad));
        out.extend_from_slice(&line);
    }
    util::write_bytes(path, &out)
}

fn png_err(e: png::EncodingError) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::Other, e.to_string())
}

/// PNG（真彩色 RGB，不带无意义 alpha）。
fn write_png(path: &Path, w: i32, h: i32, bgra: &[u8]) -> std::io::Result<()> {
    let (w, h) = (w as usize, h as usize);
    let mut rgb = Vec::with_capacity(w * h * 3);
    for px in bgra.chunks_exact(4) {
        rgb.extend_from_slice(&[px[2], px[1], px[0]]);
    }
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let file = std::fs::File::create(path)?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), w as u32, h as u32);
    enc.set_color(png::ColorType::Rgb);
    enc.set_depth(png::BitDepth::Eight);
    let mut wr = enc.write_header().map_err(png_err)?;
    wr.write_image_data(&rgb).map_err(png_err)?;
    wr.finish().map_err(png_err)?;
    Ok(())
}

/// CF_DIB（40B BITMAPINFOHEADER + bottom-up 32bpp BGRA）放入系统剪贴板。
fn set_clipboard_dib(w: usize, h: usize, bgra: &[u8]) -> bool {
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return false;
        }
        EmptyClipboard();
        let size = 40 + w * h * 4;
        let hg = GlobalAlloc(GMEM_MOVEABLE, size);
        if hg.is_null() {
            CloseClipboard();
            return false;
        }
        let p = GlobalLock(hg) as *mut u8;
        if p.is_null() {
            GlobalFree(hg);
            CloseClipboard();
            return false;
        }
        let mut hdr: Vec<u8> = Vec::with_capacity(40);
        hdr.extend_from_slice(&40u32.to_le_bytes());
        hdr.extend_from_slice(&(w as i32).to_le_bytes());
        hdr.extend_from_slice(&(h as i32).to_le_bytes());
        hdr.extend_from_slice(&1u16.to_le_bytes());
        hdr.extend_from_slice(&32u16.to_le_bytes());
        hdr.extend_from_slice(&0u32.to_le_bytes());
        hdr.extend_from_slice(&((w * h * 4) as u32).to_le_bytes());
        hdr.extend_from_slice(&[0u8; 16]);
        std::ptr::copy_nonoverlapping(hdr.as_ptr(), p, 40);
        for row in 0..h {
            let src_off = (h - 1 - row) * w * 4; // 源 top-down → DIB bottom-up
            let dst_off = 40 + row * w * 4;
            std::ptr::copy_nonoverlapping(bgra.as_ptr().add(src_off), p.add(dst_off), w * 4);
            let mut c = dst_off + 3; // alpha 拉满，部分识别 alpha 的目标程序不透明显示
            while c < dst_off + w * 4 {
                *p.add(c) = 0xFF;
                c += 4;
            }
        }
        GlobalUnlock(hg);
        let ok = !SetClipboardData(CF_DIB as u32, hg).is_null();
        if !ok {
            GlobalFree(hg);
        }
        CloseClipboard();
        ok
    }
}

fn finish_snip(app: &App, cfg: &Cfg, sel: (i32, i32, i32, i32), virt: (i32, i32), bgra: &[u8], clipboard: bool, save_override: Option<&Path>) {
    let (x, y, w, h) = sel;
    let mut notes: Vec<String> = Vec::new();
    // 1) 缓存位图（始终写）
    let cache = cache_or_save_path(&app.root, &cfg.cache_path);
    match write_image(&cache, w, h, bgra) {
        Ok(_) => notes.push(format!("缓存→{}", cache.to_string_lossy())),
        Err(e) => notes.push(format!("缓存失败（{}）", e)),
    }
    // 2) 剪贴板（操作条选择或 auto 模式按配置）
    if clipboard {
        if set_clipboard_dib(w as usize, h as usize, bgra) {
            notes.push("已进剪贴板".to_string());
        } else {
            notes.push("剪贴板写入失败".to_string());
        }
    }
    // 3) 另存：操作条「另存为」选定的文件优先，否则 auto 模式按配置 savePath
    let save_target: Option<PathBuf> = match save_override {
        Some(p) => Some(p.to_path_buf()),
        None if !cfg.save_path.trim().is_empty() => Some(cache_or_save_path(&app.root, &cfg.save_path)),
        None => None,
    };
    if let Some(sp) = save_target {
        match write_image(&sp, w, h, bgra) {
            Ok(_) => notes.push(format!("另存→{}", sp.to_string_lossy())),
            Err(e) => notes.push(format!("另存失败（{}）", e)),
        }
    }
    app.log(
        "screencut",
        &format!(
            "截图完成 {}×{} @({},{})：{}",
            w,
            h,
            virt.0 + x,
            virt.1 + y,
            notes.join("，")
        ),
    );
}

/* ---------------- /api/screencut ---------------- */

/// GET /api/screencut：当前配置与运行状态。
pub fn status(app: &App) -> Value {
    let cfg = load_cfg(app);
    let save_target = if cfg.save_path.trim().is_empty() {
        "".to_string()
    } else {
        cache_or_save_path(&app.root, &cfg.save_path).to_string_lossy().into_owned()
    };
    json!({
        "ok": true,
        "configPath": "config/screencut.yml",
        "enabled": cfg.enabled,
        "hotkey": cfg.hotkey,
        "hotkeyRegistered": REG_OK.load(Ordering::SeqCst),
        "cachePath": cache_or_save_path(&app.root, &cfg.cache_path).to_string_lossy(),
        "clipboard": cfg.clipboard,
        "savePath": save_target,
        "askAfterSnip": cfg.ask_after_snip,
        "running": THREAD_ID.load(Ordering::SeqCst) != 0,
    })
}

/// POST /api/screencut {action:"trigger"}：等价于按一次热键。
pub fn trigger(app: &App) -> Result<Value, ApiErr> {
    if THREAD_ID.load(Ordering::SeqCst) == 0 {
        return Err((503, "NOT_RUNNING".into(), "截图服务未运行（需由 studio.exe 启动服务）".into()));
    }
    if SNIPPING.load(Ordering::SeqCst) {
        return Err((409, "BUSY".into(), "正在截图中".into()));
    }
    let cfg = load_cfg(app);
    if !cfg.enabled {
        return Err((400, "DISABLED".into(), "截图功能已在 config/screencut.yml 停用（enabled: false）".into()));
    }
    let tid = THREAD_ID.load(Ordering::SeqCst);
    if unsafe { PostThreadMessageW(tid, TRIGGER_MSG, 0, 0) } != 0 {
        Ok(json!({"ok": true, "triggered": true}))
    } else {
        Err((500, "POST_FAIL".into(), "触发消息发送失败".into()))
    }
}

/* ---------------- 单元测试（纯逻辑，不触屏不弹窗） ---------------- */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_hotkey_variants() {
        let hk = parse_hotkey("ctrl+f1").unwrap();
        assert_eq!((hk.mods, hk.vk), (MOD_CONTROL, 0x70));
        let hk = parse_hotkey("Ctrl+Shift+S").unwrap();
        assert_eq!(hk.vk, b'S' as u32);
        assert_eq!(hk.mods, MOD_CONTROL | MOD_SHIFT);
        let hk = parse_hotkey("alt+win+F12").unwrap();
        assert_eq!(hk.vk, 0x7B);
        assert_eq!(hk.mods, MOD_ALT | MOD_WIN);
        assert!(parse_hotkey("ctrl").is_none()); // 只有修饰键
        assert!(parse_hotkey("a+b").is_none()); // 双尾键
        assert!(parse_hotkey("f0").is_none()); // F 序列越界
        assert!(parse_hotkey("f99").is_none());
        assert!(parse_hotkey("你好").is_none()); // 非法尾键
    }

    #[test]
    fn parse_cfg_variants() {
        let cfg = parse_cfg("\u{FEFF}enabled: false\r\nsavePath: \"e:/shots/last.png\"\r\n# 注释\r\nclipboard: off\r\n");
        assert!(!cfg.enabled); // BOM 后第一行仍被正确解析
        assert_eq!(cfg.save_path, "e:/shots/last.png");
        assert!(!cfg.clipboard);
        assert_eq!(cfg.hotkey, "ctrl+f1"); // 未给字段保持默认
        assert!(cfg.ask_after_snip); // 默认弹操作条
        let cfg2 = parse_cfg("askAfterSnip: false\r\n");
        assert!(!cfg2.ask_after_snip);
        assert!(cfg2.enabled); // 其余字段不受影响
    }

    #[test]
    fn save_path_derivation() {
        // 相对路径 → 数据根下；结尾无扩展名视为目录
        assert_eq!(
            cache_or_save_path(Path::new("C:/w"), "shots"),
            PathBuf::from("C:/w/shots/last.bmp")
        );
        assert_eq!(
            cache_or_save_path(Path::new("C:/w"), "sub/shot.png"),
            PathBuf::from("C:/w/sub/shot.png")
        );
        // 绝对路径原样
        assert_eq!(
            cache_or_save_path(Path::new("C:/w"), "e:\\shots\\last.png"),
            PathBuf::from("e:/shots/last.png")
        );
        // 留空 → 默认缓存位
        assert_eq!(
            cache_or_save_path(Path::new("C:/w"), "  "),
            PathBuf::from("C:/w/.temp/screencut/last.bmp")
        );
    }

    #[test]
    fn bmp_and_png_roundtrip() {
        let dir = Path::new(".temp/snip-unit");
        let _ = std::fs::remove_dir_all(dir);
        // 3×2 渐变测试图（BGRA）
        let mut bgra = Vec::new();
        for y in 0..2u8 {
            for x in 0..3u8 {
                bgra.extend_from_slice(&[x * 10, y * 20, 30, 255]);
            }
        }
        // BMP：文件头 + 尺寸公式
        let bmp = dir.join("t.bmp");
        write_bmp(&bmp, 3, 2, &bgra).unwrap();
        let bytes = std::fs::read(&bmp).unwrap();
        assert_eq!(&bytes[..2], b"BM");
        assert_eq!(bytes.len(), 54 + 12 * 2); // 24bpp 行对齐到 4：3px=9B → 12B
        // PNG：解码回尺寸与像素
        let png_path = dir.join("t.png");
        write_png(&png_path, 3, 2, &bgra).unwrap();
        let file = std::fs::File::open(&png_path).unwrap();
        let mut reader = png::Decoder::new(std::io::BufReader::new(file))
            .read_info()
            .unwrap();
        let (w, h) = (reader.info().width, reader.info().height);
        assert_eq!((w, h), (3, 2));
        let mut buf = vec![0u8; (w * h * 3) as usize];
        reader.next_frame(&mut buf).unwrap();
        assert_eq!(&buf[..3], &[30, 0, 0]); // 首像素 RGB：r=30, g=0, b=0
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 测试用标注构造（默认红 / 线宽 3 / 块 10 / 字号 26）
    fn ta(kind: i32, x1: i32, y1: i32, x2: i32, y2: i32) -> Anno {
        Anno { kind, x1, y1, x2, y2, color: ANNO_COLOR, thick: 3, block: 10, font: 26, text: String::new() }
    }

    #[test]
    fn anno_render_rect_ellipse_wave_mosaic() {
        let (w, h) = (60i32, 40i32);
        let mut buf = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                buf.extend_from_slice(&[(x * 4) as u8, (y * 6) as u8, 100, 255]);
            }
        }
        let orig = buf.clone();
        let px = |b: &[u8], x: i32, y: i32| -> [u8; 4] {
            let i = (y as usize * w as usize + x as usize) * 4;
            [b[i], b[i + 1], b[i + 2], b[i + 3]]
        };
        let red = [0x30u8, 0x3B, 0xFF, 255]; // #FF3B30 → BGRA
        // 标注坐标 = 区域局部 + 偏移 (100, 50)
        let annos = [
            ta(0, 105, 55, 125, 70),  // 方框 局部(5,5)-(25,20)
            ta(1, 135, 75, 155, 88),  // 圆框 局部(35,25)-(55,38)
            ta(2, 130, 60, 155, 60),  // 波浪线 局部(30,10)-(55,10)
            ta(3, 102, 75, 128, 88),  // 打码 局部(2,25)-(28,38)
        ];
        apply_annotations(&mut buf, w, h, 100, 50, &annos);
        // 方框：边框红、内部不变
        assert_eq!(px(&buf, 5, 5), red);
        assert_eq!(px(&buf, 25, 20), red);
        assert_eq!(px(&buf, 15, 5), red);
        assert_eq!(px(&buf, 15, 12), px(&orig, 15, 12));
        // 圆框：最右采样点红
        assert_eq!(px(&buf, 55, 31), red);
        // 波浪线：起点红
        assert_eq!(px(&buf, 30, 10), red);
        // 打码：10px 块内均匀且不同于原渐变
        let c0 = px(&buf, 2, 25);
        for y in 25..35 {
            for x in 2..12 {
                assert_eq!(px(&buf, x, y), c0);
            }
        }
        assert_ne!(c0, px(&orig, 2, 25));
        // 标注之外不变
        assert_eq!(px(&buf, 0, 0), px(&orig, 0, 0));
        assert_eq!(px(&buf, 59, 39), px(&orig, 59, 39));
    }

    #[test]
    fn anno_render_lines_arrows_rrect() {
        let (w, h) = (80i32, 80i32);
        let mut buf = vec![255u8; (w * h * 4) as usize]; // 纯白
        let px = |b: &[u8], x: i32, y: i32| -> [u8; 4] {
            let i = (y as usize * w as usize + x as usize) * 4;
            [b[i], b[i + 1], b[i + 2], b[i + 3]]
        };
        let red = [0x30u8, 0x3B, 0xFF, 255];
        // 偏移 (100,100)
        let annos = [
            ta(4, 105, 105, 140, 105), // 直线 局部(5,5)-(40,5)
            ta(5, 105, 115, 140, 115), // 虚线 局部(5,15)-(40,15)
            ta(6, 105, 125, 140, 125), // 单向箭头 局部(5,25)-(40,25)
            ta(7, 105, 135, 140, 135), // 双向箭头 局部(5,35)-(40,35)
            ta(8, 105, 145, 145, 175), // 圆角框 局部(5,45)-(45,75)，r=7
        ];
        apply_annotations(&mut buf, w, h, 100, 100, &annos);
        // 直线两端红
        assert_eq!(px(&buf, 5, 5), red);
        assert_eq!(px(&buf, 40, 5), red);
        // 虚线起点红
        assert_eq!(px(&buf, 5, 15), red);
        // 箭头尖端红（单向/双向）
        assert_eq!(px(&buf, 40, 25), red);
        assert_eq!(px(&buf, 40, 35), red);
        assert_eq!(px(&buf, 5, 35), red); // 双向箭头另一端也有头
        // 圆角框：上边中点红，直角顶点处因圆角而非红
        assert_eq!(px(&buf, 25, 45), red);
        assert_ne!(px(&buf, 5, 45), red);
    }

    #[test]
    fn mosaic_block_size_param() {
        let (w, h) = (40i32, 20i32);
        let mut buf = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                buf.extend_from_slice(&[(x * 5) as u8, (y * 9) as u8, 60, 255]);
            }
        }
        let px = |b: &[u8], x: i32, y: i32| -> [u8; 4] {
            let i = (y as usize * w as usize + x as usize) * 4;
            [b[i], b[i + 1], b[i + 2], b[i + 3]]
        };
        let mut a = ta(3, 100, 100, 140, 120); // 局部(0,0)-(40,20)
        a.block = 20; // 大块 → 20×20 一块
        apply_annotations(&mut buf, w, h, 100, 100, &[a]);
        let c0 = px(&buf, 0, 0);
        for y in 0..20 {
            for x in 0..20 {
                assert_eq!(px(&buf, x, y), c0);
            }
        }
    }
}
