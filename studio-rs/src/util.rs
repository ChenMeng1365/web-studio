//! 通用工具：时间、日志、路径守卫、智能解码、子进程执行、窗口与消息框。
//!
//! 设计要点（对齐 server.mjs 的行为，便于前端零改动）：
//! - 输出解码：UTF-8 严格优先、失败回退 GBK，跨块不截断多字节字符；
//! - 输入编码：GBK 逐字符编码，无法表示的字符拒绝执行（与 gbk-table 口径一致）；
//! - 执行：stdout/stderr 分开累计、200KB 截断、超时按进程树 taskkill。

use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONINFORMATION, MB_OK};

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const OUT_CAP: usize = 200_000;

/* ---------------- 时间 ---------------- */

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// UTC ISO-8601（带毫秒与 Z），与 JS `new Date().toISOString()` 同形。
pub fn iso_now() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let ms = d.subsec_millis();
    let (y, m, dd) = civil_from_days(secs.div_euclid(86_400));
    let rem = secs.rem_euclid(86_400);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        y,
        m,
        dd,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        ms
    )
}

/// 本地时间 `YYYY/MM/DD HH:MM:SS`（runtime.yml 的 scanned_at 口径）。
pub fn local_now() -> String {
    unsafe {
        let mut st: windows_sys::Win32::Foundation::SYSTEMTIME = std::mem::zeroed();
        windows_sys::Win32::System::SystemInformation::GetLocalTime(&mut st);
        format!(
            "{:04}/{:02}/{:02} {:02}:{:02}:{:02}",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond
        )
    }
}

/* ---------------- 日志与提示 ---------------- */

pub fn log_at(path: &Path, kind: &str, detail: &str) {
    let line = format!("[{}] [{}] {}\r\n", iso_now(), kind, detail);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    // 单文件超过 2MB 时滚到 .1，避免长期使用后无限增长
    if let Ok(md) = std::fs::metadata(path) {
        if md.len() > 2 * 1024 * 1024 {
            let bak = path.with_extension("log.1");
            let _ = std::fs::remove_file(&bak);
            let _ = std::fs::rename(path, bak);
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        use std::io::Write;
        let _ = f.write_all(line.as_bytes());
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 系统消息框（无控制台窗口时用于报告致命错误）。
pub fn msgbox(title: &str, text: &str) {
    let t = to_wide(title);
    let x = to_wide(text);
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            x.as_ptr(),
            t.as_ptr(),
            MB_OK | MB_ICONINFORMATION,
        );
    }
}

/* ---------------- 路径守卫 ---------------- */

/// 去掉首尾分隔符后按词法归一（等价 node 的 path.resolve + relative 判越界）。
pub fn normalize_abs(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 把相对路径安全解析到 workspace 内；越界返回 None。
pub fn resolve_in(ws: &Path, rel: &str) -> Option<PathBuf> {
    let cleaned = rel.trim_matches(|c| c == '\\' || c == '/');
    let joined = if cleaned.is_empty() {
        ws.to_path_buf()
    } else {
        ws.join(cleaned)
    };
    let abs = normalize_abs(&joined);
    if path_starts_with(&abs, ws) {
        Some(abs)
    } else {
        None
    }
}

/// 盘符绝对路径判定（如 `D:/x/y.md` 或 `D:\x\y.md`）。
pub fn looks_absolute(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
}

/// 带单文件支持的路径解析：allow_abs 为真且路径为盘符绝对路径时按绝对路径解析；
/// 其余情况（文件树、新建/重命名/删除等不带 abs 标志的调用）仍锁定在 workspace 内。
pub fn resolve_any(ws: &Path, rel: &str, allow_abs: bool) -> Option<PathBuf> {
    if allow_abs && looks_absolute(rel) {
        return Some(normalize_abs(Path::new(rel)));
    }
    resolve_in(ws, rel)
}

/// Windows 大小写不敏感的前缀判断（分隔符归一，兼容 yml 里的正斜杠路径）。
pub fn path_starts_with(p: &Path, base: &Path) -> bool {
    let p = p.to_string_lossy().replace('/', "\\").to_lowercase();
    let b = base.to_string_lossy().replace('/', "\\").to_lowercase();
    if p == b {
        return true;
    }
    let mut prefix = b.clone();
    if !prefix.ends_with('\\') && !prefix.ends_with('/') {
        prefix.push('\\');
    }
    p.starts_with(&prefix)
}

/// workspace 内的相对路径（正斜杠）。
pub fn rel_to(ws: &Path, abs: &Path) -> String {
    let a = abs.to_string_lossy().replace('/', "\\");
    let b = ws.to_string_lossy().replace('/', "\\");
    let lower_a = a.to_lowercase();
    let lower_b = b.to_lowercase();
    let tail = if lower_a == lower_b {
        ""
    } else if lower_a.starts_with(&(lower_b.trim_end_matches('\\').to_string() + "\\")) {
        &a[b.trim_end_matches('\\').len() + 1..]
    } else {
        a.as_str()
    };
    tail.trim_start_matches('\\').replace('\\', "/")
}

pub fn file_name_of(p: &Path) -> String {
    p.file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("")
        .to_string()
}

const TEXT_EXT: &[&str] = &[
    "md", "txt", "js", "mjs", "cjs", "ts", "json", "html", "css", "yml", "yaml", "toml", "ini",
    "sh", "rb", "py", "rs", "go", "java", "c", "h", "cpp", "hpp", "cc", "cxx", "sql", "sol", "erl",
    "lua", "pl", "php", "env", "gitignore", "editorconfig", "log", "svg",
];

pub fn is_text_ext(p: &Path) -> bool {
    let name = file_name_of(p).to_lowercase();
    if name == ".gitignore" || name == ".editorconfig" {
        return true;
    }
    match name.rsplit_once('.') {
        Some((_, ext)) => TEXT_EXT.contains(&ext),
        None => false,
    }
}

/* ---------------- 文本读写 ---------------- */

pub fn read_text(p: &Path) -> std::io::Result<String> {
    let bytes = std::fs::read(p)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn write_text(p: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(p, text.as_bytes())
}

/// 按字节写入（按原编码回存文本用）。
pub fn write_bytes(p: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(p, bytes)
}

/* ---------------- 文件文本判定与按编码解码 / 编码（兼容任意文件） ---------------- */

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum TextEncoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Gbk,
    Latin1,
}

impl TextEncoding {
    /// 与前端 / 接口字段一致的短标识。
    pub fn key(&self) -> &'static str {
        match self {
            TextEncoding::Utf8 => "utf8",
            TextEncoding::Utf8Bom => "utf8-bom",
            TextEncoding::Utf16Le => "utf16le",
            TextEncoding::Utf16Be => "utf16be",
            TextEncoding::Gbk => "gbk",
            TextEncoding::Latin1 => "latin1",
        }
    }

    /// 流式解码器（Latin-1 无需解码器，逐字节即字符）。
    pub fn new_decoder(&self) -> Option<encoding_rs::Decoder> {
        match self {
            TextEncoding::Utf8 | TextEncoding::Utf8Bom => Some(encoding_rs::UTF_8.new_decoder()),
            TextEncoding::Utf16Le => Some(encoding_rs::UTF_16LE.new_decoder()),
            TextEncoding::Utf16Be => Some(encoding_rs::UTF_16BE.new_decoder()),
            TextEncoding::Gbk => Some(encoding_rs::GBK.new_decoder()),
            TextEncoding::Latin1 => None,
        }
    }

    pub fn from_key(s: &str) -> TextEncoding {
        match s {
            "utf8-bom" => TextEncoding::Utf8Bom,
            "utf16le" => TextEncoding::Utf16Le,
            "utf16be" => TextEncoding::Utf16Be,
            "gbk" => TextEncoding::Gbk,
            "latin1" => TextEncoding::Latin1,
            _ => TextEncoding::Utf8,
        }
    }
}

/// GBK 可严格解码（仅允许「末尾 1 个替换符」= 头部截断造成）。
fn gbk_plausible(head: &[u8]) -> bool {
    if !head.iter().any(|b| *b >= 0x80) {
        return false; // 纯 ASCII 已由 UTF-8 分支接管
    }
    let (cow, _, _) = encoding_rs::GBK.decode(head);
    let bad = cow.matches('\u{FFFD}').count();
    bad == 0 || (bad == 1 && cow.ends_with('\u{FFFD}'))
}

/// 单字节（Latin-1 / CP1252 类）可读性启发：无 NUL、控制字符极少、有可见 ASCII。
fn latin1_plausible(head: &[u8]) -> bool {
    if head.is_empty() || head.contains(&0) {
        return false;
    }
    let ctrl = head
        .iter()
        .filter(|b| **b < 0x20 && !matches!(**b, b'\n' | b'\r' | b'\t' | 0x0c | 0x1b))
        .count();
    ctrl * 100 < head.len() && head.iter().any(|b| (0x20..0x7f).contains(b))
}

/// 判定文件是否文本以及其编码；None = 二进制（HEX 视图）。
pub fn detect_text(head: &[u8]) -> Option<TextEncoding> {
    if head.is_empty() {
        return Some(TextEncoding::Utf8);
    }
    if head.len() >= 2 && head[0] == 0xFF && head[1] == 0xFE {
        return Some(TextEncoding::Utf16Le);
    }
    if head.len() >= 2 && head[0] == 0xFE && head[1] == 0xFF {
        return Some(TextEncoding::Utf16Be);
    }
    if head.contains(&0) {
        return None; // 无 BOM 的含 NUL 数据一律按二进制
    }
    if head.len() >= 3 && head[0] == 0xEF && head[1] == 0xBB && head[2] == 0xBF {
        return Some(TextEncoding::Utf8Bom);
    }
    match std::str::from_utf8(head) {
        Ok(_) => return Some(TextEncoding::Utf8),
        Err(e) if e.error_len().is_none() => return Some(TextEncoding::Utf8), // 头部截断的多字节
        Err(_) => {}
    }
    if gbk_plausible(head) {
        return Some(TextEncoding::Gbk);
    }
    if latin1_plausible(head) {
        return Some(TextEncoding::Latin1);
    }
    None
}

/// 按编码解码整段字节（BOM 会被去掉）。
pub fn decode_bytes(bytes: &[u8], enc: TextEncoding) -> String {
    match enc {
        TextEncoding::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
        TextEncoding::Utf8Bom => {
            let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
            String::from_utf8_lossy(body).into_owned()
        }
        TextEncoding::Utf16Le => decode_utf16(bytes, false),
        TextEncoding::Utf16Be => decode_utf16(bytes, true),
        TextEncoding::Gbk => {
            let (cow, _, _) = encoding_rs::GBK.decode(bytes);
            cow.into_owned()
        }
        TextEncoding::Latin1 => bytes.iter().map(|b| *b as char).collect(),
    }
}

fn decode_utf16(bytes: &[u8], big_endian: bool) -> String {
    let mut body = bytes;
    if body.len() >= 2 {
        let (a, b) = (body[0], body[1]);
        if (a == 0xFF && b == 0xFE) || (a == 0xFE && b == 0xFF) {
            body = &body[2..];
        }
    }
    let units: Vec<u16> = body
        .chunks_exact(2)
        .map(|c| {
            if big_endian {
                u16::from_be_bytes([c[0], c[1]])
            } else {
                u16::from_le_bytes([c[0], c[1]])
            }
        })
        .collect();
    String::from_utf16_lossy(&units)
}

/* ---------------- 大文本流式分页：64KB 分块索引 + 按页定点读取 ----------------
   与 server.mjs 同一口径：索引记录每个分块起点的（字节偏移, 累计字符数），
   分块边界落在字符边界（解码器已消费字节处），翻页从最近边界起流式解码，不整文件载入。 */

const TEXT_CHUNK: usize = 65536;

pub struct TextIndex {
    pub entries: Vec<(u64, u64)>, // (byte, chars)
    pub total_chars: u64,
}

/// 流式扫描建立分块索引（内存只留当前块）。
pub fn build_text_index(path: &Path, size: u64, enc: TextEncoding) -> std::io::Result<TextIndex> {
    let mut f = std::fs::File::open(path)?;
    let mut decoder = enc.new_decoder();
    let mut entries: Vec<(u64, u64)> = vec![(0, 0)];
    let mut file_pos: u64 = 0;
    let mut chars: u64 = 0;
    let mut raw = vec![0u8; TEXT_CHUNK];
    loop {
        let want = (size - file_pos).min(TEXT_CHUNK as u64) as usize;
        let mut n = 0;
        while n < want {
            let r = f.read(&mut raw[n..want])?;
            if r == 0 {
                break;
            }
            n += r;
        }
        file_pos += n as u64;
        let last = file_pos >= size;
        let mut pending = 0usize;
        if let Some(dec) = decoder.as_mut() {
            let mut out = String::new();
            out.reserve(n * 3 + 16); // decode_to_string 不自动扩容：按最坏 3 倍（逐字节替换符）预留
            let (_res, read, _had) = dec.decode_to_string(&raw[..n], &mut out, last);
            chars += out.chars().count() as u64;
            pending = n - read; // 解码器留存的尾部字节：下一块起点回退到字符边界
        } else {
            chars += n as u64; // Latin-1：1 字节 = 1 字符
        }
        if last {
            break;
        }
        entries.push((file_pos - pending as u64, chars));
    }
    Ok(TextIndex { entries, total_chars: chars })
}

/// 按索引定点流式读取一页字符（从最近分块边界起读，跳过页首偏移）。
pub fn read_text_page(
    path: &Path,
    size: u64,
    enc: TextEncoding,
    idx: &TextIndex,
    char_start: u64,
    page_chars: usize,
) -> std::io::Result<String> {
    use std::io::{Seek, SeekFrom};
    let mut k = 0;
    for (i, e) in idx.entries.iter().enumerate() {
        if e.1 <= char_start {
            k = i;
        } else {
            break;
        }
    }
    let (start_byte, start_chars) = idx.entries[k];
    let mut skip = (char_start - start_chars) as usize;
    let mut f = std::fs::File::open(path)?;
    f.seek(SeekFrom::Start(start_byte))?;
    let mut decoder = enc.new_decoder();
    let mut out = String::new();
    let mut out_chars = 0usize;
    let mut file_pos = start_byte;
    let mut raw = vec![0u8; TEXT_CHUNK];
    while out_chars < page_chars && file_pos < size {
        let want = (size - file_pos).min(TEXT_CHUNK as u64) as usize;
        let mut n = 0;
        while n < want {
            let r = f.read(&mut raw[n..want])?;
            if r == 0 {
                break;
            }
            n += r;
        }
        file_pos += n as u64;
        let last = file_pos >= size;
        let mut s = String::new();
        if let Some(dec) = decoder.as_mut() {
            s.reserve(n * 3 + 16); // decode_to_string 不自动扩容，预留最坏 3 倍容量
            let (_res, _read, _had) = dec.decode_to_string(&raw[..n], &mut s, last);
        } else {
            s = raw[..n].iter().map(|b| *b as char).collect();
        }
        if skip > 0 {
            let cut = skip.min(s.chars().count());
            s = s.chars().skip(cut).collect();
            skip -= cut;
        }
        out_chars += s.chars().count();
        out.push_str(&s);
        if last {
            break;
        }
    }
    Ok(out.chars().take(page_chars).collect())
}

/// 按编码把文本编码回字节（原编码写回；BOM 保持）。
pub fn encode_text(text: &str, enc: TextEncoding) -> Vec<u8> {
    match enc {
        TextEncoding::Utf8 => text.as_bytes().to_vec(),
        TextEncoding::Utf8Bom => {
            let mut out = vec![0xEF, 0xBB, 0xBF];
            out.extend_from_slice(text.as_bytes());
            out
        }
        TextEncoding::Utf16Le => {
            let mut out = vec![0xFF, 0xFE];
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            out
        }
        TextEncoding::Utf16Be => {
            let mut out = vec![0xFE, 0xFF];
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
            out
        }
        TextEncoding::Gbk => {
            let (bytes, _bad) = encode_gbk(text);
            bytes
        }
        TextEncoding::Latin1 => text
            .chars()
            .map(|c| if (c as u32) <= 0xFF { c as u8 } else { b'?' })
            .collect(),
    }
}

/* ---------------- 智能解码（UTF-8 ↔ GBK） ---------------- */

pub struct SmartDecoder {
    pending: Vec<u8>,
}

impl SmartDecoder {
    pub fn new() -> Self {
        Self { pending: Vec::new() }
    }

    /// 返回 buf 末尾“可能不完整的 UTF-8 前缀”的起点，其余情况返回长度。
    fn cut_incomplete_utf8(buf: &[u8]) -> usize {
        let n = buf.len();
        if n == 0 || buf[n - 1] < 0x80 {
            return n;
        }
        let mut k = 1;
        while k <= 3 && k <= n {
            let b = buf[n - k];
            if (0xc2..=0xf4).contains(&b) {
                let need = if b >= 0xf0 {
                    4
                } else if b >= 0xe0 {
                    3
                } else {
                    2
                };
                return if k < need { n - k } else { n };
            }
            if b < 0x80 || b > 0xbf {
                return n;
            }
            k += 1;
        }
        n
    }

    pub fn feed(&mut self, chunk: &[u8]) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        let mut buf = std::mem::take(&mut self.pending);
        buf.extend_from_slice(chunk);
        let cut = Self::cut_incomplete_utf8(&buf);
        let body = &buf[..cut];
        let mut tail: Vec<u8> = buf[cut..].to_vec();
        let mut out = String::new();
        if !body.is_empty() {
            match std::str::from_utf8(body) {
                Ok(s) => out.push_str(s),
                Err(_) => {
                    let (cow, _, _) = encoding_rs::GBK.decode(body);
                    out.push_str(&cow);
                    if out.ends_with('\u{FFFD}') {
                        let last = body[body.len() - 1];
                        if (0x81..=0xfe).contains(&last) {
                            out.pop();
                            let mut t = vec![last];
                            t.extend_from_slice(&tail);
                            tail = t;
                        }
                    }
                }
            }
        }
        self.pending = tail;
        out
    }

    pub fn flush(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let buf = std::mem::take(&mut self.pending);
        let (cow, _, _) = encoding_rs::GBK.decode(&buf);
        cow.into_owned()
    }
}

/// 把命令按 GBK 编码；返回 (字节, 无法表示的字符)。
pub fn encode_gbk(input: &str) -> (Vec<u8>, String) {
    let mut out: Vec<u8> = Vec::with_capacity(input.len());
    let mut bad = String::new();
    for ch in input.chars() {
        if (ch as u32) <= 0x7f {
            out.push(ch as u8);
            continue;
        }
        let mut tmp = [0u8; 4];
        let s: &str = ch.encode_utf8(&mut tmp);
        let (cow, _, had_errors) = encoding_rs::GBK.encode(s);
        if had_errors {
            bad.push(ch);
        } else {
            out.extend_from_slice(&cow);
        }
    }
    (out, bad)
}

/* ---------------- 子进程执行 ---------------- */

pub struct ExecResult {
    pub exit: i32,
    pub stdout: String,
    pub stderr: String,
    pub ms: u64,
    pub timed_out: bool,
    pub truncated: bool,
}

/// 强制结束进程树（Windows）。
pub fn kill_tree(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/pid", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn drain(mut stream: Box<dyn Read + Send>, sink: Arc<Mutex<String>>, full: Arc<AtomicBool>) {
    let mut dec = SmartDecoder::new();
    let mut buf = [0u8; 8192];
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let piece = dec.feed(&buf[..n]);
                if piece.is_empty() {
                    continue;
                }
                let mut s = sink.lock().unwrap();
                if s.len() < OUT_CAP {
                    s.push_str(&piece);
                } else {
                    full.store(true, Ordering::Relaxed);
                }
            }
            Err(_) => break,
        }
    }
    let rest = dec.flush();
    if !rest.is_empty() {
        sink.lock().unwrap().push_str(&rest);
    }
}

/// 起一个无窗口子进程，等它结束或超时（超时按进程树强杀）。
pub fn exec_once(cmd: &str, args: &[String], cwd: &Path, timeout_ms: u64) -> ExecResult {
    let started = Instant::now();
    let mut child: Child = match Command::new(cmd)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return ExecResult {
                exit: -1,
                stdout: String::new(),
                stderr: e.to_string(),
                ms: 0,
                timed_out: false,
                truncated: false,
            }
        }
    };

    let out = Arc::new(Mutex::new(String::new()));
    let err = Arc::new(Mutex::new(String::new()));
    let full = Arc::new(AtomicBool::new(false));
    let mut handles = Vec::new();
    if let Some(s) = child.stdout.take() {
        let o = out.clone();
        let f = full.clone();
        handles.push(std::thread::spawn(move || drain(Box::new(s), o, f)));
    }
    if let Some(s) = child.stderr.take() {
        let e = err.clone();
        let f = full.clone();
        handles.push(std::thread::spawn(move || drain(Box::new(s), e, f)));
    }

    let pid = child.id();
    let mut timed_out = false;
    let exit_code;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                exit_code = st.code().unwrap_or(-1);
                break;
            }
            Ok(None) => {
                if started.elapsed().as_millis() as u64 >= timeout_ms {
                    timed_out = true;
                    kill_tree(pid);
                    let _ = child.wait();
                    exit_code = -1;
                    break;
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(_) => {
                exit_code = -1;
                break;
            }
        }
    }
    for h in handles {
        let _ = h.join();
    }
    let stdout = std::mem::take(&mut *out.lock().unwrap());
    let stderr = std::mem::take(&mut *err.lock().unwrap());
    ExecResult {
        exit: exit_code,
        stdout,
        stderr,
        ms: started.elapsed().as_millis() as u64,
        timed_out,
        truncated: full.load(Ordering::Relaxed),
    }
}

/* ---------------- PATH 探测 ---------------- */

pub fn where_is(name: &str) -> Option<String> {
    let out = Command::new("where")
        .arg(name)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|s| s.trim().to_string())
        .find(|s| !s.is_empty())
}

pub fn probe_version(exe: &str, arg: &str) -> String {
    let out = Command::new(exe)
        .arg(arg)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .output();
    match out {
        Ok(o) => {
            let mut text = String::from_utf8_lossy(&o.stdout).into_owned();
            text.push('\n');
            text.push_str(&String::from_utf8_lossy(&o.stderr));
            text.lines()
                .map(|s| s.trim())
                .find(|s| !s.is_empty())
                .unwrap_or("")
                .chars()
                .take(80)
                .collect()
        }
        Err(_) => String::new(),
    }
}

/* ---------------- HTTP 客户端小工具 ---------------- */

/// 用 GET 探测某端口是否是 web-studio 服务（必须带 X-Studio: 1）。
pub fn probe_studio(port: u16, timeout: Duration) -> Option<String> {
    use std::io::Write;
    use std::net::TcpStream;
    let addr = format!("127.0.0.1:{}", port);
    let mut stream = TcpStream::connect_timeout(&addr.parse().ok()?, timeout).ok()?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req = format!(
        "GET /api/ping HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Studio: 1\r\nConnection: close\r\n\r\n",
        port
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match stream.read(&mut buf) {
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
    let text = String::from_utf8_lossy(&raw);
    let status_ok = text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200");
    if !status_ok {
        return None;
    }
    let body = text.split("\r\n\r\n").nth(1).unwrap_or("");
    let body = body.trim();
    if !body.contains("\"ok\":true") {
        return None;
    }
    let v = serde_json::from_str::<serde_json::Value>(body).ok()?;
    Some(v.get("version").and_then(|x| x.as_str()).unwrap_or("?").to_string())
}

/* ---------------- 查询串 ---------------- */

pub fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        if b[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(b[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_query(q: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = q {
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = match pair.split_once('=') {
                Some((k, v)) => (k, v),
                None => (pair, ""),
            };
            map.insert(pct_decode(k), pct_decode(v));
        }
    }
    map
}

