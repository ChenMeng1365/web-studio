//! 运行环境扫描与「运行当前文件」。
//!
//! 扫描口径与 server.mjs 的 RUNTIME_CANDIDATES 完全一致（PATH 上按顺序探测、版本取首行）；
//! 编译类环境（rustc / gcc / javac）先编译到 `.temp/run/<ts>/` 再运行，结束即清理。

use std::path::{Path, PathBuf};

use crate::app::{App, Runtime};
use crate::util;

struct Cand {
    name: &'static str,
    label: &'static str,
    kind: &'static str,
    ver_arg: &'static str,
    find: &'static [&'static str],
    ver_exe: &'static [&'static str],
    run_args: &'static [&'static str],
    exts: &'static [&'static str],
}

const RUNTIME_CANDIDATES: &[Cand] = &[
    Cand { name: "node", label: "Node.js", kind: "interp", ver_arg: "--version", find: &["node"], ver_exe: &[], run_args: &[], exts: &[".js", ".mjs", ".cjs"] },
    Cand { name: "python", label: "Python", kind: "interp", ver_arg: "--version", find: &["python"], ver_exe: &[], run_args: &[], exts: &[".py"] },
    Cand { name: "ruby", label: "Ruby", kind: "interp", ver_arg: "--version", find: &["ruby"], ver_exe: &[], run_args: &[], exts: &[".rb"] },
    Cand { name: "go", label: "Go", kind: "interp", ver_arg: "version", find: &["go"], ver_exe: &[], run_args: &["run"], exts: &[".go"] },
    Cand { name: "rustc", label: "Rust（rustc 编译后运行）", kind: "rustc", ver_arg: "--version", find: &["rustc"], ver_exe: &[], run_args: &[], exts: &[".rs"] },
    Cand { name: "escript", label: "Erlang（escript 运行）", kind: "interp", ver_arg: "-version", find: &["escript", "erl"], ver_exe: &["erl", "escript"], run_args: &[], exts: &[".erl"] },
    Cand { name: "lua", label: "Lua", kind: "interp", ver_arg: "-v", find: &["lua", "lua54", "lua53", "luajit"], ver_exe: &[], run_args: &[], exts: &[".lua"] },
    Cand { name: "perl", label: "Perl", kind: "interp", ver_arg: "--version", find: &["perl"], ver_exe: &[], run_args: &[], exts: &[".pl"] },
    Cand { name: "php", label: "PHP", kind: "interp", ver_arg: "--version", find: &["php"], ver_exe: &[], run_args: &[], exts: &[".php"] },
    Cand { name: "gcc", label: "C（gcc 编译 exe 后运行）", kind: "cc", ver_arg: "--version", find: &["gcc"], ver_exe: &[], run_args: &[], exts: &[".c"] },
    Cand { name: "g++", label: "C++（g++ 编译 exe 后运行）", kind: "cc", ver_arg: "--version", find: &["g++"], ver_exe: &[], run_args: &[], exts: &[".cpp", ".cc", ".cxx"] },
    Cand { name: "java", label: "Java（javac 编译后运行）", kind: "java", ver_arg: "-version", find: &["java"], ver_exe: &["javac"], run_args: &[], exts: &[".java"] },
    Cand { name: "zig-linux-x64", label: "Zig 交叉编译 C/C++（产出 Linux x86_64 ELF，不运行）", kind: "zigcc", ver_arg: "version", find: &["zig"], ver_exe: &[], run_args: &[], exts: &[".c", ".cpp", ".cc", ".cxx"] },
];

fn yaml_str(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn emit_runtime_yml(scanned_at: &str, list: &[Runtime]) -> String {
    let mut lines = vec![
        "# web-studio · 本机运行环境扫描结果".to_string(),
        "# 服务启动时按 PATH 自动扫描生成；也可在「运行和调试」页点「重新扫描」更新。".to_string(),
        format!("scanned_at: {}", yaml_str(scanned_at)),
        "runtimes:".to_string(),
    ];
    if list.is_empty() {
        lines.push("  []".to_string());
    }
    for r in list {
        lines.push(format!("  - name: {}", r.name));
        lines.push(format!("    label: {}", yaml_str(&r.label)));
        lines.push(format!("    kind: {}", r.kind));
        lines.push(format!("    version: {}", yaml_str(&r.version)));
        lines.push(format!("    path: {}", yaml_str(&r.path)));
        if !r.run_args.is_empty() {
            let arr: Vec<String> = r.run_args.iter().map(|a| yaml_str(a)).collect();
            lines.push(format!("    run_args: [{}]", arr.join(", ")));
        }
        let exts: Vec<String> = r.exts.iter().map(|a| yaml_str(a)).collect();
        lines.push(format!("    exts: [{}]", exts.join(", ")));
    }
    lines.join("\r\n") + "\r\n"
}

fn parse_array(v: &str) -> Vec<String> {
    let inner = v.trim().trim_start_matches('[').trim_end_matches(']');
    inner
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_matches('"').replace("\\\"", "\"").replace("\\\\", "\\"))
        .collect()
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        v[1..v.len() - 1]
            .replace("\\\"", "\"")
            .replace("\\\\", "\\")
    } else {
        v.to_string()
    }
}

fn parse_runtime_yml(text: &str) -> (String, Vec<Runtime>) {
    let mut scanned_at = String::new();
    let mut list: Vec<Runtime> = Vec::new();
    let mut cur: Option<Runtime> = None;
    for raw in text.lines() {
        let t = raw.trim();
        if t.is_empty() || t.starts_with('#') || t == "[]" {
            continue;
        }
        if let Some(rest) = t.strip_prefix("- name:") {
            if let Some(done) = cur.take() {
                list.push(done);
            }
            cur = Some(Runtime {
                name: rest.trim().to_string(),
                label: String::new(),
                kind: "interp".into(),
                version: String::new(),
                path: String::new(),
                run_args: Vec::new(),
                exts: Vec::new(),
            });
            continue;
        }
        let Some((k, v)) = t.split_once(':') else { continue };
        let key = k.trim();
        let val = v.trim();
        if key == "scanned_at" {
            scanned_at = unquote(val);
            continue;
        }
        let Some(rt) = cur.as_mut() else { continue };
        match key {
            "label" => rt.label = unquote(val),
            "kind" => rt.kind = unquote(val),
            "version" => rt.version = unquote(val),
            "path" => rt.path = unquote(val),
            "run_args" => rt.run_args = parse_array(val),
            "exts" => rt.exts = parse_array(val),
            _ => {}
        }
    }
    if let Some(done) = cur.take() {
        list.push(done);
    }
    (scanned_at, list)
}

/// 扫描 PATH 上全部候选环境并写入 config/runtime.yml。
pub fn scan(app: &App) -> Vec<Runtime> {
    let mut found = Vec::new();
    for c in RUNTIME_CANDIDATES {
        let mut exe: Option<String> = None;
        for n in c.find {
            if let Some(p) = util::where_is(n) {
                exe = Some(p);
                break;
            }
        }
        let Some(exe) = exe else { continue };
        let version = if !c.ver_exe.is_empty() {
            let mut ver_exe_path: Option<String> = None;
            for n in c.ver_exe {
                if ver_exe_path.is_none() {
                    ver_exe_path = util::where_is(n);
                }
            }
            match ver_exe_path {
                Some(p) => util::probe_version(&p, c.ver_arg),
                None => String::new(),
            }
        } else {
            util::probe_version(&exe, c.ver_arg)
        };
        found.push(Runtime {
            name: c.name.to_string(),
            label: c.label.to_string(),
            kind: c.kind.to_string(),
            version,
            path: exe,
            run_args: c.run_args.iter().map(|s| s.to_string()).collect(),
            exts: c.exts.iter().map(|s| s.to_string()).collect(),
        });
    }

    let scanned_at = util::local_now();
    *app.scanned_at.lock().unwrap() = scanned_at.clone();
    *app.runtimes.lock().unwrap() = Some(found.clone());
    let _ = std::fs::create_dir_all(app.cfg_dir());
    if let Err(e) = util::write_text(&app.runtime_yml(), &emit_runtime_yml(&scanned_at, &found)) {
        app.log("runtime-yml-err", &e.to_string());
    }
    let names: Vec<String> = found.iter().map(|r| r.name.clone()).collect();
    app.log(
        "runtime-scan",
        &format!(
            "{} 个运行环境 → config/runtime.yml（{}）",
            found.len(),
            names.join(", ")
        ),
    );
    found
}

/// 优先内存缓存；再读 runtime.yml；都没有则现场扫描。
pub fn get(app: &App) -> Vec<Runtime> {
    if let Some(list) = app.runtimes.lock().unwrap().clone() {
        return list;
    }
    if let Ok(text) = util::read_text(&app.runtime_yml()) {
        let (scanned_at, list) = parse_runtime_yml(&text);
        if !list.is_empty() {
            *app.scanned_at.lock().unwrap() = scanned_at;
            *app.runtimes.lock().unwrap() = Some(list.clone());
            return list;
        }
    }
    scan(app)
}

/* ---------------- 运行当前文件 ---------------- */

struct RunOut {
    ran: bool,
    command: String,
    compile: Option<util::ExecResult>,
    exit: i32,
    stdout: String,
    stderr: String,
    ms: u64,
    timed_out: bool,
    truncated: bool,
}

fn temp_run_dir(app: &App) -> PathBuf {
    let dir = app.temp_dir().join(format!(
        "{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    ));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn s(v: &str) -> String {
    v.to_string()
}

pub fn run_file(app: &App, rel: &str, rt_name: &str, allow_abs: bool) -> Result<serde_json::Value, (u16, String, String)> {
    let ws = app.ws();
    let Some(abs) = util::resolve_any(&ws, rel, allow_abs) else {
        return Err((400, "BAD_PATH".into(), "路径不在 workspace 内".into()));
    };
    if !util::is_text_ext(&abs) {
        return Err((400, "BAD_EXT".into(), "仅支持运行文本类代码文件".into()));
    }
    match std::fs::metadata(&abs) {
        Ok(m) if m.is_dir() => return Err((400, "IS_DIR".into(), "目标是目录".into())),
        Ok(_) => {}
        Err(_) => return Err((404, "NOT_FOUND".into(), "文件不存在，请先保存".into())),
    }
    let list = get(app);
    let Some(rt) = list.iter().find(|r| r.name == rt_name && !r.path.is_empty()).cloned() else {
        return Err((
            400,
            "NO_RUNTIME".into(),
            format!("未找到运行环境「{}」，请重新扫描", rt_name),
        ));
    };
    let cwd = abs.parent().unwrap_or(Path::new(".")).to_path_buf();

    let _guard = app.run_lock.lock().unwrap();
    let out = match rt.kind.as_str() {
        "rustc" => {
            let out_dir = temp_run_dir(app);
            let stem = util::file_name_of(&abs)
                .to_lowercase()
                .trim_end_matches(".rs")
                .to_string();
            let exe = out_dir.join(format!("{}.exe", stem));
            let comp = util::exec_once(
                &rt.path,
                &[s(&abs.to_string_lossy()), "-o".into(), s(&exe.to_string_lossy())],
                &out_dir,
                120_000,
            );
            if comp.exit != 0 {
                let _ = std::fs::remove_dir_all(&out_dir);
                RunOut {
                    ran: false,
                    command: format!("rustc {}（编译失败）", rel),
                    exit: comp.exit,
                    stdout: comp.stdout.clone(),
                    stderr: comp.stderr.clone(),
                    ms: comp.ms,
                    timed_out: comp.timed_out,
                    truncated: comp.truncated,
                    compile: Some(comp),
                }
            } else {
                let run = util::exec_once(&exe.to_string_lossy(), &[], &cwd, 60_000);
                let _ = std::fs::remove_dir_all(&out_dir);
                RunOut {
                    ran: true,
                    command: format!("rustc {} && {}.exe", rel, stem),
                    exit: run.exit,
                    stdout: run.stdout,
                    stderr: run.stderr,
                    ms: comp.ms + run.ms,
                    timed_out: run.timed_out,
                    truncated: comp.truncated || run.truncated,
                    compile: Some(comp),
                }
            }
        }
        "cc" => {
            let out_dir = temp_run_dir(app);
            let stem = util::file_name_of(&abs)
                .rsplit_once('.')
                .map(|(a, _)| a.to_string())
                .unwrap_or_else(|| util::file_name_of(&abs));
            let exe = out_dir.join(format!("{}.exe", stem));
            let comp = util::exec_once(
                &rt.path,
                &[
                    "-finput-charset=UTF-8".into(),
                    "-fexec-charset=UTF-8".into(),
                    s(&abs.to_string_lossy()),
                    "-o".into(),
                    s(&exe.to_string_lossy()),
                ],
                &out_dir,
                120_000,
            );
            if comp.exit != 0 {
                let _ = std::fs::remove_dir_all(&out_dir);
                RunOut {
                    ran: false,
                    command: format!("{} {}（编译失败）", rt.name, rel),
                    exit: comp.exit,
                    stdout: comp.stdout.clone(),
                    stderr: comp.stderr.clone(),
                    ms: comp.ms,
                    timed_out: comp.timed_out,
                    truncated: comp.truncated,
                    compile: Some(comp),
                }
            } else {
                let run = util::exec_once(&exe.to_string_lossy(), &[], &cwd, 60_000);
                let _ = std::fs::remove_dir_all(&out_dir);
                RunOut {
                    ran: true,
                    command: format!("{} {} && {}.exe", rt.name, rel, stem),
                    exit: run.exit,
                    stdout: run.stdout,
                    stderr: run.stderr,
                    ms: comp.ms + run.ms,
                    timed_out: run.timed_out,
                    truncated: comp.truncated || run.truncated,
                    compile: Some(comp),
                }
            }
        }
        "java" => {
            let out_dir = temp_run_dir(app);
            let cls = util::file_name_of(&abs)
                .to_lowercase()
                .trim_end_matches(".java")
                .to_string();
            let javac = Path::new(&rt.path)
                .parent()
                .map(|p| p.join("javac.exe"))
                .unwrap_or_else(|| PathBuf::from("javac.exe"));
            let comp = util::exec_once(
                &javac.to_string_lossy(),
                &[
                    "-encoding".into(),
                    "UTF-8".into(),
                    "-J-Duser.language=en".into(),
                    "-J-Duser.country=US".into(),
                    "-d".into(),
                    s(&out_dir.to_string_lossy()),
                    s(&abs.to_string_lossy()),
                ],
                &cwd,
                120_000,
            );
            if comp.exit != 0 {
                let _ = std::fs::remove_dir_all(&out_dir);
                RunOut {
                    ran: false,
                    command: format!("javac {}（编译失败）", rel),
                    exit: comp.exit,
                    stdout: comp.stdout.clone(),
                    stderr: comp.stderr.clone(),
                    ms: comp.ms,
                    timed_out: comp.timed_out,
                    truncated: comp.truncated,
                    compile: Some(comp),
                }
            } else {
                let run = util::exec_once(
                    &rt.path,
                    &[
                        "-Dfile.encoding=UTF-8".into(),
                        "-cp".into(),
                        s(&out_dir.to_string_lossy()),
                        cls.clone(),
                    ],
                    &cwd,
                    60_000,
                );
                let _ = std::fs::remove_dir_all(&out_dir);
                RunOut {
                    ran: true,
                    command: format!("javac {} && java {}", rel, cls),
                    exit: run.exit,
                    stdout: run.stdout,
                    stderr: run.stderr,
                    ms: comp.ms + run.ms,
                    timed_out: run.timed_out,
                    truncated: comp.truncated || run.truncated,
                    compile: Some(comp),
                }
            }
        }
        "zigcc" => {
            let is_cpp = matches!(
                abs.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase().as_str(),
                "cpp" | "cc" | "cxx"
            );
            let stem = util::file_name_of(&abs)
                .rsplit_once('.')
                .map(|(a, _)| a.to_string())
                .unwrap_or_else(|| util::file_name_of(&abs));
            let out_path = abs.parent().unwrap_or(Path::new(".")).join(format!("{}-linux-x64.out", stem));
            let rel_out = util::rel_to(&ws, &out_path);
            let comp = util::exec_once(
                &rt.path,
                &[
                    if is_cpp { "c++".into() } else { "cc".into() },
                    "-target".into(),
                    "x86_64-linux-musl".into(),
                    s(&abs.to_string_lossy()),
                    "-o".into(),
                    s(&out_path.to_string_lossy()),
                ],
                &cwd,
                120_000,
            );
            if comp.exit != 0 {
                RunOut {
                    ran: false,
                    command: format!(
                        "zig {} -target x86_64-linux-musl {}（交叉编译失败）",
                        if is_cpp { "c++" } else { "cc" },
                        rel
                    ),
                    exit: comp.exit,
                    stdout: comp.stdout.clone(),
                    stderr: comp.stderr.clone(),
                    ms: comp.ms,
                    timed_out: comp.timed_out,
                    truncated: comp.truncated,
                    compile: Some(comp),
                }
            } else {
                let note = format!(
                    "Linux x86_64 静态 ELF 编译成功，产物：{}（可直接拷贝到任意 Linux x86_64 运行）",
                    rel_out
                );
                let stdout = if comp.stdout.is_empty() {
                    note.clone()
                } else {
                    format!("{}\n{}", comp.stdout, note)
                };
                RunOut {
                    ran: true,
                    command: format!(
                        "zig {} -target x86_64-linux-musl {} -o {}",
                        if is_cpp { "c++" } else { "cc" },
                        rel,
                        rel_out
                    ),
                    exit: 0,
                    stdout,
                    stderr: comp.stderr.clone(),
                    ms: comp.ms,
                    timed_out: comp.timed_out,
                    truncated: comp.truncated,
                    compile: Some(comp),
                }
            }
        }
        _ => {
            let mut args: Vec<String> = rt.run_args.clone();
            args.push(s(&abs.to_string_lossy()));
            let mut command_parts = vec![rt.name.clone()];
            command_parts.extend(rt.run_args.clone());
            command_parts.push(rel.to_string());
            let run = util::exec_once(&rt.path, &args, &cwd, 60_000);
            RunOut {
                ran: true,
                command: command_parts.join(" "),
                exit: run.exit,
                stdout: run.stdout,
                stderr: run.stderr,
                ms: run.ms,
                timed_out: run.timed_out,
                truncated: run.truncated,
                compile: None,
            }
        }
    };

    app.log(
        "run",
        &format!("{} @ {} → exit={} {}ms", rel, rt_name, out.exit, out.ms),
    );

    let compile = out.compile.map(|c| {
        serde_json::json!({
            "exitCode": c.exit, "stdout": c.stdout, "stderr": c.stderr,
            "ms": c.ms, "timedOut": c.timed_out, "truncated": c.truncated,
        })
    });
    let mut v = serde_json::json!({
        "ok": true,
        "path": rel,
        "runtime": rt.name,
        "ran": out.ran,
        "command": out.command,
        "exitCode": out.exit,
        "stdout": out.stdout,
        "stderr": out.stderr,
        "ms": out.ms,
        "timedOut": out.timed_out,
        "truncated": out.truncated,
    });
    if let Some(c) = compile {
        v["compile"] = c;
    }
    Ok(v)
}
