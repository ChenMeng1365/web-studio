//! 持久终端会话：cmd / powershell 常驻子进程 + 增量输出轮询。
//!
//! 与 node 版保持同一套交互协议：
//! - 输入按 GBK 写入（管道按系统代码页读取），回显一行命令文本；
//! - 同一行再注入隐藏标记 `__WSMARK<n>__<cwd>~RC=<code>`，用于回收 cwd 与退出码；
//! - 输出方向用 SmartDecoder 智能解码，跨块多字节字符不截断。

use std::io::Write;
use std::os::windows::process::CommandExt;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::app::App;
use crate::util::{self, SmartDecoder, CREATE_NO_WINDOW};

pub const TERM_MAX_SESSIONS: usize = 6;
pub const TERM_IDLE_MS: u64 = 30 * 60 * 1000;

pub struct Term {
    pub sid: String,
    pub shell: String,
    pub origin: String,
    pub pid: u32,
    pub cwd: Mutex<String>,
    pub rc: Mutex<i32>,
    pub buf: Mutex<String>,
    pub last_active: Mutex<Instant>,
    pub mark_seq: AtomicU64,
    pub exited: AtomicBool,
    pub stdin: Mutex<Option<ChildStdin>>,
    dec: Mutex<SmartDecoder>,
}

fn new_sid() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut x = n ^ ((std::process::id() as u128) << 40);
    let mut s = String::new();
    for _ in 0..12 {
        s.push(char::from_digit((x & 0xf) as u32, 16).unwrap());
        x = x.rotate_right(7) ^ (x >> 3);
    }
    s
}

impl Term {
    fn append(&self, text: &str) {
        if text.is_empty() {
            return;
        }
        let mut b = self.buf.lock().unwrap();
        b.push_str(text);
    }

    /// 控制内存：超过 400KB 时保留尾部（按字符边界裁剪）。
    fn trim(&self) {
        let mut b = self.buf.lock().unwrap();
        if b.len() > 400_000 {
            let cut = b.len() - 400_000;
            let mut at = cut;
            while at < b.len() && !b.is_char_boundary(at) {
                at += 1;
            }
            let tail = b[at..].to_string();
            *b = tail;
        }
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "sid": self.sid,
            "shell": self.shell,
            "exited": self.exited.load(Ordering::Relaxed),
            "rc": *self.rc.lock().unwrap(),
            "cwd": self.cwd.lock().unwrap().clone(),
            "origin": self.origin,
        })
    }
}

/// 启动一个持久 shell；cwd 为绝对路径（调用方已校验在工作区内）。
pub fn start(app: &App, shell: &str, cwd: &std::path::Path, origin: &str) -> Result<Arc<Term>, String> {
    let is_ps = shell == "powershell";
    let mut cmd = Command::new(if is_ps { "powershell" } else { "cmd.exe" });
    if is_ps {
        cmd.args(["-NoLogo", "-NoProfile"]);
    } else {
        cmd.args(["/Q", "/K"]);
    }
    let mut child = cmd
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("启动 {} 失败：{}", shell, e))?;

    let term = Arc::new(Term {
        sid: new_sid(),
        shell: if is_ps { "powershell".into() } else { "cmd".into() },
        origin: if origin == "sandbox" { "sandbox".into() } else { "term".into() },
        pid: child.id(),
        cwd: Mutex::new(cwd.to_string_lossy().to_string()),
        rc: Mutex::new(0),
        buf: Mutex::new(String::new()),
        last_active: Mutex::new(Instant::now()),
        mark_seq: AtomicU64::new(0),
        exited: AtomicBool::new(false),
        stdin: Mutex::new(child.stdin.take()),
        dec: Mutex::new(SmartDecoder::new()),
    });

    for (idx, stream) in [child.stdout.take().map(StreamKind::Out), child.stderr.take().map(StreamKind::Err)]
        .into_iter()
        .flatten()
        .enumerate()
    {
        let _ = idx;
        let t = term.clone();
        std::thread::spawn(move || {
            use std::io::Read;
            let mut s: Box<dyn Read> = match stream {
                StreamKind::Out(x) => Box::new(x),
                StreamKind::Err(x) => Box::new(x),
            };
            let mut raw = [0u8; 8192];
            loop {
                match s.read(&mut raw) {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = t.dec.lock().unwrap().feed(&raw[..n]);
                        t.append(&text);
                        *t.last_active.lock().unwrap() = Instant::now();
                        t.trim();
                    }
                    Err(_) => break,
                }
            }
        });
    }

    let t = term.clone();
    std::thread::spawn(move || {
        let mut code = 0;
        for _ in 0..600 {
            match child.try_wait() {
                Ok(Some(st)) => {
                    code = st.code().unwrap_or(0);
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                Err(_) => break,
            }
        }
        let _ = code;
        let tail = t.dec.lock().unwrap().flush();
        t.append(&(tail + "\r\n[进程已退出]\r\n"));
        t.exited.store(true, Ordering::Relaxed);
        t.stdin.lock().unwrap().take();
    });

    app.log(
        "term-start",
        &format!(
            "{} 会话 {} @ {}（GBK/UTF-8 智能解码）",
            if is_ps { "powershell" } else { "cmd" },
            term.sid,
            cwd.display()
        ),
    );
    Ok(term)
}

enum StreamKind {
    Out(std::process::ChildStdout),
    Err(std::process::ChildStderr),
}

pub fn kill(app: &App, term: &Arc<Term>) {
    util::kill_tree(term.pid);
    if let Some(mut s) = term.stdin.lock().unwrap().take() {
        let _ = s.flush();
    }
    term.exited.store(true, Ordering::Relaxed);
    app.terms.lock().unwrap().remove(&term.sid);
    app.log("term-kill", &format!("会话 {}", term.sid));
}

/// 写入一条用户命令（GBK）并注入标记行。
pub fn input(term: &Arc<Term>, user_cmd: &str) -> Result<(), String> {
    let (bytes, bad) = util::encode_gbk(user_cmd);
    if !bad.is_empty() {
        term.append(&format!(
            "\r\n（命令包含 GBK 无法表示的字符，已阻止执行：{}）\r\n",
            bad
        ));
        return Ok(());
    }
    term.append(&format!("{}\r\n", user_cmd));
    let mark = format!(
        "__WSMARK{}__",
        term.mark_seq.fetch_add(1, Ordering::Relaxed) + 1
    );
    let mut guard = term.stdin.lock().unwrap();
    let Some(stdin) = guard.as_mut() else {
        return Err("进程已退出，请新建会话".into());
    };
    let mut payload = bytes;
    payload.extend_from_slice(b"\r\n");
    let mark_cmd = if term.shell == "powershell" {
        format!(
            "Write-Output \"{}$(Get-Location)~RC=$(if ($?) {{ 0 }} else {{ 1 }})\"\r\n",
            mark
        )
    } else {
        format!("echo {}%CD%~RC=%ERRORLEVEL%\r\n", mark)
    };
    payload.extend_from_slice(mark_cmd.as_bytes());
    stdin
        .write_all(&payload)
        .and_then(|_| stdin.flush())
        .map_err(|e| e.to_string())?;
    *term.last_active.lock().unwrap() = Instant::now();
    Ok(())
}

/// 从缓冲区剥掉所有标记行，取编号最大者更新 cwd / rc。
fn sweep_marks(term: &Term) {
    let allow_gt = term.shell != "powershell";
    let mut buf = term.buf.lock().unwrap();
    let text = buf.clone();
    let bytes = text.as_bytes();
    let mut hits: Vec<(usize, usize, i64, String)> = Vec::new();
    let mut search = 0usize;
    while let Some(pos) = text[search..].find("__WSMARK") {
        let idx = search + pos;
        let anchored = if idx == 0 {
            true
        } else {
            let prev = &text[..idx];
            prev.ends_with('\n') || (allow_gt && prev.ends_with('>'))
        };
        if !anchored {
            search = idx + 8;
            continue;
        }
        let rest = &text[idx + 8..];
        let dlen = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
        if dlen == 0 || !rest[dlen..].starts_with("__") {
            search = idx + 8;
            continue;
        }
        let seq: i64 = text[idx + 8..idx + 8 + dlen].parse().unwrap_or(0);
        let info_start = idx + 8 + dlen + 2;
        let line_end = match text[info_start..].find('\n') {
            Some(p) => info_start + p,
            None => text.len(),
        };
        let mut info_end = line_end;
        if info_end > info_start && bytes[info_end - 1] == b'\r' {
            info_end -= 1;
        }
        let info = text[info_start..info_end].to_string();
        let end = if line_end < text.len() { line_end + 1 } else { line_end };
        hits.push((idx, end - idx, seq, info));
        search = end;
    }
    if hits.is_empty() {
        return;
    }
    for (start, len, _, _) in hits.iter().rev() {
        buf.replace_range(*start..start + len, "");
    }
    let mut latest: Option<&(usize, usize, i64, String)> = None;
    for h in &hits {
        if latest.map(|l| h.2 >= l.2).unwrap_or(true) {
            latest = Some(h);
        }
    }
    if let Some((_, _, _, info)) = latest {
        let (cwd, rc) = match info.rfind("~RC=") {
            Some(p) => {
                let tail = &info[p + 4..];
                let rc = tail.parse::<i64>().ok();
                (info[..p].trim().to_string(), rc)
            }
            None => (info.trim().to_string(), None),
        };
        if !cwd.is_empty() {
            *term.cwd.lock().unwrap() = cwd;
        }
        if let Some(rc) = rc {
            *term.rc.lock().unwrap() = rc as i32;
        }
    }
}

/// powershell 无 TTY 会回显注入的标记命令，过滤掉这类回显行。
fn filter_ps_echo(shell: &str, data: &str) -> String {
    if shell != "powershell" {
        return data.to_string();
    }
    let mut out = String::new();
    for line in data.split_inclusive('\n') {
        let body = line.trim_end_matches(['\r', '\n']);
        if body.starts_with("PS ") && body.contains("Write-Output \"__WSMARK") {
            continue;
        }
        out.push_str(line);
    }
    out
}

pub fn output(term: &Arc<Term>, offset: usize) -> serde_json::Value {
    sweep_marks(term);
    let buf = term.buf.lock().unwrap();
    if offset > buf.len() {
        return serde_json::json!({
            "ok": true, "sid": term.sid, "data": "",
            "next": buf.len(), "cwd": term.cwd.lock().unwrap().clone(),
            "rc": *term.rc.lock().unwrap(), "exited": term.exited.load(Ordering::Relaxed),
        });
    }
    let mut start = offset;
    while start < buf.len() && !buf.is_char_boundary(start) {
        start += 1;
    }
    let data = buf[start..].to_string();
    drop(buf);
    term.trim();
    let next = term.buf.lock().unwrap().len();
    let display = filter_ps_echo(&term.shell, &data);
    serde_json::json!({
        "ok": true, "sid": term.sid, "data": display,
        "next": next, "cwd": term.cwd.lock().unwrap().clone(),
        "rc": *term.rc.lock().unwrap(), "exited": term.exited.load(Ordering::Relaxed),
    })
}

/// 回收已退出 / 闲置超时的会话（每分钟一次）。
pub fn reap(app: &App) {
    let now = Instant::now();
    let list: Vec<Arc<Term>> = app.terms.lock().unwrap().values().cloned().collect();
    for t in list {
        let idle = now.duration_since(*t.last_active.lock().unwrap()).as_millis() as u64;
        if t.exited.load(Ordering::Relaxed) || idle > TERM_IDLE_MS {
            kill(app, &t);
        }
    }
}
