//! 运行期状态：数据目录、工作区配置、LLM 配置、终端注册表、日志句柄。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::term::Term;

pub const VERSION: &str = "0.2.0-rs";

pub struct App {
    /// 数据根目录（exe 所在目录，可用 STUDIO_HOME 覆盖）
    pub root: PathBuf,
    /// 当前工作区（可在 config/workspace.yml 切换）
    pub workspace: Mutex<PathBuf>,
    /// 运行环境清单（None = 尚未扫描/加载）
    pub runtimes: Mutex<Option<Vec<Runtime>>>,
    pub scanned_at: Mutex<String>,
    /// LLM 配置（None = 未加载）
    pub llm: Mutex<Option<LlmCfg>>,
    /// 终端会话表
    pub terms: Mutex<HashMap<String, Arc<Term>>>,
    /// 运行队列：同一时刻只允许一个 run（与 node 版 serialRun 一致）
    pub run_lock: Mutex<()>,
    /// 待打开文件队列：命令行 / 双击文件传入，前端轮询 GET /api/open-queue 取走
    pub pending_opens: Mutex<Vec<String>>,
    /// 界面心跳：任一窗口 GET /api/ping 时更新，studio.exe 据此判断是否已有活跃窗口
    pub ui_last_seen: Mutex<Option<std::time::Instant>>,
    /// 开窗认领时刻：冷启动多实例竞态时，同一时段只允许一个实例开窗（30s 内有效）
    pub ui_claimed_at: Mutex<Option<std::time::Instant>>,
    pub log_path: PathBuf,
}

impl App {
    pub fn new(root: PathBuf) -> App {
        let log_path = root.join("config").join("studio.log");
        App {
            workspace: Mutex::new(root.join("workspace")),
            runtimes: Mutex::new(None),
            scanned_at: Mutex::new(String::new()),
            llm: Mutex::new(None),
            terms: Mutex::new(HashMap::new()),
            run_lock: Mutex::new(()),
            pending_opens: Mutex::new(Vec::new()),
            ui_last_seen: Mutex::new(None),
            ui_claimed_at: Mutex::new(None),
            root,
            log_path,
        }
    }

    pub fn log(&self, kind: &str, detail: &str) {
        crate::util::log_at(&self.log_path, kind, detail);
    }

    pub fn cfg_dir(&self) -> PathBuf {
        self.root.join("config")
    }
    pub fn sessions_dir(&self) -> PathBuf {
        self.cfg_dir().join("sessions")
    }
    pub fn workspace_yml(&self) -> PathBuf {
        self.cfg_dir().join("workspace.yml")
    }
    pub fn runtime_yml(&self) -> PathBuf {
        self.cfg_dir().join("runtime.yml")
    }
    pub fn llm_yml(&self) -> PathBuf {
        self.cfg_dir().join("llm.yml")
    }
    pub fn shortcuts_yml(&self) -> PathBuf {
        self.cfg_dir().join("keyshortcut.yml")
    }
    pub fn screencut_yml(&self) -> PathBuf {
        self.cfg_dir().join("screencut.yml")
    }
    pub fn temp_dir(&self) -> PathBuf {
        self.root.join(".temp").join("run")
    }

    pub fn ws(&self) -> PathBuf {
        self.workspace.lock().unwrap().clone()
    }
}

/* ---------------- 运行环境清单 ---------------- */

#[derive(Clone)]
pub struct Runtime {
    pub name: String,
    pub label: String,
    pub kind: String,
    pub version: String,
    pub path: String,
    pub run_args: Vec<String>,
    pub exts: Vec<String>,
}

impl Runtime {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "name": self.name,
            "label": self.label,
            "kind": self.kind,
            "version": self.version,
            "path": self.path,
            "run_args": self.run_args,
            "exts": self.exts,
        })
    }
}

/* ---------------- LLM 配置 ---------------- */

#[derive(Clone)]
pub struct LlmCfg {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub temperature: f64,
    pub max_tokens: u32,
}

impl Default for LlmCfg {
    fn default() -> Self {
        LlmCfg {
            base_url: "http://127.0.0.1:11434/v1".into(),
            api_key: String::new(),
            model: "llama3".into(),
            temperature: 0.7,
            max_tokens: 2048,
        }
    }
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
        v[1..v.len() - 1]
            .replace("\\\\", "\\")
            .replace("\\\"", "\"")
    } else {
        v.to_string()
    }
}

impl App {
    pub fn load_llm(&self) -> LlmCfg {
        if let Some(c) = self.llm.lock().unwrap().as_ref() {
            return c.clone();
        }
        let mut cfg = LlmCfg::default();
        if let Ok(text) = crate::util::read_text(&self.llm_yml()) {
            for raw in text.lines() {
                let t = raw.trim();
                if t.is_empty() || t.starts_with('#') {
                    continue;
                }
                let Some((k, v)) = t.split_once(':') else { continue };
                let v = unquote(v);
                match k.trim() {
                    "baseUrl" => {
                        if !v.is_empty() {
                            cfg.base_url = v
                        }
                    }
                    "apiKey" => cfg.api_key = v,
                    "model" => {
                        if !v.is_empty() {
                            cfg.model = v
                        }
                    }
                    "temperature" => {
                        if let Ok(n) = v.parse::<f64>() {
                            cfg.temperature = n;
                        }
                    }
                    "maxTokens" => {
                        if let Ok(n) = v.parse::<u32>() {
                            if n > 0 {
                                cfg.max_tokens = n.min(8192);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        *self.llm.lock().unwrap() = Some(cfg.clone());
        cfg
    }

    pub fn save_llm(&self, cfg: &LlmCfg) -> std::io::Result<()> {
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let lines = vec![
            "# web-studio · LLM 对话配置（OpenAI 兼容协议）".to_string(),
            "# baseUrl 填到 /v1 为止；本机 Ollama 默认即可用。改完在前端「会话视图 → ⚙」里点测试。"
                .to_string(),
            format!("baseUrl: \"{}\"", esc(&cfg.base_url)),
            format!("apiKey: \"{}\"", esc(&cfg.api_key)),
            format!("model: \"{}\"", esc(&cfg.model)),
            format!("temperature: {}", cfg.temperature),
            format!("maxTokens: {}", cfg.max_tokens),
        ];
        crate::util::write_text(&self.llm_yml(), &(lines.join("\r\n") + "\r\n"))?;
        *self.llm.lock().unwrap() = Some(cfg.clone());
        let _ = std::fs::create_dir_all(self.sessions_dir());
        Ok(())
    }

    /// 首次启动生成 llm.yml（默认指向本机 Ollama）。
    pub fn ensure_llm_file(&self) {
        if !self.llm_yml().exists() {
            let cfg = self.load_llm();
            if self.save_llm(&cfg).is_ok() {
                self.log("llm-yml", "已生成 config/llm.yml（默认指向本机 Ollama）");
            }
        }
        let _ = std::fs::create_dir_all(self.sessions_dir());
    }
}

/* ---------------- 工作区配置（config/workspace.yml） ---------------- */

pub struct WorkspaceCfg {
    pub current: PathBuf,
    pub workspaces: Vec<(String, PathBuf)>,
}

fn yml_str(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

impl App {
    pub fn default_workspace(&self) -> PathBuf {
        self.root.join("workspace")
    }

    pub fn load_workspace_cfg(&self) -> WorkspaceCfg {
        let default = self.default_workspace();
        let mut cfg = WorkspaceCfg {
            current: default.clone(),
            workspaces: vec![(crate::util::file_name_of(&default), default.clone())],
        };
        if let Ok(text) = crate::util::read_text(&self.workspace_yml()) {
            let mut cur: Option<String> = None;
            let mut items: Vec<(String, PathBuf)> = Vec::new();
            let mut item: Option<(String, String)> = None;
            for raw in text.lines() {
                let t = raw.trim();
                if t.is_empty() || t.starts_with('#') {
                    continue;
                }
                let is_list = t.starts_with('-');
                let body = t.trim_start_matches('-').trim();
                let Some((k, v)) = body.split_once(':') else { continue };
                let val = unquote(v).replace("\\\\", "\\");
                let key = k.trim();
                if is_list {
                    if let Some((n, p)) = item.take() {
                        if !n.is_empty() && !p.is_empty() {
                            items.push((n, crate::util::normalize_abs(Path::new(&p))));
                        }
                    }
                    item = Some((String::new(), String::new()));
                    if let Some(slot) = item.as_mut() {
                        if key == "name" {
                            slot.0 = val;
                        } else if key == "path" {
                            slot.1 = val;
                        }
                    }
                    continue;
                }
                match item.as_mut() {
                    None => {
                        if key == "current" {
                            cur = Some(val);
                        }
                    }
                    Some(slot) => {
                        if key == "name" {
                            slot.0 = val;
                        } else if key == "path" {
                            slot.1 = val;
                        }
                    }
                }
            }
            if let Some((n, p)) = item.take() {
                if !n.is_empty() && !p.is_empty() {
                    items.push((n, crate::util::normalize_abs(Path::new(&p))));
                }
            }
            if !items.is_empty() {
                cfg.workspaces = items;
            }
            let picked = cur
                .and_then(|c| {
                    let c = crate::util::normalize_abs(Path::new(&c));
                    cfg.workspaces
                        .iter()
                        .find(|(_, p)| crate::util::normalize_abs(p) == c)
                        .cloned()
                })
                .or_else(|| cfg.workspaces.first().cloned());
            if let Some((_, p)) = picked {
                cfg.current = crate::util::normalize_abs(&p);
            }
        }
        if !cfg.current.is_dir() {
            cfg.current = default.clone();
            if !cfg.workspaces.iter().any(|(_, p)| *p == default) {
                cfg.workspaces
                    .insert(0, (crate::util::file_name_of(&default), default));
            }
        }
        cfg
    }

    pub fn save_workspace_cfg(&self, cfg: &WorkspaceCfg) -> std::io::Result<()> {
        let mut lines = vec![
            "# web-studio · 工作区列表（左侧「工作区」栏可切换；current 为当前生效工作区）".to_string(),
            "# path 为绝对路径；切换/新增工作区由前端工作区栏或「文件 → 打开文件夹为工作区…」完成"
                .to_string(),
            format!(
                "current: {}",
                yml_str(&cfg.current.to_string_lossy().replace('\\', "/"))
            ),
            "workspaces:".to_string(),
        ];
        for (name, path) in &cfg.workspaces {
            lines.push(format!("  - name: {}", yml_str(name)));
            lines.push(format!(
                "    path: {}",
                yml_str(&path.to_string_lossy().replace('\\', "/"))
            ));
        }
        crate::util::write_text(&self.workspace_yml(), &(lines.join("\r\n") + "\r\n"))
    }

    /// 启动时应用 workspace.yml 并（必要时）生成文件。
    pub fn apply_workspace_at_boot(&self) {
        let cfg = self.load_workspace_cfg();
        *self.workspace.lock().unwrap() = cfg.current.clone();
        if !self.workspace_yml().exists() {
            if self.save_workspace_cfg(&cfg).is_ok() {
                self.log("workspace-yml", "已生成 config/workspace.yml");
            }
        }
        self.log(
            "workspace",
            &format!(
                "当前工作区：{}（共 {} 个）",
                cfg.current.display(),
                cfg.workspaces.len()
            ),
        );
    }
}
