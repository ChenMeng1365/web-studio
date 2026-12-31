//! 快捷键列表：首次启动写入 config/keyshortcut.yml（兼作速查文档）。

use serde_json::{json, Value};

use crate::app::App;
use crate::util;

const DEFAULT_SHORTCUTS: &[(&str, &str, &str, &str)] = &[
    ("左栏·工作区栏 / 文件菜单", "workspace_switch", "工作区", "＋/「打开文件夹为工作区…」弹出系统文件夹选择框选定目录；文件夹右键「设为工作区」"),
    ("Ctrl+O", "open_file", "文件与编辑", "打开单个文件（系统文件选择框）：工作区内文件与树联动；工作区外文件以独立标签打开，Ctrl+S 直接写回原文件"),
    ("Ctrl+Alt+Up", "page_up", "页面移动", "底部面板当前页面 → 主页面"),
    ("Ctrl+Alt+Down", "page_down", "页面移动", "当前页面 → 底部面板"),
    ("Ctrl+Alt+Left", "page_left", "页面移动", "当前页面向左挪：右侧栏 → 主页面，主页面 → 左侧栏"),
    ("Ctrl+Alt+Right", "page_right", "页面移动", "当前页面向右挪：左侧栏 → 主页面，主页面 → 右侧栏"),
    ("Ctrl+`", "toggle_bottom", "面板切换", "呼出 / 收起底部面板"),
    ("Alt+`", "toggle_right", "面板切换", "呼出 / 收起右侧栏"),
    ("Ctrl+B", "toggle_left", "面板切换", "呼出 / 收起左侧栏"),
    ("Ctrl+Alt+B", "toggle_right", "面板切换", "呼出 / 收起右侧栏（与 Alt+` 同效）"),
    ("Ctrl+Alt+A", "show_session", "面板切换", "唤起会话面板（所在区域立即显示并激活）并聚焦会话输入框"),
    ("Ctrl+Alt+O", "show_chat", "面板切换", "右侧栏切换到对话视图（当前分支的对话渲染）"),
    ("Ctrl+Alt+P", "focus_editor", "面板切换", "聚焦切换到主页面编辑区"),
    ("Ctrl+Alt+C", "focus_bottom", "面板切换", "切换到底部面板当前开启的标签页；若为终端则聚焦命令输入行"),
    ("Ctrl+J", "toggle_bottom", "面板切换", "呼出 / 收起底部面板（与 Ctrl+` 同效）"),
    ("Ctrl+S", "save", "文件与编辑", "保存当前文件"),
    ("Ctrl+Shift+S", "save_all", "文件与编辑", "全部保存"),
    ("Ctrl+N", "new_file", "文件与编辑", "新建文件"),
    ("Ctrl+W", "close_tab", "文件与编辑", "关闭当前标签页"),
    ("Ctrl+Q", "close_tab", "文件与编辑", "关闭当前打开的文件（与 Ctrl+W 同效）"),
    ("Enter（分页导航条内）", "page_jump", "大文件导航", "按页码或偏移跳转；大文本每页 4096 字符，二进制 HEX 每页 4096 个十六进制字符（每行 64 个，支持 0x）"),
    ("Ctrl+F", "find_text", "文件与编辑", "查找当前文件：左栏切到搜索面板并聚焦查找框（编辑器选中文字自动带入）；Enter 下一个、Shift+Enter 上一个，Aa 区分大小写；再按 Ctrl+F 返回原面板"),
    ("Ctrl+H", "replace_text", "文件与编辑", "替换当前文件：在查找基础上展开替换框；「替换」逐个替换并跳下一个，「全部替换」一次替换所有匹配；再按 Ctrl+H 返回原面板"),
    ("Ctrl+F5", "run_file", "文件与编辑", "运行当前文件"),
    ("Enter（会话输入框内）", "chat_send", "LLM 对话", "发送消息给 LLM（Shift+Enter 换行）；思路图中点任意节点右上「⑂」可从该节点开新分支"),
    ("Ctrl+Alt+I（编辑器内选中文字）", "ask_selection", "LLM 对话", "把编辑器中选中的文字直接发送到会话视图提问（自动唤起会话视图，已有草稿则追加）；无选区时提示"),
    ("Delete（树中选中文件时）", "delete_file", "文件与编辑", "删除当前选中的文件（移入回收站，可还原）；焦点在编辑器/输入框时不触发"),
    ("鼠标右键（文件夹）", "open_in_explorer", "文件与编辑", "「以文件夹打开」：用系统资源管理器打开该文件夹"),
    ("Ctrl+L（终端内）", "term_clear", "终端", "终端清屏"),
    ("上 / 下（终端内）", "term_history", "终端", "翻历史命令"),
    ("Ctrl+F1（全局 · 服务在线时）", "screen_cut", "截图", "Snipaste 式全屏冻结截图：拖动鼠标框选区域（带取色放大镜），松开进入确认态——工具面板「方框 / 圆角框 / 圆框 / 直线 / 虚线 / 波浪线 / 单向·双向箭头 / 打码 / 文本 / 符号 / 撤销 / 清空」，属性行可调颜色 / 线宽 / 打码块大小 / 字号（Ctrl+Z 撤销，文本支持中文输入法与任意 Unicode 字符）；操作行「另存为…（系统保存对话框）/ 复制到剪贴板 / 取消」（Enter=复制，S=另存，Esc/右键取消）。标注随截图一并保存；缓存位图始终按 config/screencut.yml 写入；askAfterSnip: false 恢复松开即自动处理。node 版服务（start.cmd）启动即可用，无需打开 exe 窗口"),
];

fn emit() -> String {
    let mut lines = vec![
        "# web-studio · 快捷键列表".to_string(),
        "# 由服务首次启动时生成；修改 description / group 后，帮助 → 快捷键列表 会同步展示。".to_string(),
        "# 键位绑定（action）在前端代码中实现，此文件同时作为配置与速查文档。".to_string(),
        "version: \"1\"".to_string(),
        "shortcuts:".to_string(),
    ];
    for (key, action, group, desc) in DEFAULT_SHORTCUTS {
        lines.push(format!(
            "  - key: {}",
            serde_json::to_string(key).unwrap_or_default()
        ));
        lines.push(format!("    action: {}", action));
        lines.push(format!(
            "    group: {}",
            serde_json::to_string(group).unwrap_or_default()
        ));
        lines.push(format!(
            "    description: {}",
            serde_json::to_string(desc).unwrap_or_default()
        ));
    }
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

fn parse(text: &str) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut cur: Option<(String, String, String, String)> = None;
    let mut in_list = false;
    for raw in text.lines() {
        let t = raw.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        if t.starts_with("shortcuts:") {
            in_list = true;
            continue;
        }
        if !in_list {
            continue;
        }
        if t.starts_with("- key:") {
            if let Some(c) = cur.take() {
                out.push(shortcut_json(c));
            }
            cur = Some((unquote(&t["- key:".len()..]), String::new(), String::new(), String::new()));
        }
        let Some(c) = cur.as_mut() else { continue };
        let body = t.trim_start_matches('-').trim();
        let Some((k, v)) = body.split_once(':') else { continue };
        match k.trim() {
            "key" => c.0 = unquote(v),
            "action" => c.1 = unquote(v),
            "group" => c.2 = unquote(v),
            "description" => c.3 = unquote(v),
            _ => {}
        }
    }
    if let Some(c) = cur {
        out.push(shortcut_json(c));
    }
    out
}

fn shortcut_json(c: (String, String, String, String)) -> Value {
    json!({"key": c.0, "action": c.1, "group": c.2, "description": c.3})
}

pub fn ensure_file(app: &App) {
    if app.shortcuts_yml().exists() {
        return;
    }
    let _ = std::fs::create_dir_all(app.cfg_dir());
    if util::write_text(&app.shortcuts_yml(), &emit()).is_ok() {
        app.log(
            "shortcuts-yml",
            &format!("已生成 config/keyshortcut.yml（{} 个快捷键）", DEFAULT_SHORTCUTS.len()),
        );
    }
}

pub fn get(app: &App) -> Value {
    ensure_file(app);
    let mut list = match util::read_text(&app.shortcuts_yml()) {
        Ok(text) => {
            let parsed = parse(&text);
            if parsed.is_empty() {
                default_list()
            } else {
                parsed
            }
        }
        Err(_) => default_list(),
    };
    // 旧版配置文件里没有的新快捷键（升级新增）自动补到列表尾部；已有条目保留用户手改的描述
    let have: Vec<String> = list
        .iter()
        .filter_map(|s| s.get("action").and_then(|a| a.as_str()).map(|a| a.to_string()))
        .collect();
    for (k, a, g, d) in DEFAULT_SHORTCUTS {
        if !have.iter().any(|x| x == a) {
            list.push(shortcut_json((k.to_string(), a.to_string(), g.to_string(), d.to_string())));
        }
    }
    let count = list.len();
    json!({
        "ok": true,
        "shortcuts": list,
        "count": count,
        "configPath": "config/keyshortcut.yml",
    })
}

fn default_list() -> Vec<Value> {
    DEFAULT_SHORTCUTS
        .iter()
        .map(|(k, a, g, d)| shortcut_json((k.to_string(), a.to_string(), g.to_string(), d.to_string())))
        .collect()
}
