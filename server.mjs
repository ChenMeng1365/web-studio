/**
 * web-studio · 本地代码工作台服务（零依赖 Node.js）
 *
 * 作用：
 *   1. 静态托管前端（http://127.0.0.1:14999/）
 *   2. 提供 workspace 目录的文件树 / 读取 / 保存 / 新建 / 重命名 / 删除接口
 *   3. 删除走 Windows 回收站（Microsoft.VisualBasic SendToRecycleBin），不直接抹盘
 *   4. 培训演示项目支持：GET /api/manifest 读工作区根 manifest.json（kind=training-demo），
 *      /api/tree 支持 ?path= 子目录扫描，/api/term start 支持 cwd 子目录（沙盒 shell）
 *
 * 安全边界：
 *   - 只监听 127.0.0.1；
 *   - 所有文件操作限定在 web-studio/workspace 内，路径越界一律拒绝；
 *   - /api 请求必须带 X-Studio: 1 头（跨站请求无法伪造）；
 *   - 保存与新建限制文本类扩展名，禁止直接写二进制或脚本目录之外的路径。
 */

import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
let WORKSPACE = path.join(ROOT, 'workspace');   // 当前工作区（可在 config/workspace.yml 切换）
const DEFAULT_WORKSPACE = path.join(ROOT, 'workspace');
const HOST = '127.0.0.1';
const PORT = Number(process.env.STUDIO_PORT || 14999);
const VERSION = '0.1.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const TEXT_EXT = /\.(md|txt|js|mjs|cjs|ts|json|html|css|yml|yaml|toml|ini|sh|rb|py|rs|go|java|c|h|cpp|hpp|cc|cxx|sql|sol|erl|lua|pl|php|env|gitignore|editorconfig|log)$/i;
const IGNORED_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'build', '__pycache__', '.temp']);

/* ---------------- 基础工具 ---------------- */

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function fail(res, status, code, message) {
  json(res, status, { ok: false, code, message });
}

async function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('BAD_JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 把相对路径安全解析为 workspace 内的绝对路径；越界返回 null。 */
function resolveInWorkspace(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return null;
  const cleaned = rel.replace(/^[\\/]+/, '').replace(/[\\/]+$/, '');
  if (!cleaned) return WORKSPACE;
  const abs = path.resolve(WORKSPACE, cleaned);
  const norm = path.relative(WORKSPACE, abs);
  if (norm.startsWith('..') || path.isAbsolute(norm)) return null;
  return abs;
}

function log(kind, detail) {
  console.log(`[${kind}] ${detail}`);
}

/* ---------------- 文件树 ---------------- */

async function walk(dir, depth = 0, budget) {
  budget = budget || { n: 4000 }; // 单次树扫描条目上限：超大工作区根目录不拖死界面
  if (depth > 12) return [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
  const out = [];
  for (const e of entries) {
    if (budget.n-- <= 0) break;
    if (e.isDirectory() && IGNORED_DIRS.has(e.name)) continue;
    if (e.name.startsWith('.') && e.name !== '.gitignore') continue;
    const rel = path.relative(WORKSPACE, path.join(dir, e.name)).split(path.sep).join('/');
    if (e.isDirectory()) {
      out.push({ name: e.name, path: rel, dir: true, children: await walk(path.join(dir, e.name), depth + 1, budget) });
    } else {
      let size = 0;
      try { size = (await fs.stat(path.join(dir, e.name))).size; } catch { /* ignore */ }
      out.push({ name: e.name, path: rel, dir: false, size });
    }
  }
  return out;
}

/* ---------------- 未保存内容缓存 ---------------- */

/** 未保存缓存的伴生文件：与原文件同目录，命名 .<原名>.studio-unsaved（点开头 → 文件树天然隐藏）。 */
const cachePathFor = (abs) => path.join(path.dirname(abs), '.' + path.basename(abs) + '.studio-unsaved');

/* ---------------- 运行环境（PATH 扫描 → config/runtime.yml） ---------------- */

const CONFIG_DIR = path.join(ROOT, 'config');
const RUNTIME_YML = path.join(CONFIG_DIR, 'runtime.yml');
const SHORTCUT_YML = path.join(CONFIG_DIR, 'keyshortcut.yml');

/* ---------------- 快捷键列表（config/keyshortcut.yml） ---------------- */

const SESSIONS_DIR = path.join(CONFIG_DIR, 'sessions');
const LLM_YML = path.join(CONFIG_DIR, 'llm.yml');

/* ---------------- LLM（OpenAI 兼容，默认本机 Ollama 11434） ---------------- */

const DEFAULT_LLM = {
  baseUrl: 'http://127.0.0.1:11434/v1',
  apiKey: '',
  model: 'llama3',
  temperature: 0.7,
  maxTokens: 2048,
};

let llmCfgCache = null;

async function loadLlmCfg() {
  if (llmCfgCache) return llmCfgCache;
  const cfg = { ...DEFAULT_LLM };
  try {
    const text = await fs.readFile(LLM_YML, 'utf8');
    for (const raw of text.split(/\r?\n/)) {
      const m = /^([a-z_]+):\s*(.*)$/.exec(raw.trim());
      if (!m || m[2].startsWith('[')) continue;
      let v = m[2].trim();
      if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      if (m[1] === 'baseUrl') { if (v) cfg.baseUrl = v; }
      else if (m[1] === 'apiKey') cfg.apiKey = v;
      else if (m[1] === 'model') { if (v) cfg.model = v; }
      else if (m[1] === 'temperature') { const n = Number(v); if (Number.isFinite(n)) cfg.temperature = n; }
      else if (m[1] === 'maxTokens') { const n = Number(v); if (Number.isFinite(n) && n > 0) cfg.maxTokens = Math.min(8192, n | 0); }
    }
  } catch { /* 首次运行无文件，用默认 */ }
  llmCfgCache = cfg;
  return cfg;
}

async function saveLlmCfg(cfg) {
  const lines = [
    '# web-studio · LLM 对话配置（OpenAI 兼容协议）',
    '# baseUrl 填到 /v1 为止；本机 Ollama 默认即可用。改完在前端「会话视图 → ⚙」里点测试。',
    'baseUrl: ' + JSON.stringify(cfg.baseUrl),
    'apiKey: ' + JSON.stringify(cfg.apiKey || ''),
    'model: ' + JSON.stringify(cfg.model),
    'temperature: ' + cfg.temperature,
    'maxTokens: ' + cfg.maxTokens,
  ];
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(LLM_YML, lines.join('\r\n') + '\r\n', 'utf8');
  llmCfgCache = { ...cfg };
  try { await fs.mkdir(SESSIONS_DIR, { recursive: true }); } catch { /* ignore */ }
}

/** 调用 LLM（OpenAI /v1/chat/completions），返回 assistant 文本。 */
async function callLlm(messages, opts = {}) {
  const cfg = await loadLlmCfg();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120_000);
  try {
    const res = await fetch(cfg.baseUrl + '/chat/completions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        ...(cfg.apiKey ? { authorization: 'Bearer ' + cfg.apiKey } : {}),
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        stream: false,
        temperature: cfg.temperature,
        max_tokens: opts.maxTokens || cfg.maxTokens,
      }),
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
      throw new Error('HTTP ' + res.status + (detail ? ' ' + detail : ''));
    }
    const data = await res.json();
    const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error('LLM 返回空内容');
    return text;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时（120s）');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 会话存储（config/sessions/<id>.json，消息树） ---------------- */

function newSession(name) {
  const id = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  return {
    id,
    name,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    seq: 0,                    // 节点自增序号
    rootId: null,              // 首条 user 节点 id（历史保留位）
    activeLeaf: null,          // 当前激活路径末端节点 id（分支选择）
    messages: {},              // id → { id, parentId, role, content, createdAt, children:[id] }
  };
}

async function saveSession(s) {
  await fs.mkdir(SESSIONS_DIR, { recursive: true });
  await fs.writeFile(path.join(SESSIONS_DIR, s.id + '.json'), JSON.stringify(s, null, 2), 'utf8');
}

async function readSessionFile(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/* ---------------- 工作区（config/workspace.yml，可多工作区切换） ---------------- */

const WORKSPACE_YML = path.join(CONFIG_DIR, 'workspace.yml');

/** 读工作区清单：current + workspaces[{name,path}]；文件缺失则用默认工作区初始化。 */
async function loadWorkspaceCfg() {
  const cfg = { current: DEFAULT_WORKSPACE, workspaces: [{ name: path.basename(DEFAULT_WORKSPACE), path: DEFAULT_WORKSPACE }] };
  try {
    const text = await fs.readFile(WORKSPACE_YML, 'utf8');
    let cur = null;
    const items = [];
    let item = null;
    for (const raw of text.split(/\r?\n/)) {
      const t = raw.trim();
      if (!t || t.startsWith('#')) continue;
      const m = /^(-\s*)?([a-z_]+):\s*(.*)$/.exec(t);
      if (!m) continue;
      const val = m[3].trim().replace(/^"|"$/g, '').replace(/\\\\/g, '\\');
      if (m[1]) { item = { name: '', path: '' }; items.push(item); }
      if (!item) {
        if (m[2] === 'current') cur = val;
        continue;
      }
      if (m[2] === 'name') item.name = val;
      else if (m[2] === 'path') item.path = path.resolve(val);
    }
    const valid = items.filter((x) => x.path && x.name);
    if (valid.length) cfg.workspaces = valid;
    const picked = valid.find((x) => x.path === (cur ? path.resolve(cur) : '')) || valid[0];
    if (picked) cfg.current = picked.path;
  } catch { /* 首次运行无文件 */ }
  // 当前工作区目录必须存在（被删了则回退默认）
  try {
    const st = await fs.stat(cfg.current);
    if (!st.isDirectory()) throw new Error('not dir');
  } catch {
    cfg.current = DEFAULT_WORKSPACE;
    if (!cfg.workspaces.some((x) => x.path === DEFAULT_WORKSPACE)) {
      cfg.workspaces.unshift({ name: path.basename(DEFAULT_WORKSPACE), path: DEFAULT_WORKSPACE });
    }
  }
  return cfg;
}

async function saveWorkspaceCfg(cfg) {
  const lines = [
    '# web-studio · 工作区列表（左侧「工作区」栏可切换；current 为当前生效工作区）',
    '# path 为绝对路径；切换/新增工作区由前端工作区栏或「文件 → 打开文件夹为工作区…」完成',
    'current: ' + JSON.stringify(cfg.current.replace(/\\/g, '/')),
    'workspaces:',
  ];
  for (const w of cfg.workspaces) {
    lines.push('  - name: ' + JSON.stringify(w.name));
    lines.push('    path: ' + JSON.stringify(w.path.replace(/\\/g, '/')));
  }
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.writeFile(WORKSPACE_YML, lines.join('\r\n') + '\r\n', 'utf8');
}

/** 启动时应用 yml 里的当前工作区。 */
async function applyWorkspaceAtBoot() {
  const cfg = await loadWorkspaceCfg();
  WORKSPACE = cfg.current;
  try { await fs.access(WORKSPACE_YML); } catch { await saveWorkspaceCfg(cfg); log('workspace-yml', '已生成 config/workspace.yml'); }
  log('workspace', '当前工作区：' + WORKSPACE + '（共 ' + cfg.workspaces.length + ' 个）');
  return cfg;
}

const DEFAULT_SHORTCUTS = [
  { key: '左栏·工作区栏 / 文件菜单', action: 'workspace_switch', group: '工作区', description: '＋/「打开文件夹为工作区…」弹出系统文件夹选择框选定目录；文件夹右键「设为工作区」' },
  { key: 'Ctrl+Alt+Up',    action: 'page_up',    group: '页面移动', description: '底部面板当前页面 → 主页面' },
  { key: 'Ctrl+Alt+Down',  action: 'page_down',  group: '页面移动', description: '当前页面 → 底部面板' },
  { key: 'Ctrl+Alt+Left',  action: 'page_left',  group: '页面移动', description: '当前页面向左挪：右侧栏 → 主页面，主页面 → 左侧栏' },
  { key: 'Ctrl+Alt+Right', action: 'page_right', group: '页面移动', description: '当前页面向右挪：左侧栏 → 主页面，主页面 → 右侧栏' },
  { key: 'Ctrl+`',         action: 'toggle_bottom', group: '面板切换', description: '呼出 / 收起底部面板' },
  { key: 'Alt+`',          action: 'toggle_right',  group: '面板切换', description: '呼出 / 收起右侧栏' },
  { key: 'Ctrl+B',         action: 'toggle_left',   group: '面板切换', description: '呼出 / 收起左侧栏' },
  { key: 'Ctrl+Alt+B',       action: 'toggle_right', group: '面板切换', description: '呼出 / 收起右侧栏（与 Alt+` 同效）' },
  { key: 'Ctrl+Alt+A',       action: 'show_session', group: '面板切换', description: '唤起会话面板（所在区域立即显示并激活）并聚焦会话输入框' },
  { key: 'Ctrl+Alt+O',       action: 'show_chat',   group: '面板切换', description: '右侧栏切换到对话视图（当前分支的对话渲染）' },
  { key: 'Ctrl+Alt+P',       action: 'focus_editor', group: '面板切换', description: '聚焦切换到主页面编辑区' },
  { key: 'Ctrl+Alt+C',       action: 'focus_bottom', group: '面板切换', description: '切换到底部面板当前开启的标签页；若为终端则聚焦命令输入行' },
  { key: 'Ctrl+J',         action: 'toggle_bottom', group: '面板切换', description: '呼出 / 收起底部面板（与 Ctrl+` 同效）' },
  { key: 'Ctrl+S',         action: 'save',       group: '文件与编辑', description: '保存当前文件' },
  { key: 'Ctrl+Shift+S',   action: 'save_all',   group: '文件与编辑', description: '全部保存' },
  { key: 'Ctrl+N',         action: 'new_file',   group: '文件与编辑', description: '新建文件' },
  { key: 'Ctrl+W',         action: 'close_tab',  group: '文件与编辑', description: '关闭当前标签页' },
  { key: 'Ctrl+Q',         action: 'close_tab',  group: '文件与编辑', description: '关闭当前打开的文件（与 Ctrl+W 同效）' },
  { key: 'Enter（分页导航条内）', action: 'page_jump', group: '大文件导航', description: '按页码或偏移跳转；大文本每页 4096 字符，二进制 HEX 每页 4096 个十六进制字符（每行 64 个，支持 0x）' },
  { key: 'Ctrl+F5',        action: 'run_file',   group: '文件与编辑', description: '运行当前文件' },
  { key: 'Enter（会话输入框内）', action: 'chat_send', group: 'LLM 对话', description: '发送消息给 LLM（Shift+Enter 换行）；思路图中点任意节点右上「⑂」可从该节点开新分支' },
  { key: 'Ctrl+Alt+I（编辑器内选中文字）', action: 'ask_selection', group: 'LLM 对话', description: '把编辑器中选中的文字直接发送到会话视图提问（自动唤起会话视图，已有草稿则追加）；无选区时提示' },
  { key: 'Delete（树中选中文件时）', action: 'delete_file', group: '文件与编辑', description: '删除当前选中的文件（移入回收站，可还原）；焦点在编辑器/输入框时不触发' },
  { key: '鼠标右键（文件夹）', action: 'open_in_explorer', group: '文件与编辑', description: '「以文件夹打开」：用系统资源管理器打开该文件夹' },
  { key: 'Ctrl+L（终端内）', action: 'term_clear', group: '终端', description: '终端清屏' },
  { key: '上 / 下（终端内）', action: 'term_history', group: '终端', description: '翻历史命令' },
];

function emitShortcutsYml() {
  const lines = [];
  lines.push('# web-studio · 快捷键列表');
  lines.push('# 由服务首次启动时生成；修改 description / group 后，帮助 → 快捷键列表 会同步展示。');
  lines.push('# 键位绑定（action）在前端代码中实现，此文件同时作为配置与速查文档。');
  lines.push('version: "1"');
  lines.push('shortcuts:');
  for (const s of DEFAULT_SHORTCUTS) {
    lines.push('  - key: ' + JSON.stringify(s.key));
    lines.push('    action: ' + s.action);
    lines.push('    group: ' + JSON.stringify(s.group));
    lines.push('    description: ' + JSON.stringify(s.description));
  }
  return lines.join('\r\n') + '\r\n';
}

function parseShortcutsYml(text) {
  const out = [];
  let cur = null;
  let inList = false;
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('shortcuts:')) { inList = true; continue; }
    if (!inList) continue;
    if (t.startsWith('- key:') || t.startsWith('- "key:') || t.startsWith("- 'key:")) {
      cur = { key: '', action: '', group: '', description: '' };
      out.push(cur);
    }
    if (!cur) continue;
    const m = /^([a-z_]+):\s*(.*)$/.exec(t.replace(/^-\s*/, ''));
    if (!m) continue;
    let v = m[2].trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1);
    if (m[1] === 'key') cur.key = v;
    else if (m[1] === 'action') cur.action = v;
    else if (m[1] === 'group') cur.group = v;
    else if (m[1] === 'description') cur.description = v;
  }
  return out;
}

/** 首次启动写入快捷键 yml；已存在则保留用户手改内容。 */
async function ensureShortcutsFile() {
  try {
    await fs.access(SHORTCUT_YML);
  } catch {
    await fs.mkdir(CONFIG_DIR, { recursive: true });
    await fs.writeFile(SHORTCUT_YML, emitShortcutsYml(), 'utf8');
    log('shortcuts-yml', '已生成 config/keyshortcut.yml（' + DEFAULT_SHORTCUTS.length + ' 个快捷键）');
  }
}

// 候选运行环境：按 PATH 逐个查找；kind=interp 直接跑文件，kind=rustc/cc 先编译到临时目录再运行，
// kind=java 先 javac 编译再 java 运行主类，kind=zigcc 交叉编译为 Linux x86_64 ELF 产物（不运行）
// find：按顺序用 where/which 探测的命令名；verExe：探测版本用的可执行文件名（缺省同 find[0]）
const RUNTIME_CANDIDATES = [
  { name: 'node', label: 'Node.js', kind: 'interp', verArg: '--version', exts: ['.js', '.mjs', '.cjs'] },
  { name: 'python', label: 'Python', kind: 'interp', verArg: '--version', exts: ['.py'] },
  { name: 'ruby', label: 'Ruby', kind: 'interp', verArg: '--version', exts: ['.rb'] },
  { name: 'go', label: 'Go', kind: 'interp', verArg: 'version', runArgs: ['run'], exts: ['.go'] },
  { name: 'rustc', label: 'Rust（rustc 编译后运行）', kind: 'rustc', verArg: '--version', exts: ['.rs'] },
  { name: 'escript', label: 'Erlang（escript 运行）', kind: 'interp', find: ['escript', 'erl'], verExe: ['erl', 'escript'], verArg: '-version', exts: ['.erl'] },
  { name: 'lua', label: 'Lua', kind: 'interp', find: ['lua', 'lua54', 'lua53', 'luajit'], verArg: '-v', exts: ['.lua'] },
  { name: 'perl', label: 'Perl', kind: 'interp', verArg: '--version', exts: ['.pl'] },
  { name: 'php', label: 'PHP', kind: 'interp', verArg: '--version', exts: ['.php'] },
  { name: 'gcc', label: 'C（gcc 编译 exe 后运行）', kind: 'cc', verArg: '--version', exts: ['.c'] },
  { name: 'g++', label: 'C++（g++ 编译 exe 后运行）', kind: 'cc', verArg: '--version', exts: ['.cpp', '.cc', '.cxx'] },
  { name: 'java', label: 'Java（javac 编译后运行）', kind: 'java', verArg: '-version', verExe: ['javac'], exts: ['.java'] },
  { name: 'zig-linux-x64', label: 'Zig 交叉编译 C/C++（产出 Linux x86_64 ELF，不运行）', kind: 'zigcc', find: ['zig'], verArg: 'version', exts: ['.c', '.cpp', '.cc', '.cxx'] },
];

let runtimeState = null; // null = 未加载；Array = 当前环境清单
let runtimeScannedAt = ''; // 最近一次扫描时间（来自 runtime.yml）
let runQueueTail = Promise.resolve();

/** 在 PATH 里找命令的第一个命中（Windows 用 where，其余平台用 which）。 */
function whereIs(name) {
  return new Promise((resolve) => {
    const finder = process.platform === 'win32' ? 'where' : 'which';
    const p = spawn(finder, [name], { windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString('utf8'); });
    p.on('error', () => resolve(null));
    p.on('close', () => {
      const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      resolve(first || null);
    });
  });
}

/** 探测版本号：取 stdout/stderr 的第一行。 */
function probeVersion(exe, arg) {
  return new Promise((resolve) => {
    const p = spawn(exe, [arg], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString('utf8'); });
    p.stderr.on('data', (d) => { out += d.toString('utf8'); });
    p.on('error', () => resolve(''));
    p.on('close', () => {
      const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
      resolve(first.slice(0, 80));
    });
  });
}

/* --- 手写 YAML 子集（只处理本文件自己生成的格式） --- */

function yamlStr(s) {
  return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

function emitRuntimeYml(scannedAt, runtimes) {
  const lines = [];
  lines.push('# web-studio · 本机运行环境扫描结果');
  lines.push('# 服务启动时按 PATH 自动扫描生成；也可在「运行和调试」页点「重新扫描」更新。');
  lines.push('scanned_at: ' + yamlStr(scannedAt));
  lines.push('runtimes:');
  if (!runtimes.length) lines.push('  []');
  for (const r of runtimes) {
    lines.push('  - name: ' + r.name);
    lines.push('    label: ' + yamlStr(r.label));
    lines.push('    kind: ' + r.kind);
    lines.push('    version: ' + yamlStr(r.version || ''));
    lines.push('    path: ' + yamlStr(r.path || ''));
    if (r.runArgs && r.runArgs.length) lines.push('    run_args: [' + r.runArgs.map((a) => yamlStr(a)).join(', ') + ']');
    lines.push('    exts: [' + (r.exts || []).map((e) => yamlStr(e)).join(', ') + ']');
  }
  return lines.join('\r\n') + '\r\n';
}

function parseRuntimeYml(text) {
  const out = { scannedAt: '', runtimes: [] };
  const lines = text.split(/\r?\n/);
  let cur = null;
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('- name:')) {
      cur = { name: t.slice(7).trim(), label: '', kind: 'interp', version: '', path: '', runArgs: [], exts: [] };
      out.runtimes.push(cur);
      continue;
    }
    if (t === '[]') continue;
    const m = /^([a-z_]+):\s*(.*)$/.exec(t);
    if (!m || !cur && m[1] !== 'scanned_at') continue;
    const key = m[1];
    let val = m[2].trim();
    if (val.startsWith('[')) {
      val = val.slice(1, -1);
      const arr = val.split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^"|"$/g, '').replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
      if (key === 'exts') cur.exts = arr;
      else if (key === 'run_args') cur.runArgs = arr;
      continue;
    }
    val = val.replace(/^"|"$/g, '').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    if (key === 'scanned_at') { out.scannedAt = val; continue; }
    if (!cur) continue;
    if (key === 'label') cur.label = val;
    else if (key === 'kind') cur.kind = val;
    else if (key === 'version') cur.version = val;
    else if (key === 'path') cur.path = val;
  }
  return out;
}

/** 扫描 PATH 上的全部候选环境并写入 config/runtime.yml。 */
async function scanRuntimes() {
  const found = [];
  for (const cand of RUNTIME_CANDIDATES) {
    const names = cand.find || [cand.name];
    let exe = null;
    for (const n of names) {
      exe = await whereIs(n);
      if (exe) break;
    }
    if (!exe) continue;
    let version = '';
    if (cand.verExe) {
      let verExePath = null;
      for (const n of cand.verExe) {
        verExePath = verExePath || await whereIs(n);
      }
      version = verExePath ? await probeVersion(verExePath, cand.verArg) : '';
    } else {
      version = await probeVersion(exe, cand.verArg);
    }
    const { find, verExe, ...rest } = cand;
    found.push({ ...rest, version, path: exe });
  }
  runtimeState = found;
  const scannedAt = new Date().toLocaleString('zh-CN', { hour12: false });
  runtimeScannedAt = scannedAt;
  try {
    await fs.mkdir(CONFIG_DIR, { recursive: true });
    await fs.writeFile(RUNTIME_YML, emitRuntimeYml(scannedAt, found), 'utf8');
  } catch (e) {
    log('runtime-yml-err', String(e && e.message ? e.message : e));
  }
  log('runtime-scan', found.length + ' 个运行环境 → config/runtime.yml（' + found.map((r) => r.name).join(', ') + '）');
  return found;
}

/** 优先读 runtime.yml；文件缺失或为空则现场扫描。 */
async function getRuntimes() {
  if (runtimeState) return runtimeState;
  const text = await fs.readFile(RUNTIME_YML, 'utf8').catch(() => null);
  if (text) {
    const parsed = parseRuntimeYml(text);
    if (parsed.runtimes.length) {
      runtimeState = parsed.runtimes;
      runtimeScannedAt = parsed.scannedAt;
      return runtimeState;
    }
  }
  return scanRuntimes();
}

/* --- 执行器（超时 + 输出上限 + Windows 树状结束） --- */

const RUN_OUT_CAP = 200_000;

/* 生成子进程输出解码器：中文 Windows 上本地程序（cmd 内建/ping/ipconfig 等）输出 GBK，
   而 node / zig / 现代工具输出 UTF-8——逐块先按严格 UTF-8 解，失败回退 GBK；
   块尾不完整的多字节序列暂存 pending，与下一块拼接，避免字符被截断。 */
function makeStreamDecoder() {
  let pending = Buffer.alloc(0);
  const gbk = (() => { try { return new TextDecoder('gbk'); } catch { return null; } })();
  // 返回 buf 末尾“可能不完整的 UTF-8 前缀”的起点；其余情况返回长度（不截）
  function cutIncompleteUtf8(buf) {
    const n = buf.length;
    if (!n || buf[n - 1] < 0x80) return n;
    for (let k = 1; k <= 3 && k <= n; k++) {
      const b = buf[n - k];
      if (b >= 0xc2 && b <= 0xf4) {
        const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
        return k < need ? n - k : n;
      }
      if (b < 0x80 || b > 0xbf) return n; // 非 UTF-8 continuation → 尾部不可能是被截断的序列
    }
    return n;
  }
  const feed = (chunk) => {
    if (!chunk || !chunk.length) return '';
    const buf = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    pending = Buffer.alloc(0);
    const k = cutIncompleteUtf8(buf);
    const body = buf.subarray(0, k);
    let tail = buf.subarray(k);
    let out = '';
    if (body.length) {
      try {
        out = new TextDecoder('utf-8', { fatal: true }).decode(body);
      } catch {
        if (gbk) {
          out = gbk.decode(body);
          const last = body[body.length - 1];
          if (out.endsWith('\uFFFD') && last >= 0x81 && last <= 0xfe) {
            out = out.slice(0, -1); // GBK 双字节被截断，首字节留待下一块
            tail = tail.length ? Buffer.concat([Buffer.from([last]), tail]) : Buffer.from([last]);
          }
        } else {
          out = body.toString('utf8');
        }
      }
    }
    pending = pending.length ? Buffer.concat([pending, Buffer.from(tail)]) : Buffer.from(tail);
    return out;
  };
  feed.flush = () => {
    if (!pending.length) return '';
    const rest = gbk ? gbk.decode(pending) : pending.toString('utf8');
    pending = Buffer.alloc(0);
    return rest;
  };
  return feed;
}

function execOnce({ cmd, args, cwd, timeout }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = '';
    let err = '';
    let truncated = false;
    let timedOut = false;
    let child;
    const outDec = makeStreamDecoder();
    const errDec = makeStreamDecoder();
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ exitCode: -1, stdout: '', stderr: String(e), ms: 0, timedOut: false, truncated: false });
    }
    child.stdout.on('data', (d) => { if (out.length < RUN_OUT_CAP) out += outDec(d); else truncated = true; });
    child.stderr.on('data', (d) => { if (err.length < RUN_OUT_CAP) err += errDec(d); else truncated = true; });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch { /* ignore */ }
    }, timeout);
    child.on('error', (e) => { clearTimeout(timer); resolve({ exitCode: -1, stdout: out + outDec.flush(), stderr: String(e), ms: Date.now() - started, timedOut: false, truncated }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ exitCode: code, stdout: out + outDec.flush(), stderr: err + errDec.flush(), ms: Date.now() - started, timedOut, truncated }); });
  });
}

function serialRun(fn) {
  const p = runQueueTail.then(fn, fn);
  runQueueTail = p.catch(() => {});
  return p;
}

/* ---------------- 终端会话（持久 shell 子进程 + 轮询输出） ---------------- */

// cmd / powershell 的管道 stdin 均按系统 GBK(936) 读取；
// 输入方向用码表把 Unicode 编码成 GBK 字节，输出方向用会话级智能解码
// （UTF-8 优先、GBK 回退，见 makeStreamDecoder），两种程序都正确显示中文。
let gbkTable = null;

async function loadGbkTable() {
  if (gbkTable) return gbkTable;
  try {
    gbkTable = JSON.parse(await fs.readFile(path.join(CONFIG_DIR, 'gbk-table.json'), 'utf8'));
  } catch {
    gbkTable = {};
  }
  return gbkTable;
}

async function encodeGBK(str) {
  const table = await loadGbkTable();
  let out = '';
  let unsupported = '';
  for (const ch of String(str)) {
    if (ch.charCodeAt(0) <= 0x7f) { out += ch; continue; }
    const code = table[ch];
    if (code) {
      // code 是两个 GBK 字节的 hex（如 D6D0），拆成两个 latin1 字符
      const v = parseInt(code, 16);
      out += String.fromCharCode((v >> 8) & 0xff, v & 0xff);
    } else unsupported += ch;
  }
  return { text: out, unsupported };
}

const TERM_MAX_SESSIONS = 6;
const TERM_IDLE_MS = 30 * 60 * 1000; // 闲置 30 分钟回收
const termSessions = new Map(); // sid → {proc, shell, buffer, cwd, rc, lastActive, markSeq, origin}

function newSid() {
  return Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

/** 启动一个持久 shell：默认 cmd，可选 powershell；工作目录 = workspace 或其子目录（培训沙盒用）。
 *  origin：'term'（主终端）| 'sandbox'（培训沙盒），前端刷新后据此找回/回收各自会话。 */
function startTermSession(shell, cwdAbs, origin) {
  const isPs = shell === 'powershell';
  const cwd = cwdAbs && typeof cwdAbs === 'string' ? cwdAbs : WORKSPACE;
  const child = spawn(
    isPs ? 'powershell' : 'cmd.exe',
    isPs ? ['-NoLogo', '-NoProfile'] : ['/Q', '/K'],
    { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  const sid = newSid();
  const sess = {
    sid, proc: child, shell: isPs ? 'powershell' : 'cmd',
    buffer: '', cwd, rc: 0, lastActive: Date.now(), markSeq: 0, seq: 0,
    origin: origin === 'sandbox' ? 'sandbox' : 'term',
    dec: makeStreamDecoder(),
  };
  termSessions.set(sid, sess);

  // 输出智能解码：GBK（cmd/ping 等本地程序）↔ UTF-8（node/zig 等）自动识别，跨块字符不截断
  child.stdout.on('data', (d) => { sess.buffer += sess.dec(d); });
  child.stderr.on('data', (d) => { sess.buffer += sess.dec(d); });
  child.on('close', () => { sess.buffer += sess.dec.flush() + '\r\n[进程已退出]\r\n'; sess.exited = true; });
  child.on('error', (e) => { sess.buffer += '\r\n[启动失败] ' + e.message + '\r\n'; sess.exited = true; });

  log('term-start', (isPs ? 'powershell' : 'cmd') + ' 会话 ' + sid + ' @ ' + cwd + '（GBK/UTF-8 智能解码）');
  return sess;
}

/** 逐段取走超过上限的旧输出，控制内存。 */
function trimTermBuffer(sess) {
  const cap = 400_000;
  if (sess.buffer.length > cap) sess.buffer = sess.buffer.slice(sess.buffer.length - cap);
}

function killTermSession(sess) {
  try {
    if (process.platform === 'win32' && sess.proc.pid) {
      spawn('taskkill', ['/pid', String(sess.proc.pid), '/T', '/F'], { windowsHide: true });
    } else {
      sess.proc.kill('SIGKILL');
    }
  } catch { /* ignore */ }
  try { sess.proc.stdin.end(); } catch { /* ignore */ }
  termSessions.delete(sess.sid);
  log('term-kill', '会话 ' + sess.sid);
}

setInterval(() => {
  const now = Date.now();
  for (const sess of termSessions.values()) {
    if (sess.exited || now - sess.lastActive > TERM_IDLE_MS) killTermSession(sess);
  }
}, 60_000).unref();

/** 把用户命令按 GBK 编码写入会话，并注入隐藏标记行带回 cwd 与退出码。
 * 回显：cmd /Q 与 powershell 在 stdin 重定向（无 TTY）下都不回显用户命令，
 * 由服务端补一行命令文本，形成「prompt>命令 → 输出 → prompt」的交互节奏，
 * 同时消除「输出直接粘在提示符后面」的问题。 */
async function writeTermInput(sess, userCmd) {
  const { text, unsupported } = await encodeGBK(userCmd);
  if (unsupported) {
    sess.buffer += '\r\n（命令包含 GBK 无法表示的字符，已阻止执行：' + unsupported + '）\r\n';
    return;
  }
  sess.buffer += userCmd + '\r\n';
  const mark = '__WSMARK' + (++sess.markSeq) + '__';
  sess.pendingMark = mark;
  // text 里的非 ASCII 码位即 GBK 原始字节，必须按 latin1 落成 Buffer，避免再被 UTF-8 编码
  const bytes = (s) => Buffer.from(s, 'latin1');
  if (sess.shell === 'powershell') {
    sess.proc.stdin.write(bytes(text + '\r\n'));
    sess.proc.stdin.write(bytes('Write-Output "' + mark + '$(Get-Location)~RC=$(if ($?) { 0 } else { 1 })"\r\n'));
  } else {
    sess.proc.stdin.write(bytes(text + '\r\n'));
    sess.proc.stdin.write(bytes(`echo ${mark}%CD%~RC=%ERRORLEVEL%\r\n`));
  }
  sess.lastActive = Date.now();
}

/** 从 buffer 中剥离全部标记行（cmd 锚定行首或 prompt 尾 >，ps 锚定行首），取编号最大者更新 cwd/rc。 */
function sweepTermMarks(sess) {
  const anchor = sess.shell === 'powershell' ? '(?:^|\\r?\\n)' : '(?:^|\\r?\\n|>)';
  const re = new RegExp(anchor + '__WSMARK(\\d+)__([^\\r\\n]*)\\r?\\n?', 'g');
  const hits = [];
  let m;
  while ((m = re.exec(sess.buffer)) !== null) {
    const lead = m[0].slice(0, m[0].indexOf('__WSMARK'));
    hits.push({ index: m.index, len: m[0].length, lead, seq: Number(m[1]), info: m[2] || '' });
  }
  if (!hits.length) return;
  // 从后往前删，避免索引位移
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i];
    sess.buffer = sess.buffer.slice(0, h.index) + h.lead + sess.buffer.slice(h.index + h.len);
  }
  // 编号最大（最近执行）的一条代表当前 cwd/rc
  let latest = hits[0];
  for (const h of hits) if (h.seq >= latest.seq) latest = h;
  const rcM = /~RC=(-?\d+)/.exec(latest.info);
  const cwd = latest.info.replace(/~RC=-?\d+$/, '').trim();
  if (cwd) sess.cwd = cwd;
  if (rcM) sess.rc = Number(rcM[1]);
  sess.pendingMark = null;
}

/* ---------------- 静态托管 ---------------- */

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return fail(res, 405, 'METHOD', '仅支持 GET');
  }
  const relUrl = pathname === '/' ? '/index.html' : pathname;
  if (relUrl.split('/').some((s) => s.startsWith('.'))) {
    return fail(res, 404, 'NOT_FOUND', '文件不存在');
  }
  let abs = path.normalize(path.join(PUBLIC, relUrl));
  if (!abs.startsWith(PUBLIC + path.sep)) return fail(res, 403, 'FORBIDDEN', '越界路径');
  try {
    const st = await fs.stat(abs);
    if (st.isDirectory()) abs = path.join(abs, 'index.html');
  } catch {
    return fail(res, 404, 'NOT_FOUND', '文件不存在');
  }
  let buf;
  try {
    buf = await fs.readFile(abs);
  } catch {
    return fail(res, 404, 'NOT_FOUND', '文件不存在');
  }
  const ext = path.extname(abs).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': buf.length,
    'cache-control': 'no-store',
  });
  if (req.method === 'HEAD') res.end();
  else res.end(buf);
}

/* ---------------- API ---------------- */

async function handleApi(req, res, url) {
  if (req.headers['x-studio'] !== '1') {
    return fail(res, 403, 'FORBIDDEN', '缺少 X-Studio 请求头');
  }
  const route = url.pathname.slice('/api/'.length);
  const method = req.method;

  if (route === 'ping' && method === 'GET') {
    return json(res, 200, { ok: true, version: VERSION, workspace: 'workspace' });
  }

  /* ---------- 工作区（多目录切换，存于 config/workspace.yml） ---------- */

  if (route === 'workspace' && method === 'GET') {
    const cfg = await loadWorkspaceCfg();
    return json(res, 200, { ok: true, current: cfg.current, workspaces: cfg.workspaces });
  }

  if (route === 'workspace/switch' && method === 'POST') {
    const body = await readBody(req);
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    if (!rel) return fail(res, 400, 'EMPTY', '路径为空');
    const abs = path.resolve(body.base ? path.join(body.base, rel) : rel);
    let st;
    try { st = await fs.stat(abs); } catch { return fail(res, 404, 'NOT_FOUND', '目录不存在：' + abs); }
    if (!st.isDirectory()) return fail(res, 400, 'NOT_DIR', '目标不是文件夹：' + abs);
    const cfg = await loadWorkspaceCfg();
    let hit = cfg.workspaces.find((x) => x.path === abs);
    if (!hit) {
      hit = { name: path.basename(abs) || abs, path: abs };
      cfg.workspaces.push(hit);
    }
    cfg.current = abs;
    WORKSPACE = abs;
    await saveWorkspaceCfg(cfg);
    log('workspace', '已切换工作区 → ' + abs + '（列表 ' + cfg.workspaces.length + ' 个）');
    return json(res, 200, { ok: true, current: cfg.current, workspaces: cfg.workspaces });
  }

  // 关闭工作区：仅从工作区列表移除（不动磁盘文件）；关闭的是当前工作区则自动切到剩余第一个；最后一个不可关
  if (route === 'workspace/close' && method === 'POST') {
    const body = await readBody(req);
    const rel = typeof body.path === 'string' ? body.path.trim() : '';
    const cfg = await loadWorkspaceCfg();
    const abs = rel ? path.resolve(rel) : (cfg.current || '');
    if (!abs) return fail(res, 400, 'EMPTY', '没有可关闭的工作区');
    const remain = cfg.workspaces.filter((x) => x.path !== abs);
    if (!remain.length) return fail(res, 400, 'LAST_WORKSPACE', '最后一个工作区无法关闭，请先添加其他工作区');
    cfg.workspaces = remain;
    let switched = false;
    if (cfg.current === abs) {
      cfg.current = remain[0].path;
      WORKSPACE = cfg.current;
      switched = true;
    }
    await saveWorkspaceCfg(cfg);
    log('workspace', '已关闭工作区 ' + abs + '（剩 ' + remain.length + ' 个，当前 ' + cfg.current + '）');
    return json(res, 200, { ok: true, current: cfg.current, workspaces: cfg.workspaces, closed: abs, switched });
  }

  // 原生文件夹选择器：弹 Windows 系统目录选择框（FolderBrowserDialog）。
  // 关键经验：①owner 窗体必须保持「可见」（移到屏幕外 -32000），隐藏的 owner 会让 ShowDialog
  // 失去置顶锚定；②后台进程弹窗受 Windows 前台锁限制——即使对话框 TopMost 也可能被其他置顶窗口
  // （如置顶播放器）挡住且拿不到焦点。故在模态循环里加「置顶泵」：Forms.Timer 每 400ms 用
  // AttachThreadInput + SetForegroundWindow 把对话框抢到前台，前 10 次后停止（用户之后切换
  // 窗口不被骚扰）。PS stderr / 退出码 / spawn 异常全部回传前端；取消 → cancelled:true。
  if (route === 'workspace/pick' && method === 'POST') {
    const csPump = `using System; using System.Runtime.InteropServices;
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
}`;
    const script = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'try {',
      '  Add-Type -AssemblyName System.Windows.Forms',
      "  Add-Type -TypeDefinition '" + csPump + "'",
      '  $owner = New-Object System.Windows.Forms.Form',
      '  $owner.TopMost = $true',
      '  $owner.ShowInTaskbar = $false',
      '  $owner.Size = New-Object System.Drawing.Size(1,1)',
      '  $owner.StartPosition = "Manual"',
      '  $owner.Location = New-Object System.Drawing.Point(-32000,-32000)',
      '  $owner.Show()',
      '  [System.Windows.Forms.Application]::DoEvents()',
      '  $dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      "  $dlg.Description = '选择 web-studio 的工作区文件夹'",
      '  $dlg.ShowNewFolderButton = $true',
      '  $global:pumpOwner = $owner',
      '  $global:pumpRounds = 0',
      '  $pump = New-Object System.Windows.Forms.Timer',
      '  $global:pumpTimer = $pump',
      '  $pump.Interval = 400',
      '  $pump.Add_Tick({',
      '    $global:pumpRounds++',
      '    $h = [Fgp]::FindOwnedDialog($global:pumpOwner.Handle)',
      '    if ($h -ne [IntPtr]::Zero) { [Fgp]::ForceToFront($h) | Out-Null }',
      '    if ($global:pumpRounds -ge 10) { $global:pumpTimer.Stop() }',
      '  })',
      '  $pump.Start()',
      '  [void]$dlg.ShowDialog($owner)',
      '  $pump.Stop()',
      '  $owner.Close()',
      "  Write-Output ('PICKPATH:' + $dlg.SelectedPath)",
      '} catch {',
      "  Write-Output ('PICKERROR:' + $_.Exception.Message)",
      '  exit 1',
      '}',
    ].join('\n');
    const picked = await new Promise((resolve) => {
      const p = spawn('powershell', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
      let out = '';
      let err = '';
      let done = false;
      const finish = (v, why) => { if (!done) { done = true; clearTimeout(timer); resolve({ v, why, err: err.trim() }); } };
      const timer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } finish(null, '已超时（120 秒）'); }, 120_000);
      p.stdout.on('data', (d) => { out += d.toString('utf8'); });
      p.stderr.on('data', (d) => { err += d.toString('utf8'); });
      p.on('error', (e) => finish(null, '启动 PowerShell 失败：' + e.message));
      p.on('close', (code) => {
        const line = out.trim().split(/\r?\n/).pop() || '';
        if (line.startsWith('PICKERROR:')) return finish(null, line.slice('PICKERROR:'.length));
        if (line.startsWith('PICKPATH:')) return finish(line.slice('PICKPATH:'.length).trim());
        finish(null, '退出码 ' + code);
      });
    });
    if (picked.v === null) {
      const why = picked.why || '未知原因';
      const stderrNote = picked.err ? ' | PowerShell stderr: ' + picked.err.slice(0, 300) : '';
      log('workspace-pick-err', '选择器无法打开：' + why + stderrNote);
      return fail(res, 502, 'PICK_FAIL', '文件夹选择器无法打开：' + why + stderrNote);
    }
    if (!picked.v) {
      return json(res, 200, { ok: true, cancelled: true });
    }
    log('workspace-pick', '选择文件夹：' + picked.v);
    return json(res, 200, { ok: true, path: picked.v });
  }

  /* ---------- 未保存内容缓存：切换/关闭工作区前把编辑器内容暂存到文件所在目录 ----------
     缓存文件 .<原名>.studio-unsaved 与原文件同目录；正常保存或用户丢弃修改时清除；
     打开文件时若存在则以其内容恢复（dirty 状态）。 */
  if (route === 'unsaved-cache' && method === 'GET') {
    const rel = url.searchParams.get('path') || '';
    const abs = rel ? resolveInWorkspace(rel) : null;
    if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    try {
      const st = await fs.stat(cachePathFor(abs));
      if (st.size > 16 * 1024 * 1024) return json(res, 200, { ok: true, exists: false });
      const content = await fs.readFile(cachePathFor(abs), 'utf8');
      return json(res, 200, { ok: true, exists: true, content });
    } catch {
      return json(res, 200, { ok: true, exists: false });
    }
  }
  if (route === 'unsaved-cache' && method === 'POST') {
    const body = await readBody(req);
    const abs = body.path ? resolveInWorkspace(body.path) : null;
    if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    const cPath = cachePathFor(abs);
    if (body.action === 'clear') {
      try { await fs.unlink(cPath); } catch { /* 无缓存即幂等成功 */ }
      return json(res, 200, { ok: true, cleared: true });
    }
    if (body.action === 'save') {
      const content = typeof body.content === 'string' ? body.content : '';
      try {
        await fs.writeFile(cPath, content, 'utf8');
        return json(res, 200, { ok: true, saved: true });
      } catch (e) {
        return fail(res, 500, 'IO', '缓存写入失败：' + (e.message || e));
      }
    }
    return fail(res, 400, 'BAD_ACTION', '未知操作');
  }

  /* ---------- 培训演示项目清单（工作区根 manifest.json，kind=training-demo 时前端进入培训模式） ---------- */

  if (route === 'manifest' && method === 'GET') {
    try {
      const abs = resolveInWorkspace('manifest.json');
      const st = abs ? await fs.stat(abs).catch(() => null) : null;
      if (!st || !st.isFile() || st.size > 256 * 1024) return json(res, 200, { ok: true, manifest: null });
      const raw = JSON.parse(await fs.readFile(abs, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.kind !== 'training-demo') {
        return json(res, 200, { ok: true, manifest: null, reason: 'manifest.json 存在但 kind 不是 training-demo，按普通工作区处理' });
      }
      return json(res, 200, { ok: true, manifest: raw, workspace: WORKSPACE });
    } catch (e) {
      return json(res, 200, { ok: true, manifest: null, reason: 'manifest.json 解析失败：' + (e && e.message ? e.message : e) + '（按普通工作区处理）' });
    }
  }

  if (route === 'tree' && method === 'GET') {
    // 可选 path 参数：只扫 workspace 内某个子目录（培训沙盒/代码库列表用）；返回的 path 仍相对 workspace
    const sub = url.searchParams.get('path') || '';
    let base = WORKSPACE;
    if (sub) {
      const abs = resolveInWorkspace(sub);
      if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
      try {
        if (!(await fs.stat(abs)).isDirectory()) return fail(res, 400, 'IS_DIR', '目标不是目录');
        base = abs;
      } catch {
        return fail(res, 404, 'NOT_FOUND', '目录不存在：' + sub);
      }
    }
    return json(res, 200, { ok: true, root: 'web-studio', tree: await walk(base) });
  }

  if (route === 'file' && method === 'GET') {
    const rel = url.searchParams.get('path') || '';
    const abs = resolveInWorkspace(rel);
    if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    try {
      const st = await fs.stat(abs);
      if (st.isDirectory()) return fail(res, 400, 'IS_DIR', '目标是目录');
      if (st.size > 2 * 1024 * 1024) return fail(res, 400, 'TOO_LARGE', '文件超过 2MB，请在系统编辑器打开');
      const content = await fs.readFile(abs, 'utf8');
      return json(res, 200, { ok: true, path: rel, content, size: st.size, mtime: st.mtime.toISOString() });
    } catch {
      return fail(res, 404, 'NOT_FOUND', '文件不存在');
    }
  }

  /* ---------- 统一文件读取：小文本全量 / 大文本分页 / 二进制 HEX 分页 ----------
     text/page 参数 offset = 字符偏移（大文本）；hex 模式 offset = 字节偏移。 */
  const READ_FULL_LIMIT = 2 * 1024 * 1024;  // ≤2MB 文本全量打开（可编辑）
  const READ_PAGE_CHARS = 4096;             // 大文本每页字符数
  const HEX_PAGE_BYTES = 2048;              // HEX 每页字节数 = 4096 个十六进制字符
  const HEX_LINE_BYTES = 32;                // 每行 32 字节 = 64 个十六进制字符
  const READ_TEXT_MAX = 64 * 1024 * 1024;   // 分页模式支持的最大文本

  if (route === 'read' && method === 'GET') {
    const rel = url.searchParams.get('path') || '';
    const abs = resolveInWorkspace(rel);
    if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    let st;
    try { st = await fs.stat(abs); } catch { return fail(res, 404, 'NOT_FOUND', '文件不存在'); }
    if (st.isDirectory()) return fail(res, 400, 'IS_DIR', '目标是目录');
    const fd = await fs.open(abs, 'r').catch(() => null);
    if (!fd) return fail(res, 500, 'IO', '打开文件失败');
    try {
      // 文本/二进制判定：前 8KB 无 NUL 且能按严格 UTF-8 解码（stream 模式避免头部边界截断误判）
      const headLen = Math.min(st.size, 8192);
      const head = Buffer.alloc(headLen);
      if (headLen > 0) await fd.read(head, 0, headLen, 0);
      let isText = !head.includes(0);
      if (isText && headLen > 0) {
        try { new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }); } catch { isText = false; }
      }

      if (isText && st.size <= READ_FULL_LIMIT) {
        const content = await fs.readFile(abs, 'utf8');
        return json(res, 200, { ok: true, mode: 'full', content, size: st.size, mtime: st.mtime.toISOString() });
      }

      if (isText) {
        if (st.size > READ_TEXT_MAX) return fail(res, 400, 'TOO_LARGE', '文本文件超过 64MB，无法分页显示');
        const total = await fs.readFile(abs, 'utf8');
        let charStart = Math.floor(Number(url.searchParams.get('offset')) || 0);
        charStart = Math.max(0, Math.min(charStart, total.length));
        const byteStart = Buffer.byteLength(total.slice(0, charStart), 'utf8');
        const chunkLen = Math.max(0, Math.min(17000, st.size - byteStart));
        const buf = Buffer.alloc(chunkLen);
        if (chunkLen > 0) await fd.read(buf, 0, chunkLen, byteStart);
        let decoded = new TextDecoder('utf-8').decode(buf); // 尾部被截断的多字节字符会显示为 U+FFFD
        if (chunkLen > 0 && byteStart + chunkLen < st.size) decoded = decoded.replace(/\uFFFD+$/, '');
        const content = decoded.slice(0, READ_PAGE_CHARS);
        return json(res, 200, {
          ok: true, mode: 'text-page', content, size: st.size,
          charStart, totalChars: total.length, pageChars: READ_PAGE_CHARS,
        });
      }

      // 二进制：HEX 分页（每行 64 个十六进制字符，右侧行号区显示字节地址）
      if (st.size > 0) {
        let off = Math.floor(Number(url.searchParams.get('offset')) || 0);
        off = Math.max(0, Math.min(off, st.size - 1));
        off -= off % HEX_PAGE_BYTES; // 对齐页边界
        const take = Math.min(HEX_PAGE_BYTES, st.size - off);
        const buf = Buffer.alloc(take);
        await fd.read(buf, 0, take, off);
        const lines = [];
        for (let i = 0; i < buf.length; i += HEX_LINE_BYTES) {
          const row = buf.subarray(i, i + HEX_LINE_BYTES).toString('hex').toUpperCase();
          let hex = '';
          for (let j = 0; j < row.length; j += 8) hex += (hex ? ' ' : '') + row.slice(j, j + 8);
          lines.push(hex);
        }
        return json(res, 200, {
          ok: true, mode: 'hex-page', content: lines.join('\n'), size: st.size,
          offset: off, pageBytes: HEX_PAGE_BYTES, lineBytes: HEX_LINE_BYTES,
        });
      }
      // 空的二进制文件
      return json(res, 200, { ok: true, mode: 'hex-page', content: '', size: 0, offset: 0, pageBytes: HEX_PAGE_BYTES, lineBytes: HEX_LINE_BYTES });
    } finally {
      await fd.close().catch(() => {});
    }
  }

  if (route === 'save' && method === 'POST') {
    const body = await readBody(req);
    const rel = body.path || '';
    const content = typeof body.content === 'string' ? body.content : '';
    const abs = resolveInWorkspace(rel);
    if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    if (!TEXT_EXT.test(abs)) return fail(res, 400, 'BAD_EXT', '该扩展名不在文本白名单内');
    try {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content, 'utf8');
      log('save', rel + ' (' + content.length + ' 字符)');
      return json(res, 200, { ok: true, path: rel, size: Buffer.byteLength(content) });
    } catch (e) {
      return fail(res, 500, 'IO', '写入失败：' + (e.message || e));
    }
  }

  if (route === 'create' && method === 'POST') {
    const body = await readBody(req);
    const rel = body.path || '';
    const kind = body.kind === 'dir' ? 'dir' : 'file';
    const abs = resolveInWorkspace(rel);
    if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    if (kind === 'file' && !TEXT_EXT.test(abs)) {
      return fail(res, 400, 'BAD_EXT', '仅支持创建文本类文件（代码/文档/配置）');
    }
    try {
      await fs.access(abs);
      return fail(res, 409, 'EXISTS', '同名条目已存在');
    } catch { /* 不存在，继续 */ }
    try {
      if (kind === 'dir') await fs.mkdir(abs, { recursive: true });
      else {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, '', 'utf8');
      }
      log('create', (kind === 'dir' ? '[dir] ' : '') + rel);
      return json(res, 200, { ok: true, path: rel, kind });
    } catch (e) {
      return fail(res, 500, 'IO', '创建失败：' + (e.message || e));
    }
  }

  if (route === 'rename' && method === 'POST') {
    const body = await readBody(req);
    const from = resolveInWorkspace(body.from || '');
    const to = resolveInWorkspace(body.to || '');
    if (!from || !to) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    try {
      await fs.access(to);
      return fail(res, 409, 'EXISTS', '目标已存在');
    } catch { /* 继续 */ }
    try {
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(from, to);
      // 未保存缓存跟着文件改名，避免遗留孤儿缓存
      try { await fs.rename(cachePathFor(from), cachePathFor(to)); } catch { /* 无缓存 */ }
      log('rename', body.from + ' → ' + body.to);
      return json(res, 200, { ok: true, from: body.from, to: body.to });
    } catch (e) {
      return fail(res, 500, 'IO', '重命名失败：' + (e.message || e));
    }
  }

  if (route === 'delete' && method === 'POST') {
    const body = await readBody(req);
    const rel = body.path || '';
    const abs = resolveInWorkspace(rel);
    if (!abs || path.resolve(abs) === path.resolve(WORKSPACE)) {
      return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    }
    let isDir = false;
    try {
      isDir = (await fs.stat(abs)).isDirectory();
    } catch {
      return fail(res, 404, 'NOT_FOUND', '条目不存在');
    }

    // 删除进回收站：Microsoft.VisualBasic.FileIO.SendToRecycleBin
    const psSafe = abs.replace(/'/g, "''");
    const cmd = 'Add-Type -AssemblyName Microsoft.VisualBasic; '
      + (isDir
        ? `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${psSafe}','OnlyErrorDialogs','SendToRecycleBin')`
        : `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${psSafe}','OnlyErrorDialogs','SendToRecycleBin')`);
    const ok = await new Promise((resolve) => {
      const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], { windowsHide: true });
      let err = '';
      p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', () => resolve(false));
      p.on('close', (code) => {
        if (code !== 0 && err) log('delete-ps-err', err.slice(0, 200));
        resolve(code === 0);
      });
    });
    if (!ok) return fail(res, 500, 'IO', '移入回收站失败（请检查回收站权限）');
    // 未保存缓存属临时文件：原文件删除后直接清掉（不走回收站）
    if (!isDir) {
      try { await fs.unlink(cachePathFor(abs)); } catch { /* 无缓存 */ }
    }
    log('delete', rel + '（已入回收站）');
    return json(res, 200, { ok: true, path: rel, recycled: true });
  }

  // 以文件夹打开：用系统资源管理器（Windows 资源管理器 / Finder / 文件管理器）打开 workspace 内的目录
  if (route === 'open' && method === 'POST') {
    const body = await readBody(req);
    const rel = body.path || '';
    const abs = resolveInWorkspace(rel);
    if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    try {
      if (!(await fs.stat(abs)).isDirectory()) return fail(res, 400, 'NOT_DIR', '仅支持以文件夹打开目录');
    } catch {
      return fail(res, 404, 'NOT_FOUND', '文件夹不存在');
    }
    const opener = process.platform === 'win32' ? 'explorer.exe' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
    try {
      const child = spawn(opener, [abs], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      log('open', rel + '（系统资源管理器已唤起）');
      return json(res, 200, { ok: true, path: rel, opener });
    } catch (e) {
      return fail(res, 500, 'IO', '打开失败：' + (e.message || e));
    }
  }

  /* ---------- LLM 对话（OpenAI 兼容协议，默认本机 Ollama） ---------- */

  if (route === 'llm' && method === 'GET') {
    const cfg = await loadLlmCfg();
    return json(res, 200, { ok: true, baseUrl: cfg.baseUrl, model: cfg.model, apiKeySet: !!cfg.apiKey, temperature: cfg.temperature });
  }

  if (route === 'llm' && method === 'POST') {
    const body = await readBody(req);
    const cfg = await loadLlmCfg();
    if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) cfg.baseUrl = body.baseUrl.trim().replace(/\/+$/, '');
    if (typeof body.model === 'string' && body.model.trim()) cfg.model = body.model.trim();
    if (typeof body.apiKey === 'string' && body.apiKey.length >= 0) cfg.apiKey = body.apiKey.trim();
    if (body.temperature !== undefined && Number.isFinite(Number(body.temperature))) cfg.temperature = Math.max(0, Math.min(2, Number(body.temperature)));
    await saveLlmCfg(cfg);
    log('llm-cfg', '已保存 LLM 配置：' + cfg.baseUrl + ' · ' + cfg.model);
    return json(res, 200, { ok: true, baseUrl: cfg.baseUrl, model: cfg.model, apiKeySet: !!cfg.apiKey });
  }

  if (route === 'llm/test' && method === 'POST') {
    const t0 = Date.now();
    try {
      const r = await callLlm([{ role: 'user', content: 'Reply with the single word: OK' }], { maxTokens: 16 });
      return json(res, 200, { ok: true, reply: (r || '').trim().slice(0, 60), ms: Date.now() - t0 });
    } catch (e) {
      return fail(res, 502, 'LLM_FAIL', 'LLM 调用失败：' + (e.message || e));
    }
  }

  // 列出可选模型：探测 baseUrl 同源的 ollama /api/tags（限本机地址），失败则返回空表+提示
  if (route === 'llm/models' && method === 'GET') {
    const cfg = await loadLlmCfg();
    // 仅对 Ollama 典型端点做 tags 探测（其他 OpenAI 兼容网关需要 key，由前端另行手填模型名）
    if (cfg.baseUrl.includes('11434')) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 4000);
        const r = await fetch('http://127.0.0.1:11434/api/tags', { signal: ctrl.signal });
        clearTimeout(t);
        const data = await r.json();
        const models = (data.models || []).map((m) => ({
          name: m.name,
          size: m.size,
          params: (m.details || {}).parameter_size || '',
          q: (m.details || {}).quantization_level || '',
        }));
        return json(res, 200, { ok: true, source: 'ollama', models, current: cfg.model });
      } catch (e) {
        return json(res, 200, { ok: true, source: 'ollama', models: [], current: cfg.model, error: 'Ollama 未响应：' + (e.message || e) });
      }
    }
    return json(res, 200, { ok: true, source: 'generic', models: [], current: cfg.model, error: '当前端点非本机 Ollama，请手填模型名（或切换 baseUrl 到 http://127.0.0.1:11434/v1）' });
  }

  /* ---------- 会话（分支对话树，存于 config/sessions/） ---------- */

  if (route === 'sessions' && method === 'GET') {
    const list = [];
    let files = [];
    try { files = await fs.readdir(SESSIONS_DIR); } catch { /* 空目录 */ }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const s = JSON.parse(await fs.readFile(path.join(SESSIONS_DIR, f), 'utf8'));
        list.push({ id: s.id, name: s.name, createdAt: s.createdAt, updatedAt: s.updatedAt, count: Object.keys(s.messages || {}).length });
      } catch { /* 跳过损坏文件 */ }
    }
    list.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    return json(res, 200, { ok: true, sessions: list });
  }

  if (route === 'sessions' && method === 'POST') {
    const body = await readBody(req);
    const s = newSession(typeof body.name === 'string' && body.name.trim() ? body.name.trim() : '新会话');
    await saveSession(s);
    log('session', '新建会话 ' + s.id + '「' + s.name + '」');
    return json(res, 200, { ok: true, session: s });
  }

  const sessMatch = /^sessions\/([A-Za-z0-9_-]+)(?:\/([a-z]+))?$/.exec(route);
  if (sessMatch) {
    const sid = sessMatch[1];
    const action = sessMatch[2] || (method === 'GET' ? 'get' : '');
    const file = path.join(SESSIONS_DIR, sid + '.json');

    if (action === 'get' && method === 'GET') {
      const s = await readSessionFile(file);
      if (!s) return fail(res, 404, 'NO_SESSION', '会话不存在');
      return json(res, 200, { ok: true, session: s });
    }

    if (action === 'rename' && method === 'POST') {
      const body = await readBody(req);
      const s = await readSessionFile(file);
      if (!s) return fail(res, 404, 'NO_SESSION', '会话不存在');
      const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : s.name;
      s.name = name;
      s.updatedAt = new Date().toISOString();
      await saveSession(s);
      return json(res, 200, { ok: true, session: s });
    }

    if (action === 'delete' && method === 'POST') {
      const s = await readSessionFile(file);
      if (!s) return fail(res, 404, 'NO_SESSION', '会话不存在');
      // 与其他删除一致：走 Windows 回收站
      const psSafe = file.replace(/'/g, "''");
      const cmd = "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('" + psSafe + "','OnlyErrorDialogs','SendToRecycleBin')";
      const ok = await new Promise((resolve) => {
        const p = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'Add-Type -AssemblyName Microsoft.VisualBasic; ' + cmd], { windowsHide: true });
        p.on('error', () => resolve(false));
        p.on('close', (code) => resolve(code === 0));
      });
      if (!ok) return fail(res, 500, 'IO', '移入回收站失败');
      log('session', '删除会话 ' + sid + '「' + s.name + '」（已入回收站）');
      return json(res, 200, { ok: true, recycled: true });
    }

    if (action === 'focus' && method === 'POST') {
      const body = await readBody(req);
      const s = await readSessionFile(file);
      if (!s) return fail(res, 404, 'NO_SESSION', '会话不存在');
      const nid = body.nodeId || '';
      if (nid && !s.messages[nid]) return fail(res, 404, 'NO_NODE', '节点不存在');
      s.activeLeaf = nid || s.activeLeaf;
      s.updatedAt = new Date().toISOString();
      await saveSession(s);
      return json(res, 200, { ok: true, session: s });
    }

    if (action === 'send' && method === 'POST') {
      const body = await readBody(req);
      const s = await readSessionFile(file);
      if (!s) return fail(res, 404, 'NO_SESSION', '会话不存在');
      const content = typeof body.content === 'string' ? body.content.trim().slice(0, 16000) : '';
      if (!content) return fail(res, 400, 'EMPTY', '消息内容为空');
      const parentId = body.parentId || null;
      if (parentId) {
        if (!s.messages[parentId]) return fail(res, 404, 'NO_PARENT', '分叉点不存在，请刷新会话');
        if (s.messages[parentId].role !== 'assistant') return fail(res, 400, 'BAD_PARENT', '分叉点须是一条 AI 回复（或空起点）');
      }
      // 构建 根→parent 路径 + 新消息 作为上下文；相邻同角色合并
      const chain = [];
      let cur = parentId;
      while (cur) {
        const n = s.messages[cur];
        if (!n) break;
        chain.unshift(n);
        cur = n.parentId;
      }
      const msgs = [];
      for (const n of chain.concat([{ role: 'user', content }])) {
        const last = msgs[msgs.length - 1];
        if (last && last.role === n.role) last.content += '\n\n' + n.content;
        else msgs.push({ role: n.role, content: n.content });
      }
      const now = new Date().toISOString();
      const uId = 'n' + (++s.seq);
      s.messages[uId] = { id: uId, parentId, role: 'user', content, createdAt: now, children: [] };
      if (parentId) s.messages[parentId].children.push(uId);
      // 调 LLM（可能几秒到几十秒）；失败则回滚 user 节点，直接重发即可
      let reply = '';
      let llmError = '';
      try {
        reply = await callLlm(msgs, {});
      } catch (e) {
        llmError = e.message || String(e);
      }
      if (llmError) {
        delete s.messages[uId];
        if (parentId) {
          const kids = s.messages[parentId].children;
          const i = kids.indexOf(uId);
          if (i >= 0) kids.splice(i, 1);
        }
        s.seq--; // 序号回退，避免空洞
        await saveSession(s);
        log('session-llm-err', s.id + '：' + llmError.slice(0, 200));
        return fail(res, 502, 'LLM_FAIL', 'LLM 调用失败：' + llmError + '（请检查 LLM 服务后重发）');
      }
      const aId = 'n' + (++s.seq);
      s.messages[aId] = { id: aId, parentId: uId, role: 'assistant', content: reply, createdAt: new Date().toISOString(), children: [] };
      s.messages[uId].children.push(aId);
      if (!s.rootId) s.rootId = uId;
      if (!s.name || /^新会话/.test(s.name)) {
        s.name = content.replace(/\s+/g, ' ').slice(0, 24) || s.name;
      }
      s.activeLeaf = aId;
      s.updatedAt = new Date().toISOString();
      await saveSession(s);
      log('session', s.id + ' 消息 ' + uId + '→' + aId + '（路径 ' + msgs.length + ' 条，回复 ' + reply.length + ' 字）');
      return json(res, 200, { ok: true, session: s });
    }
  }

  if (route === 'shortcuts' && method === 'GET') {
    let text = null;
    try { text = await fs.readFile(SHORTCUT_YML, 'utf8'); } catch { /* ignore */ }
    if (!text) {
      await ensureShortcutsFile();
      text = await fs.readFile(SHORTCUT_YML, 'utf8').catch(() => null);
    }
    const shortcuts = text ? parseShortcutsYml(text) : DEFAULT_SHORTCUTS;
    return json(res, 200, { ok: true, shortcuts, count: shortcuts.length, configPath: 'config/keyshortcut.yml' });
  }

  if (route === 'runtime' && method === 'GET') {
    const runtimes = await getRuntimes();
    return json(res, 200, {
      ok: true,
      runtimes,
      count: runtimes.length,
      scannedAt: runtimeScannedAt,
      configPath: 'config/runtime.yml',
    });
  }

  if (route === 'rescan' && method === 'POST') {
    const runtimes = await scanRuntimes();
    return json(res, 200, { ok: true, runtimes, count: runtimes.length, scannedAt: runtimeScannedAt, configPath: 'config/runtime.yml' });
  }

  if (route === 'run' && method === 'POST') {
    const body = await readBody(req);
    const rel = body.path || '';
    const rtName = body.runtime || '';
    const abs = resolveInWorkspace(rel);
    if (!abs) return fail(res, 400, 'BAD_PATH', '路径不在 workspace 内');
    if (!TEXT_EXT.test(abs)) return fail(res, 400, 'BAD_EXT', '仅支持运行文本类代码文件');
    try {
      const st = await fs.stat(abs);
      if (st.isDirectory()) return fail(res, 400, 'IS_DIR', '目标是目录');
    } catch {
      return fail(res, 404, 'NOT_FOUND', '文件不存在，请先保存');
    }

    const runtimes = await getRuntimes();
    const rt = runtimes.find((r) => r.name === rtName && r.path);
    if (!rt) return fail(res, 400, 'NO_RUNTIME', '未找到运行环境「' + rtName + '」，请重新扫描');
    const cwd = path.dirname(abs);

    const result = await serialRun(async () => {
      if (rt.kind === 'rustc') {
        // 两步：rustc 编译到 .temp/run/<ts>/，成功后运行产物，结束即清理
        const outDir = path.join(ROOT, '.temp', 'run', String(Date.now()));
        await fs.mkdir(outDir, { recursive: true });
        const stem = path.basename(abs).replace(/\.rs$/i, '');
        const exe = path.join(outDir, stem + '.exe');
        const comp = await execOnce({ cmd: rt.path, args: [abs, '-o', exe], cwd: outDir, timeout: 120_000 });
        if (comp.exitCode !== 0) {
          await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
          return { ran: false, command: 'rustc ' + rel + '（编译失败）', compile: comp, exitCode: comp.exitCode, stdout: comp.stdout, stderr: comp.stderr, ms: comp.ms, timedOut: comp.timedOut, truncated: comp.truncated };
        }
        const run = await execOnce({ cmd: exe, args: [], cwd, timeout: 60_000 });
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
        return { ran: true, command: 'rustc ' + rel + ' && ' + stem + '.exe', compile: comp, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, ms: comp.ms + run.ms, timedOut: run.timedOut, truncated: comp.truncated || run.truncated };
      }
      if (rt.kind === 'cc') {
        // gcc / g++：编译到 .temp/run/<ts>/，成功后运行产物，结束即清理；-f*.charset 保证 UTF-8 全链路不乱码
        const outDir = path.join(ROOT, '.temp', 'run', String(Date.now()));
        await fs.mkdir(outDir, { recursive: true });
        const stem = path.basename(abs).replace(/\.[^.]+$/, '');
        const exe = path.join(outDir, stem + '.exe');
        const comp = await execOnce({ cmd: rt.path, args: ['-finput-charset=UTF-8', '-fexec-charset=UTF-8', abs, '-o', exe], cwd: outDir, timeout: 120_000 });
        if (comp.exitCode !== 0) {
          await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
          return { ran: false, command: rt.name + ' ' + rel + '（编译失败）', compile: comp, exitCode: comp.exitCode, stdout: comp.stdout, stderr: comp.stderr, ms: comp.ms, timedOut: comp.timedOut, truncated: comp.truncated };
        }
        const run = await execOnce({ cmd: exe, args: [], cwd, timeout: 60_000 });
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
        return { ran: true, command: rt.name + ' ' + rel + ' && ' + stem + '.exe', compile: comp, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, ms: comp.ms + run.ms, timedOut: run.timedOut, truncated: comp.truncated || run.truncated };
      }
      if (rt.kind === 'java') {
        // javac 编译到 .temp/run/<ts>/，java 运行主类（主类名 = 源文件名）；UTF-8 全链路，错误信息切英文避免 GBK 乱码
        const outDir = path.join(ROOT, '.temp', 'run', String(Date.now()));
        await fs.mkdir(outDir, { recursive: true });
        const cls = path.basename(abs).replace(/\.java$/i, '');
        const javacPath = path.join(path.dirname(rt.path), process.platform === 'win32' ? 'javac.exe' : 'javac');
        const comp = await execOnce({ cmd: javacPath, args: ['-encoding', 'UTF-8', '-J-Duser.language=en', '-J-Duser.country=US', '-d', outDir, abs], cwd, timeout: 120_000 });
        if (comp.exitCode !== 0) {
          await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
          return { ran: false, command: 'javac ' + rel + '（编译失败）', compile: comp, exitCode: comp.exitCode, stdout: comp.stdout, stderr: comp.stderr, ms: comp.ms, timedOut: comp.timedOut, truncated: comp.truncated };
        }
        const run = await execOnce({ cmd: rt.path, args: ['-Dfile.encoding=UTF-8', '-cp', outDir, cls], cwd, timeout: 60_000 });
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
        return { ran: true, command: 'javac ' + rel + ' && java ' + cls, compile: comp, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, ms: comp.ms + run.ms, timedOut: run.timedOut, truncated: comp.truncated || run.truncated };
      }
      if (rt.kind === 'zigcc') {
        // Zig 交叉编译为 Linux x86_64 静态 ELF（musl），产物落在源文件同目录，Windows 上不运行
        const isCpp = /\.(cpp|cc|cxx)$/i.test(abs);
        const stem = path.basename(abs).replace(/\.[^.]+$/, '');
        const out = path.join(path.dirname(abs), stem + '-linux-x64.out');
        const relOut = path.relative(WORKSPACE, out).split(path.sep).join('/');
        const comp = await execOnce({ cmd: rt.path, args: [isCpp ? 'c++' : 'cc', '-target', 'x86_64-linux-musl', abs, '-o', out], cwd, timeout: 120_000 });
        if (comp.exitCode !== 0) {
          return { ran: false, command: 'zig ' + (isCpp ? 'c++' : 'cc') + ' -target x86_64-linux-musl ' + rel + '（交叉编译失败）', compile: comp, exitCode: comp.exitCode, stdout: comp.stdout, stderr: comp.stderr, ms: comp.ms, timedOut: comp.timedOut, truncated: comp.truncated };
        }
        const note = 'Linux x86_64 静态 ELF 编译成功，产物：' + relOut + '（可直接拷贝到任意 Linux x86_64 运行）';
        return { ran: true, command: 'zig ' + (isCpp ? 'c++' : 'cc') + ' -target x86_64-linux-musl ' + rel + ' -o ' + relOut, compile: comp, exitCode: 0, stdout: (comp.stdout ? comp.stdout + '\n' : '') + note, stderr: comp.stderr, ms: comp.ms, timedOut: comp.timedOut, truncated: comp.truncated };
      }
      const args = [...(rt.runArgs || []), abs];
      const command = [rt.name, ...(rt.runArgs || []), rel].join(' ');
      const run = await execOnce({ cmd: rt.path, args, cwd, timeout: 60_000 });
      return { ran: true, command, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, ms: run.ms, timedOut: run.timedOut, truncated: run.truncated };
    });

    log('run', rel + ' @ ' + rtName + ' → exit=' + result.exitCode + ' ' + result.ms + 'ms');
    return json(res, 200, Object.assign({ ok: true, path: rel, runtime: rt.name }, result));
  }

  if (route === 'term' && method === 'POST') {
    // /api/term/start | input | output | kill 通过 action 区分
    const body = await readBody(req);
    const action = body.action || '';

    if (action === 'list') {
      // 页面刷新后恢复：前端把会话列表拉回 UI，避免服务端会话泄漏战上限；带 origin 供前端分流找回
      const list = [...termSessions.values()].map((s) => ({ sid: s.sid, shell: s.shell, exited: !!s.exited, rc: s.rc, cwd: s.cwd, origin: s.origin || 'term' }));
      return json(res, 200, { ok: true, sessions: list });
    }

    if (action === 'start') {
      // 先自动回收已退出的会话（页面刷新后前端丢失 sid 的僵尸不会占名额）
      for (const s of [...termSessions.values()]) if (s.exited) killTermSession(s);
      if (termSessions.size >= TERM_MAX_SESSIONS) {
        return fail(res, 400, 'TOO_MANY', '终端会话已达上限（' + TERM_MAX_SESSIONS + '），请先关闭一个（刷新页面可自动找回旧会话）');
      }
      const shell = body.shell === 'powershell' ? 'powershell' : 'cmd';
      // 可选 cwd：workspace 内子目录（培训沙盒 shell 直接落在沙盒目录）；非法/不存在则回退工作区根
      let cwdAbs = WORKSPACE;
      let cwdRel = '';
      if (typeof body.cwd === 'string' && body.cwd.trim()) {
        const sub = resolveInWorkspace(body.cwd.trim());
        if (sub) {
          try {
            if ((await fs.stat(sub)).isDirectory()) { cwdAbs = sub; cwdRel = body.cwd.trim(); }
          } catch { /* 回退 workspace 根 */ }
        }
      }
      const sess = startTermSession(shell, cwdAbs, body.origin);
      return json(res, 200, { ok: true, sid: sess.sid, shell: sess.shell, cwd: cwdRel, origin: sess.origin });
    }

    if (action === 'input') {
      const sess = termSessions.get(body.sid || '');
      if (!sess) return fail(res, 404, 'NO_SESSION', '会话不存在或已关闭');
      if (sess.exited) return fail(res, 400, 'EXITED', '进程已退出，请新建会话');
      const userCmd = String(body.cmd || '');
      if (userCmd.length > 8000) return fail(res, 400, 'TOO_LONG', '命令过长');
      await writeTermInput(sess, userCmd);
      return json(res, 200, { ok: true });
    }

    if (action === 'output') {
      const sess = termSessions.get(body.sid || '');
      if (!sess) return fail(res, 404, 'NO_SESSION', '会话不存在或已关闭');
      sweepTermMarks(sess);
      const offset = Number(body.offset || 0);
      if (!Number.isInteger(offset) || offset < 0 || offset > sess.buffer.length) {
        return json(res, 200, { ok: true, sid: sess.sid, data: '', next: sess.buffer.length, cwd: sess.cwd, rc: sess.rc, exited: !!sess.exited });
      }
      const data = sess.buffer.slice(offset);
      trimTermBuffer(sess);
      // powershell 无 TTY 会回显注入的标记命令，把这类回显行从展示流中滤掉
      const display = sess.shell === 'powershell'
        ? data.replace(/PS [^\r\n]*Write-Output "__WSMARK[^\r\n]*\r?\n?/g, '')
        : data;
      return json(res, 200, { ok: true, sid: sess.sid, data: display, next: sess.buffer.length, cwd: sess.cwd, rc: sess.rc, exited: !!sess.exited });
    }

    if (action === 'kill') {
      const sess = termSessions.get(body.sid || '');
      if (!sess) return json(res, 200, { ok: true });
      killTermSession(sess);
      return json(res, 200, { ok: true });
    }

    return fail(res, 400, 'BAD_ACTION', '未知终端操作');
  }

  if (route === 'shutdown' && method === 'POST') {
    json(res, 200, { ok: true, note: '服务即将停止' });
    setTimeout(() => process.exit(0), 120);
    return;
  }

  return fail(res, 404, 'NOT_FOUND', '未知接口');
}

/* ---------------- 服务入口 ---------------- */

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || HOST}`);
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return await serveStatic(req, res, pathname);
  } catch (e) {
    if (!res.headersSent) fail(res, 500, 'INTERNAL', String(e && e.message ? e.message : e));
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  web-studio 已启动（本地工作台）');
  console.log(`  界面地址： http://${HOST}:${PORT}/`);
  console.log(`  工作目录： ${WORKSPACE}`);
  console.log(`  停止服务： 状态栏右下「停止」，或运行 web-studio\\stop.cmd`);
  console.log('');
  // 启动时应用 config/workspace.yml 里的当前工作区
  applyWorkspaceAtBoot().catch((e) => log('workspace-err', String(e && e.message ? e.message : e)));
  // 启动时按 PATH 扫描本机运行环境，结果写入 config/runtime.yml
  scanRuntimes().catch((e) => log('runtime-scan-err', String(e && e.message ? e.message : e)));
  // 启动时确保快捷键列表存在
  ensureShortcutsFile().catch((e) => log('shortcuts-yml-err', String(e && e.message ? e.message : e)));
  // 首次启动生成 LLM 配置与会话目录（对话视图用）
  (async () => {
    const cfg = await loadLlmCfg();
    try { await fs.access(LLM_YML); } catch { await saveLlmCfg(cfg); log('llm-yml', '已生成 config/llm.yml（默认指向本机 Ollama）'); }
    try { await fs.mkdir(SESSIONS_DIR, { recursive: true }); } catch { /* ignore */ }
  })().catch((e) => log('llm-init-err', String(e && e.message ? e.message : e)));
});
