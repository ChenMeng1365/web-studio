/* web-studio · 前端逻辑（零依赖） */

(() => {
  'use strict';

  const API = { 'x-studio': '1' };
  const LS_KEYS = { openTabs: 'studio-open-tabs', activeTab: 'studio-active-tab', treeOpen: 'studio-tree-open', sideView: 'studio-side-view', panelOpen: 'studio-panel-open' };

  const state = {
    tree: [],
    treeOpen: {},          // 展开的目录 path → true
    tabs: [],              // {path, name, content, original, dirty, slice?}
    active: '',            // 当前激活 tab 的 path
    view: 'explorer',
    serviceOk: false,
    fileCount: 0,
    runtimes: [],
    ws: { current: '', workspaces: [] },  // 当前工作区 + 列表（config/workspace.yml）
    dock: {},              // 页面 → 所在区域（main/left/right/bottom）
    zoneActive: { left: 'explorer', right: 'outline', bottom: 'output', main: '', tabsHostInner: '' },
    mainMode: 'file',      // 主区显示文件编辑器还是页面
    manifest: null,        // 培训演示项目清单（工作区根 manifest.json，kind=training-demo）
    chapter: '',           // 当前章节 id（培训模式）
    git: { info: null, changes: {}, dirStatus: {}, loaded: false, log: [], logSkip: 0, logHasMore: false, logLoading: false },
  };

  const $ = (id) => document.getElementById(id);
  const editor = $('editor');
  const gutter = $('gutter');

  /* ---------------- 基础 ---------------- */

  async function api(route, options) {
    const opt = Object.assign({ method: 'GET' }, options);
    opt.headers = Object.assign({}, API, opt.body ? { 'content-type': 'application/json' } : {}, opt.headers);
    const res = await fetch('/api/' + route, opt);
    let data;
    try { data = await res.json(); } catch { throw new Error('服务响应异常（HTTP ' + res.status + '）'); }
    if (!res.ok || data.ok === false) throw new Error(data.message || ('HTTP ' + res.status));
    return data;
  }

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.add('hidden'), 2200);
  }

  function log(line, isError) {
    const box = $('output-log');
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const row = document.createElement('div');
    const tag = document.createElement('span');
    tag.className = 't';
    tag.textContent = '[' + time + '] ';
    row.appendChild(tag);
    if (isError) {
      const e = document.createElement('span');
      e.className = 'e';
      e.textContent = line;
      row.appendChild(e);
    } else {
      row.appendChild(document.createTextNode(line));
    }
    box.appendChild(row);
    box.parentElement.scrollTop = box.parentElement.scrollHeight;
  }

  function extOf(name) { const m = /\.([^.]+)$/i.exec(name); return m ? m[1].toLowerCase() : ''; }
  function langOf(name) {
    const e = extOf(name);
    const map = { js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', json: 'JSON', html: 'HTML', htm: 'HTML', css: 'CSS', md: 'Markdown', rb: 'Ruby', py: 'Python', rs: 'Rust', go: 'Go', java: 'Java', c: 'C', h: 'C/C++', cpp: 'C++', hpp: 'C++', cc: 'C++', cxx: 'C++', erl: 'Erlang', hrl: 'Erlang', lua: 'Lua', sol: 'Solidity', sh: 'Shell', bash: 'Shell', cmd: '批处理', bat: '批处理', ps1: 'PowerShell', yml: 'YAML', yaml: 'YAML', toml: 'TOML', ini: 'INI', sql: 'SQL', pl: 'Perl', pm: 'Perl', php: 'PHP', env: '环境变量', log: '日志', txt: '纯文本' };
    return map[e] || '纯文本';
  }

  /** 文本文件编码标签（非 UTF-8 时在状态栏追加显示，便于确认回存编码）。 */
  const ENC_LABEL = { 'utf8-bom': 'UTF-8 BOM', utf16le: 'UTF-16 LE', utf16be: 'UTF-16 BE', gbk: 'GBK', latin1: 'Latin-1' };
  function encSuffix(t) {
    const l = t && t.encoding && ENC_LABEL[t.encoding];
    return l ? ' · ' + l : '';
  }

  /* ---------------- 树 ---------------- */

  /** 懒加载树：已加载条目计数（含目录）。 */
  function countLoaded(nodes) {
    let n = 0;
    (nodes || []).forEach((x) => { n++; if (x.dir && x.children) n += countLoaded(x.children); });
    return n;
  }

  /* ---------------- Git 异动配色 ---------------- */

  const GIT_LABEL = { added: '新增', modified: '修改', deleted: '删除', renamed: '重命名', unmerged: '冲突' };
  const GIT_LETTER = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', unmerged: 'U' };
  const GIT_RANK = { deleted: 3, unmerged: 2, modified: 2, renamed: 2, added: 1 };

  /** 文件夹聚合色：后代任一变更 → 按 删除>修改/冲突>新增 优先级。 */
  function computeDirStatus(changes) {
    const dirs = {};
    for (const p in changes) {
      const s = changes[p];
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join('/');
        if ((GIT_RANK[s] || 0) > (GIT_RANK[dirs[d]] || 0)) dirs[d] = s;
      }
    }
    return dirs;
  }

  function renderTree() {
    const box = $('tree');
    const sc = box.scrollTop;
    box.textContent = '';
    buildNodes(box, state.tree, true, '');
    $('st-filecount').textContent = state.fileCount + ' 项已加载';
    box.scrollTop = sc;
  }

  const dirLoading = new Set();
  /** 懒加载：展开目录时拉取下一层（不展开不加载）。 */
  async function loadDir(item) {
    if (!item || item.children || dirLoading.has(item.path)) return;
    dirLoading.add(item.path);
    try {
      const data = await api('tree?path=' + encodeURIComponent(item.path));
      item.children = data.tree;
      state.fileCount = countLoaded(state.tree);
      renderTree();
    } catch (e) {
      log('加载目录失败 ' + item.path + '：' + e.message, true);
    } finally {
      dirLoading.delete(item.path);
    }
  }

  function buildNodes(box, nodes, root, parentPath) {
    const wrap = document.createElement('div');
    wrap.className = 'children';
    const list = (nodes || []).slice();
    // 注入 git 已删除文件（磁盘上不存在，按 git 记录显示：红色 + 删除线）
    if (typeof parentPath === 'string' && state.git.loaded) {
      for (const p in state.git.changes) {
        if (state.git.changes[p] !== 'deleted') continue;
        const par = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
        if (par === parentPath && !list.some((x) => x.path === p)) {
          list.push({ name: p.split('/').pop(), path: p, dir: false, deleted: true, size: 0 });
        }
      }
      list.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    }
    list.forEach((item) => {
      const node = document.createElement('div');
      node.className = 'node' + (item.dir ? '' : ' file') + (state.treeOpen[item.path] && item.dir ? '' : ' closed');
      const row = document.createElement('div');
      row.className = 'row ' + (item.dir ? 'dir' : 'file');
      if (item.path === state.active) row.classList.add('active');
      const gst = item.deleted ? 'deleted' : (item.dir ? (state.git.dirStatus[item.path] || '') : (state.git.changes[item.path] || ''));

      const chev = document.createElement('span');
      chev.className = 'chevron';
      chev.textContent = '▾';
      const icon = document.createElement('span');
      icon.className = 'ficon';
      icon.textContent = item.dir ? '▤' : '◇';
      const name = document.createElement('span');
      name.className = 'fname' + (gst ? ' git-' + gst : '');
      name.textContent = item.name;
      if (gst) row.title = (GIT_LABEL[gst] || gst) + '：' + item.path;
      row.append(chev, icon, name);

      if (item.dir) {
        row.addEventListener('click', () => {
          const willOpen = node.classList.contains('closed');
          node.classList.toggle('closed');
          if (willOpen) {
            state.treeOpen[item.path] = true;
            if (!item.children && item.hasChildren !== false) loadDir(item);
          } else delete state.treeOpen[item.path];
          saveLs(wsKey(LS_KEYS.treeOpen), state.treeOpen);
        });
      } else {
        row.addEventListener('click', () => (item.deleted ? openGitDeleted(item.path) : openFile(item.path)));
      }
      row.addEventListener('contextmenu', (ev) => {
        ev.preventDefault();
        showCtxMenu(ev, item);
      });
      row.addEventListener('dragover', (ev) => { ev.preventDefault(); row.classList.add('drop-target'); });
      row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
      row.addEventListener('drop', (ev) => {
        ev.preventDefault();
        row.classList.remove('drop-target');
        const from = ev.dataTransfer.getData('text/studio-path');
        if (!from || !item.dir) return;
        if (from === item.path) return;
        renamePath(from, item.path + '/' + from.split('/').pop());
      });
      row.addEventListener('dragstart', (ev) => {
        ev.dataTransfer.setData('text/studio-path', item.path);
        ev.dataTransfer.effectAllowed = 'move';
      });
      row.setAttribute('draggable', 'true');
      row.dataset.path = item.path;   // markTreeActive 高亮 / Delete 键判定依赖此属性

      node.appendChild(row);
      if (item.dir) {
        if (item.children) buildNodes(node, item.children, false, item.path);
        else if (state.treeOpen[item.path] && item.hasChildren !== false) {
          const tip = document.createElement('div');
          tip.className = 'tree-loading';
          tip.textContent = '加载中…';
          node.appendChild(tip);
          loadDir(item);
        }
      }
      wrap.appendChild(node);
    });
    box.appendChild(wrap);
    if (root && !list.length) {
      const empty = document.createElement('div');
      empty.className = 'side-info';
      empty.textContent = '（工作区为空，点 ⊞ 新建文件）';
      box.appendChild(empty);
    }
  }

  /** 恢复已展开目录的懒加载链（刷新 / 切工作区后）。 */
  async function restoreExpanded(nodes) {
    for (const n of nodes || []) {
      if (n.dir && state.treeOpen[n.path] && !n.children) {
        try {
          const d = await api('tree?path=' + encodeURIComponent(n.path));
          n.children = d.tree;
          await restoreExpanded(n.children);
        } catch { /* 目录可能已不存在 */ }
      }
    }
  }

  async function refreshTree(keepScroll) {
    const box = $('tree');
    const sc = keepScroll ? box.scrollTop : 0;
    const data = await api('tree');
    state.tree = data.tree;
    await restoreExpanded(state.tree);
    state.fileCount = countLoaded(state.tree);
    renderTree();
    box.scrollTop = sc;
    if (state.manifest) { renderSandboxFiles(); renderCourseLib(); }
    return data;
  }

  /* ---------------- 标签页与编辑器 ---------------- */

  function tabOf(path) { return state.tabs.find((t) => t.path === path); }

  function renderTabs() {
    const tabsEl = $('tabs');
    tabsEl.textContent = '';
    state.tabs.forEach((t) => {
      const el = document.createElement('div');
      const fileActive = t.path === state.active && state.mainMode === 'file';
      el.className = 'tab' + (fileActive ? ' active' : '') + (t.dirty ? ' dirty' : '') + ((t.extChanged || t.extDeleted) ? ' ext-changed' : '');
      if (t.extDeleted) el.title = t.name + ' 已在外部被删除（本窗口内容仍保留，保存将重新创建）';
      else if (t.extChanged) el.title = t.name + ' 已在外部刷新；本窗口有未保存修改，未自动刷新';
      if (t.image) el.dataset.kind = 'image';
      else if (t.ext) el.dataset.kind = t.ext.kind || 'ext';
      else if (t.card) el.dataset.kind = 'card';
      const dot = document.createElement('span');
      dot.className = 'dirty-dot';
      dot.title = '未保存';
      const name = document.createElement('span');
      name.className = 'tname';
      name.textContent = t.name;
      const close = document.createElement('span');
      close.className = 'close-x';
      close.textContent = '×';
      close.title = '关闭（未保存则提示）';
      el.append(dot, name, close);
      el.addEventListener('click', (ev) => {
        if (ev.target === close) { closeTab(t.path); return; }
        activateTab(t.path);
      });
      el.addEventListener('auxclick', (ev) => { if (ev.button === 1) closeTab(t.path); });
      tabsEl.appendChild(el);
    });
    // 主区页面 tab（与文件 tab 混排）
    zonePages('main').forEach((id) => {
      const el = document.createElement('div');
      el.className = 'tab' + (state.mainMode === 'page' && state.zoneActive.main === id ? ' active' : '');
      el.setAttribute('data-page', id);
      const name = document.createElement('span');
      name.className = 'tname';
      name.textContent = PAGES[id].title;
      const close = document.createElement('span');
      close.className = 'close-x';
      close.textContent = '×';
      close.title = '返回默认位置（' + ZONE_LABELS[PAGES[id].native] + '）';
      el.append(name, close);
      el.addEventListener('click', (ev) => {
        if (ev.target === close) { dockPage(id, PAGES[id].native); return; }
        showMainPage(id);
      });
      tabsEl.appendChild(el);
    });
    const has = state.tabs.length > 0;
    $('tabbar').style.display = has || zonePages('main').length ? '' : 'none';
    $('breadcrumb').style.display = (has && state.mainMode === 'file') ? '' : 'none';
    const pageTitle = state.mainMode === 'page' && state.zoneActive.main
      ? PAGES[state.zoneActive.main].title + ' — web-studio — 工作台'
      : (state.active && state.mainMode === 'file' ? state.active.split('/').pop() + ' — web-studio — 工作台' : 'web-studio — 工作台');
    $('title-text').textContent = pageTitle;
    // 激活标签变化时滚入可视区（手动浏览其他标签时不打扰）；翻页按钮按溢出情况显隐
    const actKey = state.active + ':' + state.mainMode + ':' + state.zoneActive.main;
    if (tabsEl._actKey !== actKey) {
      tabsEl._actKey = actKey;
      const act = tabsEl.querySelector('.tab.active');
      if (act) {
        const l = act.offsetLeft, r = l + act.offsetWidth;
        if (l < tabsEl.scrollLeft) tabsEl.scrollLeft = l;
        else if (r > tabsEl.scrollLeft + tabsEl.clientWidth) tabsEl.scrollLeft = r - tabsEl.clientWidth;
      }
    }
    updateTabsNav();
    renderExtBanner();
  }

  /** 标签栏左右翻页按钮：仅在标签溢出时显示，到尽头置灰。 */
  function updateTabsNav() {
    const el = $('tabs');
    const over = el.scrollWidth > el.clientWidth + 1;
    const prev = $('tabs-prev'), next = $('tabs-next');
    prev.classList.toggle('hidden', !over);
    next.classList.toggle('hidden', !over);
    if (over) {
      prev.disabled = el.scrollLeft <= 0;
      next.disabled = el.scrollLeft >= el.scrollWidth - el.clientWidth - 1;
    }
  }

  function renderBreadcrumb(path) {
    const bc = $('breadcrumb');
    bc.textContent = '';
    const dt = tabOf(path);
    if (dt && dt.dropped) {
      const c = document.createElement('span');
      c.className = 'crumb-cur';
      c.textContent = dt.name + '（拖放打开）';
      bc.appendChild(c);
      appendWrapToggle(bc, dt);
      return;
    }
    const parts = path.split('/');
    parts.forEach((p, i) => {
      if (i) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '›';
        bc.appendChild(sep);
      }
      const c = document.createElement('span');
      c.className = i === parts.length - 1 ? 'crumb-cur' : '';
      c.textContent = p;
      bc.appendChild(c);
    });
    appendWrapToggle(bc, dt);
  }

  /** 面包屑行右侧的“自动换行”开关（仅文本编辑标签可用）。 */
  function appendWrapToggle(bc, dt) {
    const b = document.createElement('button');
    b.type = 'button';
    b.id = 'wrap-toggle';
    b.className = 'icon-btn txt wrap-toggle' + (dt && dt.wrap ? ' on' : '');
    b.title = '自动换行：超出主视图宽度的文字折到下一行（行号不计折叠行）';
    b.textContent = '自动换行';
    if (!dt || dt.image || dt.ext || dt.card || dt.slice) b.classList.add('hidden');
    b.addEventListener('click', toggleWrap);
    bc.appendChild(b);
  }

  function renderGutter() {
    const t = tabOf(state.active);
    const lines = editor.value.split('\n').length;
    const diff = t && t.diff && !t.diff.binary ? t.diff : null;
    // 行号列宽度自适应：标记列固定 18px + 数字位数×9px + 右侧留白；位数增多时扩宽整栏，不与标记重叠
    const digits = String(lines).length;
    gutter.style.width = Math.max(56, 18 + Math.max(2, digits) * 9 + 12) + 'px';
    const wrapOn = !!(t && t.wrap);
    const key = lines + ':txt:' + (diff ? diff._v : 'nd') + ':' + (wrapOn ? 'w' + wrapVersion : 'nw');
    if (gutter._key === key) return;
    gutter._key = key;
    const frag = document.createDocumentFragment();
    const errs = (t && t.errMarks) || null;   // 行号 → 'err'|'warn'（错误/警告标记）
    const bps = (t && t.bpMarks) || null;     // Set<行号>（断点标记）
    const execLine = t && typeof t.execLine === 'number' ? t.execLine : -1; // 单步执行当前行
    for (let i = 0; i < lines; i++) {
      const d = document.createElement('div');
      d.className = 'gl';
      // 自动换行：行高 = 该逻辑行折行后的视觉高度（行号不计折叠行），行号对齐首行
      if (wrapOn && wrapHeights && wrapHeights[i]) { d.style.height = wrapHeights[i] + 'px'; d.style.alignItems = 'flex-start'; }
      // 标记列：断点 > 单步执行 > 错误/警告 > GIT 差异，与行号列完全分离
      const slot = document.createElement('span');
      slot.className = 'gms';
      const mk = diff && diff.markers ? diff.markers[i] : null;
      if (bps && bps.has(i)) {
        const g = document.createElement('span');
        g.className = 'gm bp'; g.textContent = '●'; g.title = '断点';
        slot.appendChild(g);
      } else if (i === execLine) {
        const g = document.createElement('span');
        g.className = 'gm exec'; g.textContent = '▶'; g.title = '单步执行当前行';
        slot.appendChild(g);
      } else if (errs && errs[i]) {
        const g = document.createElement('span');
        g.className = 'gm ' + (errs[i] === 'warn' ? 'warn' : 'err');
        g.textContent = '●'; g.title = errs[i] === 'warn' ? '警告' : '错误';
        slot.appendChild(g);
      } else if (mk) {
        const ty = mk.types.del ? 'del' : mk.types.mod ? 'mod' : 'add';
        const g = document.createElement('span');
        g.className = 'gm ' + ty;
        g.textContent = ty === 'del' ? '−' : ty === 'mod' ? '~' : '+';
        g.title = '点击查看原版本 / 新版本对比';
        g.addEventListener('click', (ev) => { ev.stopPropagation(); openDiffModal(t, (mk.hunks && mk.hunks[0]) || 0); });
        slot.appendChild(g);
      }
      const num = document.createElement('span');
      num.className = 'gln';
      num.textContent = i + 1;
      d.append(slot, num);
      frag.appendChild(d);
    }
    gutter.textContent = '';
    gutter.appendChild(frag);
  }

  function updateCursor() {
    const pos = editor.selectionStart;
    const before = editor.value.slice(0, pos);
    const line = before.split('\n').length;
    const col = pos - before.lastIndexOf('\n');
    $('st-cursor').textContent = '行 ' + line + '，列 ' + col;
  }

  function showEditor(show) {
    $('editor-wrap').classList.toggle('hidden', !show);
    $('editor-empty').classList.toggle('hidden', show);
  }

  function formatBytes(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(1) + 'MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + 'KB';
    return n + 'B';
  }

  /* ---------------- 未保存内容缓存（切换/关闭工作区时暂存到文件所在目录） ---------------- */

  async function loadUnsavedCache(relPath, abs) {
    try { return await api('unsaved-cache?path=' + encodeURIComponent(relPath) + (abs ? '&abs=1' : '')); }
    catch { return { exists: false }; }
  }
  async function saveUnsavedCache(relPath, content, abs) {
    await api('unsaved-cache', { method: 'POST', body: JSON.stringify({ action: 'save', path: relPath, content, ...(abs ? { abs: 1 } : {}) }) });
  }
  async function clearUnsavedCache(relPath, abs) {
    try { await api('unsaved-cache', { method: 'POST', body: JSON.stringify({ action: 'clear', path: relPath, ...(abs ? { abs: 1 } : {}) }) }); } catch { /* ignore */ }
  }
  /** 把当前所有未保存（且可编辑）标签页的内容写入各自所在目录的缓存文件。 */
  async function persistDirtyCaches() {
    for (const t of state.tabs) {
      if (t.dirty && !t.slice && !t.dropped) {
        try { await saveUnsavedCache(t.path, t.content, t.abs); }
        catch (e) { log('缓存未保存内容失败 ' + t.path + '：' + e.message, true); }
      }
    }
  }

  /** 打开一个文件为标签页。
 *  rel 模式：工作区相对路径（树/欢迎页/培训章节用）。
 *  abs 模式：盘符绝对路径（「打开文件…」选到的工作区外文件）——不切换工作区、不要求在文件树内，
 *  保存/分页/未保存缓存等请求都附带 abs 标志，由服务端按绝对路径解析。 */
  /* ---------------- 打开单个文件（工作区外文件不强制切工作区） ---------------- */

  /** 智能打开一个绝对路径文件（Ctrl+O 选择结果 / 双击文件启动 ?open= 参数共用）。
   *  工作区内 → 转相对路径打开（与文件树联动，享受重命名/删除/运行等全部能力）；
   *  工作区外 → 以绝对路径标签直接打开（abs 模式），不切换工作区、不动文件树，保存直接写回原文件。 */
  async function openSmartFile(absPath) {
    const p = String(absPath || '').replace(/\\/g, '/');
    if (!p) return;
    const ws = String(state.ws.current || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (ws && p.toLowerCase().startsWith(ws.toLowerCase() + '/')) {
      await openFile(p.slice(ws.length + 1));       // 工作区内：相对路径打开
      return;
    }
    await openFile(p, { abs: true });                 // 工作区外：独立单文件标签
  }

  /** 文件菜单「打开文件…」/ Ctrl+O：弹出系统文件选择框后交给 openSmartFile。 */
  async function openSingleFile() {
    let pick;
    try {
      pick = await api('workspace/pick-file', { method: 'POST' });
    } catch (e) {
      toast('文件选择器无法打开：' + e.message);
      log('文件选择器无法打开：' + e.message, true);
      return;
    }
    if (!pick || pick.cancelled || !pick.path) return;
    await openSmartFile(pick.path);
  }

  /* ---------------- 拖放打开：从资源管理器拖文件进窗口直接打开 ---------------- */

  /** 遍历文件树找同名文件候选路径。 */
  function treePathsByName(name) {
    const out = [];
    const lower = String(name).toLowerCase();
    const walk = (nodes) => (nodes || []).forEach((n) => {
      if (n.dir) walk(n.children);
      else if (String(n.name).toLowerCase() === lower) out.push(n.path);
    });
    walk(state.tree);
    return out;
  }

  /** 把拖入文件与工作区同名文件按大小 + 内容核对，命中则返回真实路径（享受完整原生能力）。 */
  async function resolveWorkspacePath(file, utf8, gbk) {
    let candidates = treePathsByName(file.name);
    try {
      const r = await api('find?exact=1&name=' + encodeURIComponent(file.name));
      if (r.paths && r.paths.length) candidates = r.paths.map((x) => x.path);
    } catch { /* 服务端检索不可用时退回已加载树 */ }
    for (const p of candidates.slice(0, 8)) {
      try {
        const data = await api('read?path=' + encodeURIComponent(p));
        if (data.size !== file.size) continue;
        if (data.mode !== 'full') return p; // 大文件 / 二进制：同名同大小即认定
        if (data.content === utf8 || (gbk && data.content === gbk)) return p;
      } catch { /* 读取失败跳过该候选 */ }
    }
    return null;
  }

  /* ---------------- 拖放文件的本地判定与流式分页（不经过服务端） ----------------
     二进制/未知 → HEX 只读分页（每页 4096 字节，File.slice 按需读取，不限大小）；
     大文本 → 64KB 分块建字符索引后按页定点读取（每页 4096 字符，只读）。 */

  const LOCAL_CHUNK = 65536;
  const LOCAL_FULL_LIMIT = 2 * 1024 * 1024;
  const LOCAL_TEXT_MAX = 64 * 1024 * 1024;

  /** 与服务端 detectTextEncoding 同一口径的头部编码判定；null = 二进制。 */
  function detectLocalEncoding(head) {
    if (!head.length) return 'utf8';
    if (head.length >= 2 && head[0] === 0xFF && head[1] === 0xFE) return 'utf16le';
    if (head.length >= 2 && head[0] === 0xFE && head[1] === 0xFF) return 'utf16be';
    if (head.includes(0)) return null;
    if (head.length >= 3 && head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF) return 'utf8-bom';
    try { new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }); return 'utf8'; } catch { /* 继续 */ }
    if (head.some((b) => b >= 0x80)) {
      try { new TextDecoder('gbk', { fatal: true }).decode(head, { stream: true }); return 'gbk'; } catch { /* 不是 GBK */ }
    }
    const ctrl = head.filter((b) => b < 0x20 && ![0x09, 0x0a, 0x0d, 0x0c, 0x1b].includes(b)).length;
    if (ctrl * 100 < head.length && head.some((b) => b >= 0x20 && b < 0x7f)) return 'latin1';
    return null;
  }

  function localDecoder(enc) {
    if (enc === 'latin1') return null;
    const label = enc === 'gbk' ? 'gbk' : enc === 'utf16le' ? 'utf-16le' : enc === 'utf16be' ? 'utf-16be' : 'utf-8';
    return new TextDecoder(label);
  }
  function decodeLocalChunk(bytes, enc, dec) {
    if (enc === 'latin1') { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return s; }
    return dec.decode(bytes);
  }
  function concatBytes(a, b) {
    if (!a.length) return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0); out.set(b, a.length);
    return out;
  }

  /** 本块可安全整段解码的字节数：尾部不完整的多字节序列留给下一块，保证分块边界落在字符边界。 */
  function safeSplit(buf, enc) {
    const n = buf.length;
    if (enc === 'latin1') return n;
    if (enc === 'utf16le' || enc === 'utf16be') {
      let take = n - (n % 2);
      if (take >= 2) {
        const a = buf[take - 2], b = buf[take - 1];
        const u = enc === 'utf16be' ? (a << 8) | b : (b << 8) | a;
        if (u >= 0xD800 && u <= 0xDBFF) take -= 2; // 高代理对留到下一块
      }
      return take;
    }
    if (enc === 'gbk') return (n && buf[n - 1] >= 0x81 && buf[n - 1] <= 0xFE) ? n - 1 : n;
    let i = n, back = 0;
    while (i > 0 && back < 4 && (buf[i - 1] & 0xC0) === 0x80) { i--; back++; }
    if (i === 0) return n;
    const lead = buf[i - 1];
    if (lead < 0x80) return n;
    const need = lead >= 0xF0 ? 4 : lead >= 0xE0 ? 3 : lead >= 0xC0 ? 2 : 1;
    return (i - 1 + need <= n) ? n : i - 1;
  }

  /** 流式扫描整个拖放文件，建立「字节偏移 ↔ 累计字符数」分块索引（内存只留当前块）。 */
  async function buildLocalIndex(file, enc) {
    const dec = localDecoder(enc);
    const entries = [];
    let pos = 0, chars = 0, carry = new Uint8Array(0);
    for (;;) {
      entries.push({ byte: pos - carry.length, chars });
      const raw = new Uint8Array(await file.slice(pos, pos + LOCAL_CHUNK).arrayBuffer());
      pos += raw.length;
      const buf = carry.length ? concatBytes(carry, raw) : raw;
      const last = pos >= file.size;
      const take = last ? buf.length : safeSplit(buf, enc);
      chars += decodeLocalChunk(buf.subarray(0, take), enc, dec).length;
      carry = buf.subarray(take);
      if (last) break;
    }
    return { entries, totalChars: chars };
  }

  /** 按索引定点流式读取一页字符（从最近的分块边界起读，跳过页首偏移）。 */
  async function localTextPage(file, idx, enc, charStart, pageChars) {
    const es = idx.entries;
    let lo = 0, hi = es.length - 1, k = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (es[mid].chars <= charStart) { k = mid; lo = mid + 1; } else hi = mid - 1; }
    const dec = localDecoder(enc);
    let pos = es[k].byte, skip = charStart - es[k].chars, out = '', carry = new Uint8Array(0);
    while (out.length < pageChars && (pos < file.size || carry.length)) {
      const raw = new Uint8Array(await file.slice(pos, pos + LOCAL_CHUNK).arrayBuffer());
      pos += raw.length;
      const buf = carry.length ? concatBytes(carry, raw) : raw;
      const last = pos >= file.size;
      const take = last ? buf.length : safeSplit(buf, enc);
      let s = decodeLocalChunk(buf.subarray(0, take), enc, dec);
      carry = buf.subarray(take);
      if (skip > 0) { const cut = Math.min(skip, s.length); s = s.slice(cut); skip -= cut; }
      out += s;
      if (last) break;
    }
    return out.slice(0, pageChars);
  }

  function dropTabPath(name) {
    let path = 'drop:' + name;
    for (let i = 2; tabOf(path); i++) path = 'drop:' + name + '(' + i + ')';
    return path;
  }

  /** 打开一个拖入的文件：
   *  二进制/未知 → 本地 HEX 只读分页；大文本 → 本地流式分页；
   *  小文本 → 工作区内能核对上走正常 openFile，否则用 File System Access 句柄承载写回。 */
  async function openDroppedFile(file, handle) {
    // 拖入的图片：本地 Blob 直接预览，不经过服务端
    if (isImgName(file.name)) {
      await openImageTab(dropTabPath(file.name), false, file);
      return;
    }
    const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
    const enc = detectLocalEncoding(head);
    const path = dropTabPath(file.name);

    if (!enc) {
      // 二进制拖放：hex-viewer 扩展认领（本地 File 直读）；无扩展时占位卡片兑底
      if (await Ext.claim({ type: 'bin-local', file, name: file.name, dropPath: path })) return;
      const t = {
        path, name: file.name, dirty: false, dropped: true, content: '',
        card: {
          type: 'binary', lang: '二进制 · 占位',
          title: '二进制文件 · ' + formatBytes(file.size),
          message: '拖入的文件按文本编码规则判定为二进制，不能直接作为文本编辑。',
          hint: '安装并启用 hex-viewer 扩展后，可按 HEX 只读分页查看内容。',
        },
      };
      state.tabs.push(t);
      activateTab(path);
      persistTabs();
      log('拖放打开（二进制占位）' + file.name + '（' + formatBytes(file.size) + '）');
      toast('已拖放打开：' + file.name + '（二进制；查看内容需启用 hex-viewer 扩展）');
      return;
    }

    if (file.size > LOCAL_TEXT_MAX) { toast('文本文件超过 64MB，无法分页显示：' + file.name); return; }

    if (file.size > LOCAL_FULL_LIMIT) {
      toast('正在流式读取大文本：' + file.name + '…');
      const idx = await buildLocalIndex(file, enc);
      const content = await localTextPage(file, idx, enc, 0, 4096);
      const t = {
        path, name: file.name, dirty: false, dropped: true, content,
        slice: { mode: 'text-page', local: true, file, enc, idx, size: file.size, offset: 0, totalChars: idx.totalChars, pageChars: 4096 },
      };
      if (enc !== 'utf8' && enc !== 'utf8-bom') t.encoding = enc;
      state.tabs.push(t);
      activateTab(path);
      persistTabs();
      log('拖放打开（大文本流式分页）' + file.name + '（' + formatBytes(file.size) + ' · ' + idx.totalChars.toLocaleString() + ' 字符）');
      toast('已拖放打开：' + file.name + '（大文本，只读分页）');
      return;
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const content = decodeLocalChunk(bytes, enc, localDecoder(enc));
    const wsPath = await resolveWorkspacePath(file, content, null);
    if (wsPath) {
      await openFile(wsPath);
      toast('已打开工作区文件：' + wsPath);
      return;
    }
    const t = { path, name: file.name, dirty: false, dropped: true, fsHandle: handle || null, content, original: content };
    if (enc !== 'utf8' && enc !== 'utf8-bom') t.encoding = enc;
    state.tabs.push(t);
    activateTab(path);
    persistTabs();
    log('拖放打开 ' + file.name + '（' + formatBytes(file.size) + (handle ? '，保存写回原文件' : '，当前浏览器不支持写回') + '）');
    toast(handle
      ? '已拖放打开：' + file.name + '（Ctrl+S 写回原文件）'
      : '已拖放打开：' + file.name + '（只读内容，当前浏览器不支持写回，请用 Ctrl+O 打开原文件）');
    try { editor.focus(); } catch { /* ignore */ }
  }

  async function openFile(path, opts = {}) {
    const abs = !!opts.abs;
    path = String(path || '').replace(/\\/g, '/');
    const existing = tabOf(path);
    if (existing) { activateTab(path); return; }
    // 图片 → 核心专属预览；SVG / drawio → 扩展认领（svg-board；forceText 可改回文本编辑）
    if (isImgName(path)) { await openImageTab(path, abs); return; }
    if (!opts.forceText && (extOf(path) === 'svg' || extOf(path) === 'drawio')) {
      if (await Ext.claim({ type: extOf(path) === 'svg' ? 'svg-file' : 'drawio-file', path, abs })) return;
    }
    try {
      const data = await api('read?path=' + encodeURIComponent(path) + (abs ? '&abs=1' : ''));
      const t = { path, name: path.split('/').pop(), dirty: false };
      if (abs) t.abs = true;
      if (data.encoding) t.encoding = data.encoding;
      if (data.mode === 'full') {
        t.content = data.content;
        t.original = data.content;
        t.mtime = data.mtime || '';
        // 切换工作区前自动缓存的未保存内容：存在则恢复，标签页保持 dirty 状态
        const cache = await loadUnsavedCache(path, abs);
        if (cache && cache.exists) {
          t.content = cache.content;
          t.dirty = true;
        }
      }
      else if (data.mode === 'hex-page') {
        // 二进制：hex-viewer 扩展认领；无扩展时占位卡片兑底
        if (await Ext.claim({ type: 'hex-file', path, abs })) return;
        state.tabs.push(binaryCardTab(path, abs, data.size));
        activateTab(path);
        persistTabs();
        log('打开 ' + (abs ? '（工作区外）' : '') + path + '（' + formatBytes(data.size) + ' · 二进制，hex-viewer 未启用，仅占位提示）');
        toast('已打开二进制文件：' + (path.split('/').pop()) + '（查看内容需启用 hex-viewer 扩展）');
        return;
      }
      else {
        // 大文本：只读分页视图（每页 4096 字符）
        t.slice = {
          mode: 'text-page',
          offset: data.charStart !== undefined ? data.charStart : data.offset,
          size: data.size,
          totalChars: data.totalChars || null,
        };
        t.content = data.content;
      }
      state.tabs.push(t);
      activateTab(path);
      const note = t.dirty
        ? '含未保存缓存，已恢复'
        : t.slice
          ? '大文件，只读分页（每页 4096 字符）'
          : '可编辑';
      log('打开 ' + (abs ? '（工作区外）' : '') + path + '（' + formatBytes(data.size) + ' · ' + note + '）');
      if (abs) toast('已打开单个文件：' + t.name + '（保存直接写回原文件）');
      // 打开后把焦点交回主工作区编辑器，保证内容立刻可见可编辑
      try { editor.focus(); } catch { /* ignore */ }
      persistTabs();
    } catch (e) {
      toast('打开失败：' + e.message);
      log('打开失败 ' + path + '：' + e.message, true);
    }
  }

  function activateTab(path) {
    const t = tabOf(path);
    if (!t) return;
    state.active = path;
    state.mainMode = 'file';
    // 图片 / 扩展视图 / 占位卡片：专属视图，不走 textarea 编辑器
    if (t.image || t.ext || t.card) {
      if (t.image) renderImageTab(t);
      else if (t.ext) { const v = extViewerOf(t.ext.id); if (v && v.render) v.render(t); }
      else renderCardTab(t);
      renderBreadcrumb(path);
      applyMainMode();
      const vv = t.ext ? extViewerOf(t.ext.id) : null;
      if (t.image) {
        $('st-lang').textContent = '图片 · ' + extOf(t.name).toUpperCase();
        $('st-cursor').textContent = t.image.w + ' × ' + t.image.h + ' px';
      } else if (t.ext) {
        $('st-lang').textContent = (vv && vv.label) || '扩展视图';
        $('st-cursor').textContent = vv && vv.status ? vv.status(t) : '';
      } else {
        $('st-lang').textContent = t.card.lang || '占位';
        $('st-cursor').textContent = '';
      }
      saveLs(wsKey(LS_KEYS.activeTab), path);
      markTreeActive(path);
      syncRuntimeSelect();
      updateActbar();
      renderExtBanner();
      if (findState.open) findRefresh(false);
      return;
    }
    editor.value = t.content;
    editor.readOnly = !!t.slice || !!t.gitDeleted;
    wrapHeights = null; wrapPrefix = null;
    applyWrap(t);
    renderGutter();
    updateCursor();
    renderBreadcrumb(path);
    renderPageNav();
    applyMainMode();
    renderSyntax();
    prepareDiff(t);
    $('st-lang').textContent = t.slice
      ? ('文本 · 只读分页' + encSuffix(t))
      : langOf(path) + encSuffix(t);
    saveLs(wsKey(LS_KEYS.activeTab), path);
    markTreeActive(path);
    syncRuntimeSelect();
    updateActbar();
    editor.scrollTop = 0; editor.scrollLeft = 0; gutter.scrollTop = 0;
    if (t.wrap) measureWrap();
    renderExtBanner();
    if (findState.open) findRefresh(false); // 切换标签后刷新匹配（内容已变）
  }

  function markTreeActive(path) {
    document.querySelectorAll('#tree .row.file').forEach((r) => {
      r.classList.toggle('active', r.dataset.path === path);
    });
  }

  async function closeTab(path) {
    const t = tabOf(path);
    if (!t) return;
    if (t.dirty) {
      const ok = window.confirm(path + ' 尚未保存。\n\n确定关闭并丢弃修改？');
      if (!ok) return;
      if (!t.dropped) await clearUnsavedCache(path, t.abs); // 丢弃修改：未保存缓存一并清除（拖放标签无缓存）
    }
    const idx = state.tabs.indexOf(t);
    if (t.image && t.image.url) { try { URL.revokeObjectURL(t.image.url); } catch { /* ignore */ } }
    state.tabs.splice(idx, 1);
    if (state.active === path) {
      const next = state.tabs[idx] || state.tabs[idx - 1];
      if (next) activateTab(next.path);
      else {
        state.active = '';
        applyMainMode();
        $('st-lang').textContent = '纯文本';
        editor.classList.remove('hl-on');
        $('syntax-hl').classList.add('hidden');
      }
    } else renderTabs();
    persistTabs();
  }

  async function saveTab(path) {
    const t = tabOf(path || state.active);
    if (!t) return;
    if (t.image) { toast('图片预览为只读视图，无需保存'); return; }
    if (t.ext) {
      const v = extViewerOf(t.ext.id);
      if (v && v.save) return v.save(t);
      return toast('扩展视图为只读显示，不支持保存');
    }
    if (t.card) { toast('占位视图为只读，不支持保存'); return; }
    if (t.slice) { toast('当前为只读分页视图（大文本），不支持保存'); return; }
    if (t.gitDeleted) {
      toast('该文件已删除，当前为 HEAD 原版本只读视图，不支持保存');
      return;
    }
    if (t.dropped) {
      // 拖放标签：经 File System Access 句柄写回原文件（不走服务端路径接口）
      if (!t.fsHandle) { toast('当前浏览器不支持拖放文件写回，请用 Ctrl+O 打开原文件'); return; }
      if (t.encoding && t.encoding !== 'utf8' && t.encoding !== 'utf8-bom') { toast('非 UTF-8 拖放标签无法写回（浏览器编码限制），请用 Ctrl+O 打开原文件'); return; }
      try {
        if (t.fsHandle.queryPermission) {
          let perm = await t.fsHandle.queryPermission({ mode: 'readwrite' });
          if (perm !== 'granted' && t.fsHandle.requestPermission) {
            perm = await t.fsHandle.requestPermission({ mode: 'readwrite' });
          }
          if (perm !== 'granted') { toast('未获得写入权限，无法保存'); return; }
        }
        const w = await t.fsHandle.createWritable();
        await w.write(t.content);
        await w.close();
        t.original = t.content;
        t.dirty = false;
        renderTabs();
        log('保存（拖放写回）' + t.name + '（' + t.content.length + ' 字符）');
        toast('已保存 ' + t.name + '（已写回原文件）');
      } catch (e) {
        toast('保存失败：' + e.message);
        log('保存失败（拖放）' + t.name + '：' + e.message, true);
      }
      return;
    }
    try {
      const resp = await api('save', { method: 'POST', body: JSON.stringify({ path: t.path, content: t.content, ...(t.abs ? { abs: 1 } : {}), ...(t.encoding ? { encoding: t.encoding } : {}) }) });
      t.original = t.content;
      t.dirty = false;
      t.mtime = (resp && resp.mtime) || t.mtime;
      t.extChanged = false; t.extDeleted = false;
      await clearUnsavedCache(t.path, t.abs); // 已落盘：未保存缓存作废
      renderTabs();
      renderExtBanner();
      loadGitStatus(false); // 保存后刷新 git 变更与行级差异
      log('保存 ' + t.path + '（' + t.content.length + ' 字符）');
      toast('已保存 ' + t.name);
    } catch (e) {
      toast('保存失败：' + e.message);
      log('保存失败 ' + t.path + '：' + e.message, true);
    }
  }

  async function saveAll() {
    const dirty = state.tabs.filter((t) => t.dirty);
    for (const t of dirty) await saveTab(t.path);
    if (!dirty.length) toast('没有未保存的修改');
  }

  function markDirty() {
    const t = tabOf(state.active);
    if (!t || t.slice || t.ext || t.card) return; // 只读分页 / 扩展视图 / 占位卡片不可编辑
    if (t.content !== editor.value) {
      t.content = editor.value;
      if (t.content !== t.original && !t.dirty) { t.dirty = true; renderTabs(); }
      else if (t.content === t.original && t.dirty) { t.dirty = false; renderTabs(); }
    }
    renderGutter();
    updateCursor();
    const at = tabOf(state.active);
    if (at && at.wrap) scheduleMeasure();
  }

  /* ---------------- 图片查看器（jpg / png / bmp / gif / webp） ----------------
     浏览器原生解码渲染（含 gif 动画、png/webp 透明）；服务端 /api/raw 只放行图片扩展名。 */

  const IMG_EXT = new Set(['jpg', 'jpeg', 'png', 'bmp', 'gif', 'webp']);
  function isImgName(name) { return IMG_EXT.has(extOf(name)); }

  async function fetchImageBlob(path, abs) {
    const res = await fetch('/api/raw?path=' + encodeURIComponent(path) + (abs ? '&abs=1' : ''), { headers: API });
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try { const j = await res.json(); if (j && j.message) msg = j.message; } catch { /* ignore */ }
      throw new Error(msg);
    }
    return await res.blob();
  }

  function imageDims(url) {
    return new Promise((resolve) => {
      const im = new Image();
      im.onload = () => resolve({ w: im.naturalWidth, h: im.naturalHeight });
      im.onerror = () => resolve(null);
      im.src = url;
    });
  }

  /** 打开图片为只读预览标签；localFile 为拖放场景的本地 File（不经过服务端）。 */
  async function openImageTab(path, abs, localFile) {
    const existing = tabOf(path);
    if (existing) { activateTab(path); return; }
    try {
      const blob = localFile || await fetchImageBlob(path, abs);
      const url = URL.createObjectURL(blob);
      const dim = await imageDims(url);
      if (!dim) {
        URL.revokeObjectURL(url);
        throw new Error('图片解码失败（文件可能损坏，或实际格式与扩展名不符）');
      }
      const t = {
        path, name: path.split('/').pop(), dirty: false, content: '',
        image: { url, size: blob.size, w: dim.w, h: dim.h, zoom: 1, fit: true },
      };
      if (abs) t.abs = true;
      if (localFile) { t.dropped = true; t.image.local = true; }
      state.tabs.push(t);
      activateTab(path);
      persistTabs();
      log('打开图片 ' + path + '（' + dim.w + '×' + dim.h + ' · ' + formatBytes(blob.size) + '）');
      toast('已打开图片：' + t.name);
    } catch (e) {
      toast('打开图片失败：' + e.message);
      log('打开图片失败 ' + path + '：' + e.message, true);
    }
  }

  function renderImageTab(t) {
    $('image-name').textContent = t.name;
    $('image-meta').textContent = t.image.w + ' × ' + t.image.h + ' px · ' + formatBytes(t.image.size) + ' · ' + extOf(t.name).toUpperCase() + (t.abs ? ' · 工作区外' : '');
    const img = $('image-el');
    if (img.getAttribute('src') !== t.image.url) img.src = t.image.url;
    applyImageZoom(t);
  }

  function applyImageZoom(t) {
    if (!t || !t.image) return;
    const host = $('image-canvas');
    let z = t.image.zoom;
    if (t.image.fit) {
      const aw = Math.max(50, host.clientWidth - 44), ah = Math.max(50, host.clientHeight - 44);
      z = Math.min(1, aw / t.image.w, ah / t.image.h);
    }
    t.image.zoom = z;
    const img = $('image-el');
    img.style.width = Math.max(1, Math.round(t.image.w * z)) + 'px';
    img.style.height = 'auto';
    img.classList.toggle('pixelated', z >= 3); // 高倍放大用像素风，便于查看细节
    $('img-zoom-label').textContent = Math.round(z * 100) + '%';
  }

  function imageZoomBy(factor) {
    const t = tabOf(state.active);
    if (!t || !t.image) return;
    t.image.fit = false;
    t.image.zoom = Math.min(16, Math.max(0.05, t.image.zoom * factor));
    applyImageZoom(t);
  }

  /* ---------------- 扩展宿主（extensions/ · 懒加载；契约见 extensions/_template/README.md） ----------------
     发现与启停经 /api/extensions（node 版与 studio.exe 同语义）；前端按清单懒加载：
     打开文件 / 菜单命中时 import('/ext/<id>/main.js')，样式随激活注入。
     扩展缺位/停用时，核心回落：SVG 按纯文本编辑，二进制显示占位卡片，主程序不受影响。 */

  const Ext = { loaded: false, list: [], byId: new Map() };

  function extViewerOf(id) {
    const info = Ext.byId.get(id);
    return info && info.viewer ? info.viewer : null;
  }

  /** 激活一个扩展（幂等）：动态 import 前端入口 → activate(ctx) → 注册表落位。 */
  async function extEnsure(id) {
    let info = Ext.byId.get(id);
    if (info && info.ready) return info;
    const m = Ext.list.find((x) => x.id === id && x.enabled);
    if (!m) return null;
    if (!info) { info = { manifest: m, ready: false, viewer: null, commands: new Map(), ctxFile: [] }; Ext.byId.set(id, info); }
    else if (info.tried) return null;
    info.tried = true;
    try {
      if (m.entry.style && !document.getElementById('ext-style-' + id)) {
        fetch('/ext/' + id + '/' + m.entry.style).then((r) => (r.ok ? r.text() : '')).then((css) => {
          if (!css || document.getElementById('ext-style-' + id)) return;
          const styleEl = document.createElement('style');
          styleEl.id = 'ext-style-' + id;
          styleEl.textContent = css;
          document.head.appendChild(styleEl);
        }).catch(() => { /* 样式缺失不阻断 */ });
      }
      const mod = await import('/ext/' + id + '/' + m.entry.client);
      if (typeof mod.activate === 'function') mod.activate(makeExtCtx(id, m, info));
      info.ready = true;
      log('extensions', id + ' 已激活（' + (m.name || id) + '）');
      renderExtView();
    } catch (e) {
      log('扩展激活失败 ' + id + '：' + e.message, true);
      return null;
    }
    return info;
  }

  /** 宿主 API：扩展拿到的一小撮能力面（其余经 /api 走后端）。 */
  function makeExtCtx(id, m, info) {
    return {
      id, manifest: m,
      api,
      ui: {
        toast, log,
        prompt: (msg, def) => window.prompt(msg, def),
        confirm: (msg) => window.confirm(msg),
      },
      tabs: { find: tabOf, active: () => tabOf(state.active), openFolder: openContainingFolder },
      host: {
        panel() {
          let p = document.querySelector('#editor-body [data-ext-panel="' + id + '"]');
          if (!p) {
            p = document.createElement('div');
            p.setAttribute('data-ext-panel', id);
            p.classList.add('hidden');
            $('editor-body').appendChild(p);
          }
          return p;
        },
        registerViewer(v) { info.viewer = v; },
        registerCommand(name, fn) { info.commands.set(name, fn); },
        registerCtxFile(fn) { info.ctxFile.push(fn); },
        rerenderTabs() { renderTabs(); renderExtBanner(); },
        refreshTree(force) { return refreshTree(force); },
        refreshGit() { loadGitStatus(false); },
        openClaim(payload) { return Ext.claim(payload); },
        openClaimText(path, abs) { return openFile(path, { abs: !!abs, forceText: true }); },
        openView(viewId) {
          const pid = extPageId(id, viewId || 'main');
          if (!PAGES[pid]) { toast('扩展 ' + id + ' 未声明页面 ' + (viewId || 'main')); return false; }
          ensurePageVisible(pid);
          return true;
        },
        afterExtRelease(t) { activateTab(t.path); renderTabs(); },
        setActiveDir(p) { state.active = p ? p + '/' : p; },
        activeDirForCreate() { return activeDirForCreate(); },
      },
    };
  }

  /** 把某扩展的静态菜单贡献布置到菜单栏（幂等；启停切换后可重跑，新启用的扩展即时出现菜单项）。 */
  function mountExtMenus(m) {
    if (!m.enabled) return;
    const menus = m.contributes && Array.isArray(m.contributes.menus) ? m.contributes.menus : [];
    for (const c of menus) {
      const dd = document.getElementById(c.menu);
      if (!dd || !c.command) continue;
      if (dd.querySelector('[data-ext-menu="' + m.id + '"][data-ext-cmd="' + c.command + '"]')) continue;
      const el = document.createElement('div');
      el.className = 'menu-item';
      el.dataset.extMenu = m.id;
      el.dataset.extCmd = c.command;
      el.textContent = c.label || c.command;
      el.addEventListener('click', async () => {
        const info = await extEnsure(m.id);
        if (!info) { toast('扩展 ' + m.id + ' 暂不可用（详见日志）'); return; }
        const fn = info.commands.get(c.command);
        if (fn) fn(); else toast('扩展 ' + m.id + ' 未实现命令 ' + c.command);
      });
      const anchor = c.after && dd.querySelector('.menu-item[data-act="' + c.after + '"]');
      if (anchor && anchor.nextSibling) dd.insertBefore(el, anchor.nextSibling);
      else dd.appendChild(el);
    }
  }

  /** 扩展贡献的可停靠页面（contributes.views）：与核心页面共用停靠 / 拖拽调节机制。
   *  节点即时建（入口随时可见），iframe 首次显示才设 src（不拖累首屏）；停用即摘除。 */
  function extPageId(extId, viewId) { return 'ext-' + extId + '-' + viewId; }

  function registerExtViews(m) {
    const views = m.contributes && Array.isArray(m.contributes.views) ? m.contributes.views : [];
    const saved = loadLs('studio-docks', {});   // 重新启用时回到用户上次摆放的位置
    for (const v of views) {
      if (!v || !v.id || !v.url) continue;
      const pid = extPageId(m.id, String(v.id));
      if (PAGES[pid]) continue;
      const label = v.title || m.name || m.id;
      const node = document.createElement('div');
      node.className = 'side-view hidden';
      node.id = 'view-' + pid;
      const head = document.createElement('div');
      head.className = 'side-header';
      const title = document.createElement('span');
      title.textContent = label;
      const acts = document.createElement('span');
      acts.className = 'side-actions';
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.className = 'icon-btn';
      reload.title = '重新加载此页面';
      reload.textContent = '↻';
      const move = document.createElement('button');
      move.type = 'button';
      move.className = 'icon-btn';
      move.title = '移动此页面到其他区域';
      move.textContent = '⋯';
      move.setAttribute('data-move-btn', pid);
      acts.append(reload, move);
      head.append(title, acts);
      const host = document.createElement('div');
      host.className = 'render-host ext-app-host';
      const frame = document.createElement('iframe');
      frame.className = 'render-frame';
      frame.title = label;
      frame.setAttribute('allow', 'fullscreen; autoplay; clipboard-write');
      // 同源直载（不加 sandbox）：扩展页面需要 localStorage / Web Audio / 文件选择等完整能力
      frame.dataset.extSrc = '/ext/' + m.id + '/' + String(v.url).replace(/^\/+/, '');
      host.appendChild(frame);
      node.append(head, host);
      $('right-host').appendChild(node);      // 先落右栏，renderDocks 按 dock 状态归位
      PAGES[pid] = { title: label, node: node.id, native: ZONES.includes(v.native) ? v.native : 'right', ext: m.id };
      state.dock[pid] = PAGES[pid].native;
      reload.addEventListener('click', () => { frame.setAttribute('src', frame.dataset.extSrc); });
    }
  }

  /** 停用 / 卸载扩展：摘掉它贡献的页面与停靠状态。 */
  function unregisterExtViews(extId) {
    for (const pid of Object.keys(PAGES)) {
      if (PAGES[pid].ext !== extId) continue;
      const node = pageNode(pid);
      if (node) node.remove();
      delete PAGES[pid];
      delete state.dock[pid];
      ZONES.forEach((z) => { if (state.zoneActive[z] === pid) state.zoneActive[z] = ''; });
      if (state.zoneActive.tabsHostInner === pid) state.zoneActive.tabsHostInner = '';
    }
  }

  /** 拉清单 + 布置静态 UI 贡献 + 渲染左栏「扩展」页（菜单项：未加载扩展代码即可显示，点击时才激活）。 */
  async function extInit(force) {
    if (Ext.loaded && !force) return Ext.list;
    try {
      const data = await api('extensions');
      Ext.list = Array.isArray(data && data.extensions) ? data.extensions : [];
    } catch { Ext.list = []; }
    for (const m of Ext.list) {
      mountExtMenus(m);
      if (m.enabled) registerExtViews(m); else unregisterExtViews(m.id);
    }
    if (Object.keys(state.dock).length) renderDocks();   // 首次启动时 initDocks 尚未跑，交给后续统一重排
    const rf = $('ext-refresh-btn');
    if (rf && !rf.dataset.bound) {
      rf.dataset.bound = '1';
      rf.addEventListener('click', async () => {
        rf.disabled = true;
        try { await extInit(true); toast('已重新扫描 extensions/'); }
        catch (e) { toast('重新扫描失败：' + e.message); }
        rf.disabled = false;
      });
    }
    const hp = $('ext-help-btn');
    if (hp && !hp.dataset.bound) {
      hp.dataset.bound = '1';
      hp.addEventListener('click', (ev) => { ev.stopPropagation(); toggleExtHelp(hp); });
    }
    const off = Ext.list.filter((x) => !x.enabled);
    if (Ext.list.length) log('extensions', Ext.list.length + ' 个扩展，启用 ' + (Ext.list.length - off.length) + (off.length ? '（停用：' + off.map((x) => x.id).join(', ') + '）' : ''));
    Ext.loaded = true;
    renderExtView();
    return Ext.list;
  }

  /** 打开链认领：按清单顺序尝试「已启用且声明 claims 包含该类型」的扩展。
   *  返回打开的标签（tab 激活完成），无人认领时返回 false（核心兜底）。 */
  Ext.claim = async function (payload) {
    const type = payload && payload.type;
    if (!type) return false;
    await extInit();
    for (const m of Ext.list) {
      if (!m.enabled || !Array.isArray(m.claims) || !m.claims.includes(type)) continue;
      const info = await extEnsure(m.id);
      if (!info || !info.viewer || !info.viewer.canOpen || !info.viewer.canOpen(payload)) continue;
      try {
        const t = await info.viewer.open(payload);
        if (!t) continue; // 扩弃权，交回核心
        if (!t.ext) t.ext = { id: m.id, kind: info.viewer.kind || 'ext' };
        else if (!t.ext.id) t.ext.id = m.id;
        if (!t.name && t.path) t.name = t.path.split('/').pop();
        if (!tabOf(t.path)) state.tabs.push(t);
        activateTab(t.path);
        persistTabs();
        if (state.tabs.indexOf(tabOf(t.path)) < 0) state.tabs.push(t);
        return tabOf(t.path);
      } catch (e) {
        toast('扩展 ' + m.id + ' 打开失败：' + e.message);
        log('扩展打开失败 ' + m.id + '：' + e.message, true);
      }
    }
    return false;
  };

  /** 右键菜单贡献：只聚合「已激活」的扩展（未激活扩展无法知道其菜单项）。 */
  function extCtxItems(item) {
    const out = [];
    for (const m of Ext.list) {
      if (!m.enabled) continue;
      const info = Ext.byId.get(m.id);
      if (!info || !info.ready || !info.ctxFile.length) continue;
      for (const fn of info.ctxFile) {
        try { out.push(...(fn(item) || [])); } catch (e) { log('扩展右键菜单失败 ' + m.id + '：' + e.message, true); }
      }
    }
    return out;
  }

  /* ---------------- 左栏「扩展」页：发现 / 启停 / 激活三层状态 ---------------- */

  /** claims / views → 用户能看懂的能力描述。 */
  function extClaimsText(m) {
    const map = {
      'svg-file': '.svg 画板编辑',
      'drawio-file': '.drawio 画板编辑',
      'hex-file': '二进制 HEX 分页',
      'bin-local': '拖入的二进制文件',
    };
    const out = (m.claims || []).map((c) => map[c] || c);
    const views = m.contributes && Array.isArray(m.contributes.views) ? m.contributes.views : [];
    if (views.length) out.push('工具页面：' + views.map((v) => v.title || v.id).join('、') + '（可停靠）');
    return out.length ? out.join(' · ') : '无文件认领（仅命令/菜单贡献）';
  }

  /** 三层状态：已激活（代码已载入）/ 已启用·待触发（懒加载）/ 停用或不可用。 */
  function extStateBadge(m) {
    if (!m.enabled) {
      return { cls: 'off', text: m.reason ? '不可用 · ' + m.reason : '已停用' };
    }
    const info = Ext.byId.get(m.id);
    if (info && info.ready) return { cls: 'on', text: '已激活 · 代码已载入' };
    if (info && info.tried) return { cls: 'off', text: '激活失败（详见日志）' };
    return { cls: 'wait', text: '已启用 · 待触发' };
  }

  function renderExtView() {
    const list = $('ext-list');
    if (!list) return;
    list.textContent = '';
    if (!Ext.list.length) {
      const p = document.createElement('div');
      p.className = 'ext-desc';
      p.style.padding = '14px 12px';
      p.textContent = '未发现任何扩展。把扩展文件夹放入 extensions/ 后点右上 ↻ 重新扫描（目录里需含 manifest.json）。';
      list.appendChild(p);
      return;
    }
    for (const m of Ext.list) {
      const row = document.createElement('div');
      row.className = 'ext-row';
      // 头行：名称/版本 + 状态徽标
      const head = document.createElement('div');
      head.className = 'ext-head';
      const nm = document.createElement('span');
      nm.className = 'ext-name';
      nm.textContent = m.name || m.id;
      nm.title = m.id;
      const ver = document.createElement('span');
      ver.className = 'ext-ver';
      ver.textContent = m.id + (m.version ? ' · v' + m.version : '');
      const b = extStateBadge(m);
      const badge = document.createElement('span');
      badge.className = 'ext-badge ' + b.cls;
      badge.textContent = b.text;
      head.append(nm, ver, badge);
      // 描述 + 认领能力 + 启停
      const desc = document.createElement('div');
      desc.className = 'ext-desc';
      desc.textContent = m.description || '';
      const claims = document.createElement('div');
      claims.className = 'ext-claims';
      const hasClaims = Array.isArray(m.claims) && m.claims.length > 0;
      claims.innerHTML = (hasClaims ? '接管：' : '') + '<b>' + extClaimsText(m) + '</b>';
      const acts = document.createElement('div');
      acts.className = 'ext-actions';
      const views = m.contributes && Array.isArray(m.contributes.views) ? m.contributes.views : [];
      if (m.enabled && views.length) {
        const pid = extPageId(m.id, String(views[0].id));
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'diff-btn';
        open.textContent = '打开';
        open.title = '打开「' + (views[0].title || m.name || m.id) + '」（页面可用 ⋯ 移到其他区域、拖分隔条调大小）';
        open.addEventListener('click', () => { ensurePageVisible(pid); });
        acts.append(open);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      // 徽标随启停/激活变化 → 单一渲染函数，重跑即可
      const syncRow = () => {
        const bb = extStateBadge(m);
        badge.className = 'ext-badge ' + bb.cls;
        badge.textContent = bb.text;
        btn.className = 'diff-btn' + (m.enabled ? ' active' : '');
        btn.textContent = m.enabled ? '停用' : '启用';
      };
      syncRow();
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const data = await api('extensions', { method: 'POST', body: JSON.stringify({ id: m.id, enabled: !m.enabled }) });
          if (data && Array.isArray(data.extensions)) Ext.list = data.extensions;
          const cur = Ext.list.find((x) => x.id === m.id) || m; // Ext.list 已是同对象引用时无需替换
          // 启用：即时补菜单项（认领随时可命中）；停用：刷新页面后菜单项移除，逻辑上已不再认领
          if (cur.enabled) { mountExtMenus(cur); registerExtViews(cur); renderDocks(); renderExtView(); return; }
          unregisterExtViews(m.id);
          renderDocks();
          toast('已停用 ' + m.id + '（刷新页面后完全生效）');
        } catch (e) { toast('操作失败：' + e.message); }
        btn.disabled = false;
        renderExtView();
      });
      acts.append(btn);
      row.append(head, desc, claims, acts);
      list.appendChild(row);
    }
  }

  /** 「帮助 → 扩展管理…」与活动栏「扩展」同一落地：展示左栏扩展页。 */
  async function showExtView() {
    await extInit();
    ensurePageVisible('ext');
    renderExtView();
  }

  /* ---- 扩展页标题旁「?」：淡入淡出使用说明 ---- */
  let extHelpPop = null;
  let extHelpTimer = 0;
  function hideExtHelp() {
    if (extHelpPop) extHelpPop.classList.remove('show');
    clearTimeout(extHelpTimer);
  }
  function toggleExtHelp(anchor) {
    if (!extHelpPop) {
      extHelpPop = document.createElement('div');
      extHelpPop.className = 'ext-help-pop';
      extHelpPop.innerHTML = [
        '<div><b>安装</b> ＝ 插件文件夹放入 <code>extensions/</code></div>',
        '<div><b>卸载</b> ＝ 删除 <code>extensions/</code> 下插件文件夹</div>',
        '<div><b>扩展懒加载</b>：打开对应文件 / 命中菜单时才载入代码（或直接刷新）</div>',
      ].join('');
      document.body.appendChild(extHelpPop);
      // 点击提示框以外的地方 / 再点「?」/ Esc 收起
      document.addEventListener('click', (ev) => {
        if (extHelpPop.classList.contains('show') && !extHelpPop.contains(ev.target) && ev.target !== anchor && !anchor.contains(ev.target)) hideExtHelp();
      });
      document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') hideExtHelp(); });
    }
    if (extHelpPop.classList.contains('show')) { hideExtHelp(); return; }
    const r = anchor.getBoundingClientRect();
    // 贴在「?」下方，不超出视口右缘
    const w = 280;
    let left = Math.min(r.left, window.innerWidth - w - 12);
    extHelpPop.style.left = Math.max(8, left) + 'px';
    extHelpPop.style.top = (r.bottom + 8) + 'px';
    // 强制 reflow 后再加 .show，确保淡入过渡生效
    void extHelpPop.offsetWidth;
    extHelpPop.classList.add('show');
    clearTimeout(extHelpTimer);
    extHelpTimer = setTimeout(hideExtHelp, 6000);
  }

  /* ---------------- 占位卡片（核心兜底：扩展缺位/停用时的信息视图） ---------------- */

  function binaryCardTab(path, abs, size) {
    const t = {
      path, name: path.split('/').pop(), dirty: false, content: '',
      card: {
        type: 'binary',
        lang: '二进制 · 占位',
        title: '二进制文件 · ' + formatBytes(size),
        message: '按文本编码规则（UTF-8 / UTF-16 / GBK / Latin-1）判定为二进制，不能直接作为文本编辑。',
        hint: '安装并启用 hex-viewer 扩展后，可按 HEX 只读分页查看内容（extensions/hex-viewer/）。',
      },
    };
    if (abs) t.abs = true;
    return t;
  }

  function renderCardTab(t) {
    $('card-title').textContent = t.card.title || t.name;
    $('card-msg').textContent = t.card.message || '';
    const hint = $('card-hint');
    if (t.card.hint) { hint.textContent = t.card.hint; hint.classList.remove('hidden'); }
    else hint.classList.add('hidden');
  }

  /* ---- 图片查看器工具栏事件 ---- */


  $('img-zoom-in').addEventListener('click', () => imageZoomBy(1.25));
  $('img-zoom-out').addEventListener('click', () => imageZoomBy(0.8));
  $('img-zoom-fit').addEventListener('click', () => { const t = tabOf(state.active); if (t && t.image) { t.image.fit = true; applyImageZoom(t); } });
  $('img-zoom-100').addEventListener('click', () => { const t = tabOf(state.active); if (t && t.image) { t.image.fit = false; t.image.zoom = 1; applyImageZoom(t); } });
  $('img-open-folder').addEventListener('click', () => {
    const t = tabOf(state.active);
    if (!t || !t.image) return;
    if (t.dropped) { toast('拖入的图片没有磁盘路径，无法定位；请用 Ctrl+O 打开原文件'); return; }
    openContainingFolder(t.path, t.abs);
  });
  $('image-canvas').addEventListener('wheel', (ev) => {
    if (!ev.ctrlKey) return;
    ev.preventDefault();
    imageZoomBy(ev.deltaY < 0 ? 1.15 : 0.87);
  }, { passive: false });
  $('image-canvas').addEventListener('dblclick', () => {
    const t = tabOf(state.active);
    if (!t || !t.image) return;
    if (t.image.fit) { t.image.fit = false; t.image.zoom = 1; } else t.image.fit = true;
    applyImageZoom(t);
  });
  new ResizeObserver(() => {
    const t = tabOf(state.active);
    if (t && t.image && t.image.fit) applyImageZoom(t);
  }).observe($('image-canvas'));
  $('image-view').addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    const t = tabOf(state.active);
    if (t && t.image) showCtxMenu(ev, { path: t.path, name: t.name, dir: false, dropped: t.dropped, abs: t.abs });
  });

  /* ---- 标签栏左右翻页 ---- */

  $('tabs-prev').addEventListener('click', () => { $('tabs').scrollBy({ left: -Math.max(120, $('tabs').clientWidth * 0.75), behavior: 'smooth' }); });
  $('tabs-next').addEventListener('click', () => { $('tabs').scrollBy({ left: Math.max(120, $('tabs').clientWidth * 0.75), behavior: 'smooth' }); });
  $('tabs').addEventListener('scroll', updateTabsNav);
  $('tabs').addEventListener('wheel', (ev) => {
    if (Math.abs(ev.deltaY) > Math.abs(ev.deltaX)) { ev.preventDefault(); $('tabs').scrollLeft += ev.deltaY; }
  }, { passive: false });
  new ResizeObserver(() => updateTabsNav()).observe($('tabs'));

  /* ---------------- 自动换行（行号不计折叠行） ----------------
     textarea 软换行后，用隐藏镜像逐逻辑行测量折行高度，行号栏按该高度撑开，
     保证行号与文字在深滚动下仍对齐；高亮层同步改为 pre-wrap 同宽折行。 */

  let wrapHeights = null, wrapPrefix = null, wrapVersion = 0, measureTimer = 0;
  const MEASURE_MAX = 20000;

  function toggleWrap() {
    const t = tabOf(state.active);
    if (!t || t.image || t.ext || t.card || t.slice) return;
    t.wrap = !t.wrap;
    applyWrap(t);
    const b = $('wrap-toggle'); if (b) b.classList.toggle('on', t.wrap);
    if (t.wrap) measureWrap(); else { wrapHeights = null; wrapPrefix = null; wrapVersion++; renderGutter(); }
  }

  function applyWrap(t) {
    const on = !!(t && t.wrap && !t.image && !t.ext && !t.card && !t.slice);
    editor.wrap = on ? 'soft' : 'off';
    editor.style.whiteSpace = on ? 'pre-wrap' : 'pre';
    editor.style.overflowWrap = on ? 'break-word' : 'normal';
    syncHlBox();
  }

  function measureWrap() {
    const t = tabOf(state.active);
    if (!t || !t.wrap || t.image || t.ext || t.card || t.slice) { wrapHeights = null; wrapPrefix = null; return; }
    const cs = getComputedStyle(editor);
    const lh = parseFloat(cs.lineHeight) || 22;
    const padL = parseFloat(cs.paddingLeft) || 0, padR = parseFloat(cs.paddingRight) || 0;
    const contentW = Math.max(20, editor.clientWidth - padL - padR);
    const lines = editor.value.split('\n');
    let mirror = $('wrap-mirror');
    if (!mirror) { mirror = document.createElement('div'); mirror.id = 'wrap-mirror'; document.body.appendChild(mirror); }
    mirror.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:break-word;';
    mirror.style.width = contentW + 'px';
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontSize = cs.fontSize;
    mirror.style.lineHeight = cs.lineHeight;
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.tabSize = cs.tabSize;
    mirror.textContent = '';
    const frag = document.createDocumentFragment();
    const n = Math.min(lines.length, MEASURE_MAX);
    const divs = [];
    for (let i = 0; i < n; i++) {
      const d = document.createElement('div');
      d.style.minHeight = lh + 'px';
      d.textContent = lines[i] === '' ? '\u200b' : lines[i];
      frag.appendChild(d); divs.push(d);
    }
    mirror.appendChild(frag);
    const heights = new Array(lines.length);
    for (let i = 0; i < n; i++) heights[i] = divs[i].offsetHeight || lh;
    if (lines.length > MEASURE_MAX) {
      const cw = findCharWidth(); const cols = Math.max(1, Math.floor(contentW / cw));
      for (let i = MEASURE_MAX; i < lines.length; i++) heights[i] = Math.max(1, Math.ceil(lines[i].length / cols)) * lh;
    }
    const prefix = new Array(lines.length + 1); prefix[0] = 0;
    for (let i = 0; i < lines.length; i++) prefix[i + 1] = prefix[i] + heights[i];
    wrapHeights = heights; wrapPrefix = prefix; wrapVersion++;
    renderGutter();
  }
  function scheduleMeasure() { clearTimeout(measureTimer); measureTimer = setTimeout(measureWrap, 120); }

  /** 第 line 行（0 基）相对内容顶部的像素偏移：换行时用前缀和，否则行高×行号。 */
  function lineTop(line) {
    const t = tabOf(state.active);
    if (t && t.wrap && wrapPrefix && line >= 0 && line < wrapPrefix.length - 1) return wrapPrefix[line];
    const lh = parseFloat(getComputedStyle(editor).lineHeight) || 22;
    return line * lh;
  }

  /* ---------------- 文件外部变动监视 ----------------
     轮询打开标签的 mtime：本窗口无修改 → 自动刷新；有未保存修改 → 不刷新，标签下提示行提醒。 */

  let watchTimer = 0, watching = false;

  function watchableTabs() {
    return state.tabs.filter((t) => !t.dropped && !t.slice && !t.gitDeleted && (t.mtime !== undefined));
  }

  async function pollExternalChanges() {
    if (watching || !state.serviceOk) return;
    const tabs = watchableTabs();
    if (!tabs.length) return;
    watching = true;
    try {
      const r = await api('mtimes', { method: 'POST', body: JSON.stringify({ files: tabs.map((t) => ({ path: t.path, abs: t.abs ? 1 : 0 })) }) });
      for (const f of (r.files || [])) {
        const t = tabOf(f.path);
        if (!t) continue;
        if (!f.exists) {
          if (!t.extDeleted) { t.extDeleted = true; t.extChanged = false; renderTabs(); renderExtBanner(); log('文件已在外部删除：' + t.path, true); }
          continue;
        }
        if (t.extDeleted) { t.extDeleted = false; renderTabs(); renderExtBanner(); }
        const known = Date.parse(t.mtime || '');
        const now = Date.parse(f.mtime || '');
        if (!Number.isFinite(now)) continue;
        if (Number.isFinite(known) && now <= known) continue; // 未变化 / 保存后的陈旧响应
        t.mtime = f.mtime;
        if (t.dirty) {
          if (!t.extChanged) { t.extChanged = true; renderTabs(); renderExtBanner(); log('文件在外部被修改，本窗口有未保存修改，未自动刷新：' + t.path, true); }
        } else {
          await reloadTabFromDisk(t);
        }
      }
    } catch { /* 服务暂不可用等，静默 */ }
    finally { watching = false; }
  }

  /** 无本地修改时从磁盘重读标签内容（保留滚动位置与光标）。 */
  async function reloadTabFromDisk(t) {
    try {
      if (t.image) {
        const blob = await fetchImageBlob(t.path, t.abs);
        const url = URL.createObjectURL(blob);
        const dim = await imageDims(url);
        if (!dim) { URL.revokeObjectURL(url); return; }
        const old = t.image.url;
        t.image.url = url; t.image.size = blob.size; t.image.w = dim.w; t.image.h = dim.h;
        if (old) { try { URL.revokeObjectURL(old); } catch { /* ignore */ } }
        if (state.active === t.path) renderImageTab(t);
        log('文件外部更新，已刷新图片：' + t.path);
        return;
      }
      const data = await api('read?path=' + encodeURIComponent(t.path) + (t.abs ? '&abs=1' : ''));
      if (data.mode !== 'full') return; // 变为大文件/二进制，保持现状
      const active = state.active === t.path;
      const st = editor.scrollTop, sl = editor.scrollLeft;
      const selS = editor.selectionStart, selE = editor.selectionEnd;
      if (t.ext) {
        const v = extViewerOf(t.ext.id);
        if (v && v.reload) await v.reload(t);
        renderTabs();
        return;
      } else {
        t.content = data.content; t.original = data.content; t.dirty = false; t.mtime = data.mtime || t.mtime;
        if (active) {
          editor.value = t.content;
          renderGutter(); renderSyntax(); prepareDiff(t); updateCursor();
          if (t.wrap) measureWrap();
          editor.scrollTop = st; editor.scrollLeft = sl; gutter.scrollTop = st;
          const len = editor.value.length;
          editor.setSelectionRange(Math.min(selS, len), Math.min(selE, len));
          syncHlScroll();
        }
      }
      t.extChanged = false; t.extDeleted = false;
      renderTabs(); renderExtBanner();
      log('文件外部更新，已自动刷新：' + t.path);
      toast('已自动刷新外部修改：' + t.name);
    } catch (e) {
      log('自动刷新失败 ' + t.path + '：' + e.message, true);
    }
  }

  /** 标签栏下方的外部变动提示行（仅当前激活标签有冲突时显示）。 */
  function renderExtBanner() {
    const bar = $('ext-banner');
    if (!bar) return;
    const t = tabOf(state.active);
    const show = state.mainMode === 'file' && !!(t && (t.extChanged || t.extDeleted));
    bar.classList.toggle('hidden', !show);
    if (!show) { bar.textContent = ''; return; }
    bar.textContent = '';
    const msg = document.createElement('span');
    msg.className = 'ext-msg';
    msg.textContent = t.extDeleted
      ? '⚠ ' + t.name + ' 已在外部被删除（本窗口内容仍保留，保存将重新创建该文件）'
      : '⚠ ' + t.name + ' 已在外部刷新，本窗口有未保存修改，未自动刷新——保存前请留意覆盖风险';
    bar.appendChild(msg);
    if (!t.extDeleted) {
      const reload = document.createElement('button');
      reload.type = 'button'; reload.className = 'icon-btn txt';
      reload.textContent = '加载磁盘版本';
      reload.title = '丢弃本窗口未保存修改，改用磁盘最新内容';
      reload.addEventListener('click', async () => {
        if (!window.confirm('丢弃本窗口对 ' + t.name + ' 的未保存修改，加载磁盘最新版本？')) return;
        t.dirty = false;
        await reloadTabFromDisk(t);
      });
      bar.appendChild(reload);
    }
    const dismiss = document.createElement('button');
    dismiss.type = 'button'; dismiss.className = 'icon-btn txt';
    dismiss.textContent = '知道了';
    dismiss.title = '保留本窗口修改，关闭此提示';
    dismiss.addEventListener('click', () => { t.extChanged = false; t.extDeleted = false; renderTabs(); renderExtBanner(); });
    bar.appendChild(dismiss);
  }

  /* ---------------- 语法高亮（零依赖词法着色：按文件类型给文本着色） ----------------
     实现：与 textarea 精确重叠的只读 <pre> 层着色，textarea 文字透明只留光标；
     每种语言一组有序规则（注释/字符串/数字/关键字/类型/函数…），合并为单个交替正则一次扫描。 */

  const HL_MAX = 200000; // 超过 200KB 的可编辑文件不着色（分页视图每页 4096 字符始终着色）

  const HL_EXT = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript',
    json: 'json', html: 'html', htm: 'html', css: 'css', md: 'markdown', markdown: 'markdown',
    rb: 'ruby', py: 'python', rs: 'rust', go: 'go', java: 'java',
    c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp', cxx: 'cpp',
    erl: 'erlang', hrl: 'erlang', lua: 'lua', sh: 'shell', bash: 'shell', cmd: 'shell', bat: 'shell', ps1: 'shell',
    yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', cfg: 'ini', editorconfig: 'ini',
    sql: 'sql', sol: 'solidity', pl: 'perl', pm: 'perl', php: 'php',
    env: 'env', gitignore: 'gitignore',
  };

  // 通用词法片段（规则内一律用非捕获组，避免干扰交替正则的分组序号）
  const RX = {
    dq: /"(?:\\.|[^"\\\n])*"/,
    sq: /'(?:\\.|[^'\\\n])*'/,
    tq: /`(?:\\.|[^`\\])*`/,
    num: /\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[nN]?\b/,
    lc: /\/\/[^\n]*/,
    bc: /\/\*[\s\S]*?(?:\*\/|$)/,
    hc: /#[^\n]*/,
    fn: /\b[A-Za-z_$][\w$]*(?=\s*\()/,
    ty: /\b[A-Z][A-Za-z0-9_]*\b/,
    pu: /[{}[\]();,.]/,
    op: /=>|[+\-*\/%=<>!&|^~?:]+/,
  };
  const kwRe = (words) => new RegExp('\\b(?:' + words.trim().split(/\s+/).join('|') + ')\\b');
  const R = (re, cls) => [re.source, cls];

  const KW = {
    js: 'var let const function return if else for while do switch case default break continue new delete typeof instanceof in of class extends super this null undefined true false async await yield static get set import export from as try catch finally throw void with debugger',
    jsCtrl: 'if else for while do switch case default break continue return try catch finally throw await yield',
    ts: 'var let const function return if else for while do switch case default break continue new delete typeof instanceof in of class extends super this null undefined true false async await yield static get set import export from as try catch finally throw void interface type enum namespace declare implements readonly abstract public private protected keyof infer satisfies',
    py: 'def class return if elif else for while break continue pass import from as with try except finally raise lambda global nonlocal yield assert del in is not and or None True False async await match case self',
    pyCtrl: 'if elif else for while break continue return try except finally raise yield with match case pass',
    rb: 'def class module end if elsif else unless while until for do begin rescue ensure raise return yield break next redo retry case when then and or not nil true false self super require require_relative attr_accessor attr_reader attr_writer include extend puts print lambda proc',
    rbCtrl: 'if elsif else unless while until for do case when then break next return rescue ensure yield',
    rs: 'fn let mut const static struct enum impl trait for while loop if else match break continue return as in ref move where type use mod pub crate self super unsafe async await dyn box true false Some None Ok Err',
    rsCtrl: 'if else match for while loop break continue return',
    go: 'func package import var const type struct interface map chan go defer if else for range switch case default break continue return select fallthrough nil true false make new len cap append copy delete panic recover',
    goCtrl: 'if else for range switch case default break continue return go defer select',
    java: 'public private protected class interface enum extends implements abstract final static void int long short byte char float double boolean new return if else for while do switch case default break continue try catch finally throw throws this super null true false import package instanceof synchronized volatile transient native record var sealed permits',
    javaCtrl: 'if else for while do switch case default break continue return try catch finally throw',
    c: 'auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while NULL true false',
    cpp: 'auto break case catch char class const constexpr continue default delete do double else enum explicit extern float for friend goto if inline int long mutable namespace new noexcept operator private protected public return short signed sizeof static struct switch template this throw try typedef typename union unsigned using virtual void volatile while nullptr true false override final',
    cCtrl: 'if else for while do switch case default break continue return goto',
    erl: 'after and andalso band begin bnot bor bsl bsr bxor case catch cond div end fun if let not of or orelse receive rem try when xor module export import define record include behavior behaviour',
    lua: 'and break do else elseif end false for function goto if in local nil not or repeat return then true until while self',
    luaCtrl: 'if then else elseif for while do repeat until break return end',
    sh: 'if then else elif fi for while until do done case esac in function select time coproc exit return break continue local export readonly declare set unset shift source alias echo cd eval exec trap',
    sql: 'select from where insert into values update set delete create table alter drop index view join inner left right full outer on as and or not null is in between like order by group having limit offset distinct union all exists case when then else end primary key foreign references default constraint begin commit rollback transaction grant revoke',
    sol: 'pragma solidity contract library interface struct enum mapping function modifier event constructor return returns if else for while do break continue new delete emit revert require assert memory storage calldata public private internal external pure view payable virtual override immutable constant anonymous indexed address bool string uint int bytes true false',
    php: 'function class interface trait extends implements abstract final public private protected static var const new return if else elseif foreach for while do switch case default break continue try catch finally throw echo print include require include_once require_once namespace use as instanceof null true false array list isset unset empty global',
    perl: 'my our local sub if elsif else unless while until for foreach do last next redo return shift unshift push pop splice join split grep map sort keys values each defined undef ref bless package use require no qw qq qx die warn print printf chomp chop length substr index',
  };

  /** 各语言规则表：按优先级排序，先匹配先着色。 */
  const HL_DEFS = {};
  function defLang(id, rules, flags) {
    HL_DEFS[id] = { re: new RegExp(rules.map((r) => '(' + r[0] + ')').join('|'), flags || 'gm'), cls: rules.map((r) => r[1]) };
  }
  const cFamily = (kw, ctrl, extra) => [
    R(RX.lc, 'comment'), R(RX.bc, 'comment'),
    ...(extra || []),
    R(RX.dq, 'string'), R(RX.sq, 'string'), R(RX.num, 'number'),
    R(kwRe(ctrl), 'control'), R(kwRe(kw), 'keyword'),
    R(RX.fn, 'function'), R(RX.ty, 'type'), R(RX.pu, 'punct'), R(RX.op, 'operator'),
  ];
  defLang('javascript', cFamily(KW.js, KW.jsCtrl, [R(RX.tq, 'string'), R(/\b(?:true|false|null|undefined|NaN|Infinity)\b/, 'constant')]));
  defLang('typescript', cFamily(KW.ts, KW.jsCtrl, [R(RX.tq, 'string'), R(/\b(?:true|false|null|undefined|NaN|Infinity)\b/, 'constant'), R(/@[A-Za-z_$][\w$]*/, 'decorator')]));
  defLang('solidity', cFamily(KW.sol, KW.jsCtrl, [R(RX.tq, 'string')]));
  defLang('java', cFamily(KW.java, KW.javaCtrl, [R(/@[A-Za-z_]\w*/, 'decorator'), R(/\b(?:true|false|null)\b/, 'constant')]));
  defLang('c', cFamily(KW.c, KW.cCtrl, [R(/^\s*#\s*\w+[^\n]*/m, 'decorator'), R(/\b(?:NULL|true|false)\b/, 'constant')]));
  defLang('cpp', cFamily(KW.cpp, KW.cCtrl, [R(/^\s*#\s*\w+[^\n]*/m, 'decorator'), R(/\b(?:nullptr|true|false)\b/, 'constant')]));
  defLang('go', cFamily(KW.go, KW.goCtrl, [R(RX.tq, 'string'), R(/\b(?:nil|true|false|iota)\b/, 'constant')]));
  defLang('rust', cFamily(KW.rs, KW.rsCtrl, [
    R(/#!?\[[^\]\n]*\]/, 'decorator'), R(/\b[a-z_]\w*!/, 'macro'),
    R(/'(?:\\.|[^\\'])'/, 'string'), R(/'[A-Za-z_]\w*/, 'lifetime'),
    R(/\b(?:true|false|Some|None|Ok|Err)\b/, 'constant'),
  ]));
  defLang('python', [
    R(RX.hc, 'comment'),
    R(/"""[\s\S]*?(?:"""|$)/, 'string'), R(/'''[\s\S]*?(?:'''|$)/, 'string'),
    R(/[fFrRbBuU]{0,2}"(?:\\.|[^"\\\n])*"/, 'string'), R(/[fFrRbBuU]{0,2}'(?:\\.|[^'\\\n])*'/, 'string'),
    R(/@[\w.]+/, 'decorator'), R(RX.num, 'number'),
    R(kwRe(KW.pyCtrl), 'control'), R(kwRe(KW.py), 'keyword'),
    R(/\b(?:None|True|False|self|cls)\b/, 'constant'),
    R(RX.fn, 'function'), R(RX.ty, 'type'), R(RX.pu, 'punct'), R(RX.op, 'operator'),
  ]);
  defLang('ruby', [
    R(/^=begin[\s\S]*?(?:^=end|$)/m, 'comment'), R(RX.hc, 'comment'),
    R(RX.dq, 'string'), R(RX.sq, 'string'), R(/:(?:[A-Za-z_]\w*|"(?:\\.|[^"\\\n])*")/, 'atom'),
    R(/@{1,2}[A-Za-z_]\w*/, 'variable'), R(/\$[A-Za-z_]\w*/, 'variable'),
    R(RX.num, 'number'), R(kwRe(KW.rbCtrl), 'control'), R(kwRe(KW.rb), 'keyword'),
    R(/\b(?:nil|true|false|self)\b/, 'constant'),
    R(RX.fn, 'function'), R(RX.ty, 'type'), R(RX.pu, 'punct'), R(RX.op, 'operator'),
  ]);
  defLang('erlang', [
    R(/%[^\n]*/, 'comment'), R(RX.dq, 'string'),
    R(kwRe(KW.erl), 'keyword'),
    R(/\b[A-Z_]\w*/, 'variable'), R(/\b[a-z][\w@]*/, 'atom'),
    R(RX.num, 'number'),
    R(RX.fn, 'function'), R(RX.pu, 'punct'), R(RX.op, 'operator'),
  ]);
  defLang('lua', [
    R(/--\[\[[\s\S]*?(?:\]\]|$)/, 'comment'), R(/--[^\n]*/, 'comment'),
    R(/\[\[[\s\S]*?(?:\]\]|$)/, 'string'), R(RX.dq, 'string'), R(RX.sq, 'string'),
    R(RX.num, 'number'), R(kwRe(KW.luaCtrl), 'control'), R(kwRe(KW.lua), 'keyword'),
    R(/\b(?:nil|true|false|self)\b/, 'constant'),
    R(RX.fn, 'function'), R(RX.ty, 'type'), R(RX.pu, 'punct'), R(RX.op, 'operator'),
  ]);
  defLang('shell', [
    R(RX.hc, 'comment'), R(RX.dq, 'string'), R(RX.sq, 'string'),
    R(/\$\{[^}]*\}|\$[A-Za-z_]\w*|\$[@*#?$!0-9]/, 'variable'),
    R(RX.num, 'number'), R(kwRe(KW.sh), 'keyword'),
    R(RX.fn, 'function'), R(RX.op, 'operator'),
  ]);
  defLang('sql', [
    R(/--[^\n]*/, 'comment'), R(RX.bc, 'comment'),
    R(RX.sq, 'string'), R(RX.dq, 'string'), R(RX.num, 'number'),
    R(kwRe(KW.sql), 'keyword'), R(RX.fn, 'function'), R(RX.pu, 'punct'), R(RX.op, 'operator'),
  ], 'gmi');
  defLang('php', [
    R(RX.lc, 'comment'), R(RX.hc, 'comment'), R(RX.bc, 'comment'),
    R(RX.dq, 'string'), R(RX.sq, 'string'), R(/\$[A-Za-z_]\w*/, 'variable'),
    R(RX.num, 'number'), R(kwRe(KW.php), 'keyword'),
    R(RX.fn, 'function'), R(RX.ty, 'type'), R(RX.pu, 'punct'), R(RX.op, 'operator'),
  ]);
  defLang('perl', [
    R(RX.hc, 'comment'), R(/^__[A-Z]+__[\s\S]*$/m, 'comment'),
    R(RX.dq, 'string'), R(RX.sq, 'string'), R(/[$@%][A-Za-z_]\w*/, 'variable'),
    R(RX.num, 'number'), R(kwRe(KW.perl), 'keyword'),
    R(RX.fn, 'function'), R(RX.pu, 'punct'), R(RX.op, 'operator'),
  ]);
  defLang('json', [
    R(/"(?:\\.|[^"\\])*"(?=\s*:)/, 'property'), R(RX.dq, 'string'),
    R(RX.num, 'number'), R(/\b(?:true|false|null)\b/, 'constant'), R(RX.pu, 'punct'),
  ]);
  defLang('yaml', [
    R(RX.hc, 'comment'), R(/^\s*[\w.-]+(?=\s*:)/m, 'property'),
    R(RX.dq, 'string'), R(RX.sq, 'string'),
    R(/[&*][A-Za-z_]\w*/, 'variable'), R(/!![\w/]+/, 'decorator'),
    R(RX.num, 'number'), R(/\b(?:true|false|null|yes|no|on|off)\b/, 'constant'),
    R(/^\s*-\s/m, 'marker'),
  ]);
  defLang('toml', [
    R(RX.hc, 'comment'), R(/^\s*\[[^\]\n]+\]/m, 'section'),
    R(/^\s*[\w.-]+(?=\s*=)/m, 'property'),
    R(/"""[\s\S]*?(?:"""|$)/, 'string'), R(/'''[\s\S]*?(?:'''|$)/, 'string'),
    R(RX.dq, 'string'), R(RX.sq, 'string'),
    R(/\b\d{4}-\d{2}-\d{2}(?:[T ][\d:.+-]+)?\b/, 'number'), R(RX.num, 'number'),
    R(/\b(?:true|false)\b/, 'constant'),
  ]);
  defLang('ini', [
    R(/[;#][^\n]*/, 'comment'), R(/^\s*\[[^\]\n]+\]/m, 'section'),
    R(/^\s*[\w.-]+(?=\s*=)/m, 'property'),
    R(RX.dq, 'string'), R(RX.sq, 'string'), R(RX.num, 'number'),
    R(/\b(?:true|false|yes|no|on|off)\b/, 'constant'),
  ]);
  defLang('env', [
    R(RX.hc, 'comment'), R(/^\s*(?:export\s+)?[A-Za-z_]\w*(?=\s*=)/m, 'property'),
    R(RX.dq, 'string'), R(RX.sq, 'string'), R(/\$\{[^}]*\}|\$[A-Za-z_]\w*/, 'variable'), R(RX.num, 'number'),
  ]);
  defLang('gitignore', [R(RX.hc, 'comment'), R(/^!.*$/m, 'control'), R(/[*?]/, 'operator')]);
  defLang('html', [
    R(/<!--[\s\S]*?(?:-->|$)/, 'comment'), R(/<!DOCTYPE[^>]*>/i, 'decorator'),
    R(/<\/?[A-Za-z][\w:-]*/, 'tag'), R(/\/?>/, 'tag'),
    R(/\b[A-Za-z_:][\w:.-]*(?=\s*=)/, 'attr'),
    R(RX.dq, 'string'), R(RX.sq, 'string'), R(/&[A-Za-z#0-9]+;/, 'constant'),
  ]);
  defLang('css', [
    R(RX.bc, 'comment'), R(/@[\w-]+/, 'keyword'),
    R(RX.dq, 'string'), R(RX.sq, 'string'),
    R(/#[0-9a-fA-F]{3,8}\b/, 'number'),
    R(/[.#][\w-]+|::?[\w-]+/, 'selector'),
    R(/[\w-]+(?=\s*:)/, 'property'),
    R(/!important/, 'control'),
    R(/\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|vmin|vmax|s|ms|deg|fr|ch)?\b/, 'number'),
    R(RX.pu, 'punct'),
  ]);
  defLang('markdown', [
    R(/^```[\s\S]*?(?:\n```[^\n]*|$)/m, 'code'),
    R(/^#{1,6}[^\n]*/m, 'heading'),
    R(/^>[^\n]*/m, 'quote'),
    R(/^\s*(?:[-*+]|\d+\.)\s/m, 'marker'),
    R(/^\s*(?:---+|\*\*\*+|___+)\s*$/m, 'marker'),
    R(/`[^`\n]+`/, 'code'),
    R(/\*\*[^*\n]+\*\*|__[^_\n]+__/, 'bold'),
    R(/\*[^*\n]+\*|_[^_\n]+_/, 'italic'),
    R(/!?\[[^\]\n]*\]\([^)\n]*\)/, 'link'),
    R(/https?:\/\/[^\s)]+/, 'link'),
  ]);

  /** 词法扫描 → 着色 HTML（未匹配片段按原样转义输出）。 */
  function hlHtml(text, lang) {
    const def = HL_DEFS[lang];
    if (!def) return esc(text);
    const re = def.re;
    re.lastIndex = 0;
    let out = '';
    let pos = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m.index > pos) out += esc(text.slice(pos, m.index));
      let ci = -1;
      for (let i = 1; i < m.length; i++) { if (m[i] !== undefined) { ci = i - 1; break; } }
      const c = ci >= 0 ? def.cls[ci] : '';
      out += c ? '<span class="tk-' + c + '">' + esc(m[0]) + '</span>' : esc(m[0]);
      pos = m.index + m[0].length;
      if (!m[0].length) re.lastIndex++;
    }
    out += esc(text.slice(pos));
    return out;
  }

  /** 当前标签是否着色：超大可编辑文件除外。 */
  function syntaxLangFor(t) {
    if (!t) return '';
    return HL_EXT[extOf(t.name || t.path)] || '';
  }

  function renderSyntax() {
    const layer = $('syntax-hl');
    const t = tabOf(state.active);
    const lang = syntaxLangFor(t);
    const val = editor.value;
    const on = !!lang && state.mainMode === 'file' && val.length <= HL_MAX;
    editor.classList.toggle('hl-on', on);
    if (!on) {
      layer.classList.add('hidden');
      if (layer._val !== null && layer._val !== undefined) { hlInner(layer).textContent = ''; layer._val = null; }
      return;
    }
    if (layer._val !== val || layer._lang !== lang) {
      hlInner(layer).innerHTML = hlHtml(val, lang) + '\n';
      layer._val = val;
      layer._lang = lang;
    }
    layer.classList.remove('hidden');
    syncHlBox();
  }

  let hlTimer = 0;
  function scheduleSyntax() { clearTimeout(hlTimer); hlTimer = setTimeout(renderSyntax, 90); }

  /* ---------------- 大文件 / 二进制：只读分页导航 ---------------- */

  /** 解析页码/偏移输入：支持十进制与 0x 十六进制；非法返回 null。 */
  function parseNum(v) {
    v = String(v == null ? '' : v).trim();
    if (!v) return null;
    const n = /^0x/i.test(v) ? parseInt(v, 16) : parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  }

  /* ---------------- 大文件：只读分页导航（HEX 已由 hex-viewer 扩展接管） ---------------- */

  function sliceMeta(t) {
    const s = t.slice;
    const pageSize = 4096;   // 大文本每页字符数
    const total = s.totalChars || 0;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    return { pageSize, total, pages };
  }

  /** 渲染分页导航条（在 activateTab / 翻页后调用）。 */
  function renderPageNav() {
    const t = tabOf(state.active);
    if (!t || !t.slice) { $('pagenav').classList.add('hidden'); return; }
    const s = t.slice;
    const m = sliceMeta(t);
    $('pagenav').classList.remove('hidden');
    $('pn-badge').textContent = '大文件只读 · 每页 ' + m.pageSize + ' 字符';
    const page = Math.floor(s.offset / m.pageSize) + 1;
    $('pn-page').value = String(page);
    $('pn-pages').textContent = String(m.pages);
    $('pn-offset').value = String(s.offset);
    $('pn-total').textContent = m.total.toLocaleString();
    $('pn-unit').textContent = '字符';
  }

  /** 加载分页：target 为 {first|last|rel|page|offset} 之一。 */
  async function sliceGoto(t, target) {
    if (!t || !t.slice || t.slice._busy) return;
    const m = sliceMeta(t);
    if (!m.total) { toast('空文件'); return; }
    let pos = t.slice.offset;
    if (target.first) pos = 0;
    else if (target.last) pos = (m.pages - 1) * m.pageSize;
    else if (target.rel) pos = t.slice.offset + target.rel * m.pageSize;
    else if (target.page !== undefined) pos = (Math.max(1, Math.min(target.page, m.pages)) - 1) * m.pageSize;
    else if (target.offset !== undefined) pos = Math.max(0, Math.min(target.offset, m.total - 1));
    if (pos >= m.total) pos = (m.pages - 1) * m.pageSize;
    if (pos === t.slice.offset && !target.force) { renderPageNav(); return; }
    t.slice._busy = true;
    try {
      if (t.slice.local) {
        // 拖放标签：本地 File 流式读取，不经过服务端
        const s = t.slice;
        const content = await localTextPage(s.file, s.idx, s.enc, pos, m.pageSize);
        s.offset = pos;
        s.content = content;
        t.content = content;
        if (state.active === t.path) {
          editor.value = content;
          renderGutter();
          renderPageNav();
          renderSyntax();
          updateCursor();
          editor.scrollTop = 0; editor.scrollLeft = 0; gutter.scrollTop = 0;
        }
        return;
      }
      const data = await api('read?path=' + encodeURIComponent(t.path) + '&offset=' + pos + (t.abs ? '&abs=1' : ''));
      if (data.mode === 'full') return; // 文件变小/变文本了，忽略
      t.slice.offset = data.charStart !== undefined ? data.charStart : data.offset;
      if (data.totalChars) t.slice.totalChars = data.totalChars;
      t.slice.content = data.content;
      t.content = data.content;
      if (state.active === t.path) {
        editor.value = data.content;
        renderGutter();
        renderPageNav();
        renderSyntax();
        updateCursor();
        editor.scrollTop = 0; editor.scrollLeft = 0; gutter.scrollTop = 0;
      }
    } catch (e) {
      toast('翻页失败：' + e.message);
      log('翻页失败 ' + t.path + '：' + e.message, true);
    } finally {
      t.slice._busy = false;
    }
  }

  /** 「跳转」按钮 / 回车：比较页码与偏移输入框哪个被改过。 */
  function pageNavJump(prefer) {
    const t = tabOf(state.active);
    if (!t || !t.slice) return;
    const m = sliceMeta(t);
    const curPage = String(Math.floor(t.slice.offset / m.pageSize) + 1);
    const curOff = String(t.slice.offset);
    const pgChanged = $('pn-page').value.trim() !== curPage && $('pn-page').value.trim() !== '';
    const offChanged = $('pn-offset').value.trim().toLowerCase() !== curOff.toLowerCase() && $('pn-offset').value.trim() !== '';
    if (prefer === 'page' || (prefer !== 'offset' && pgChanged)) {
      const p = parseNum($('pn-page').value);
      if (p !== null) sliceGoto(t, { page: p });
      else toast('页码无效');
    } else if (prefer === 'offset' || offChanged) {
      const o = parseNum($('pn-offset').value);
      if (o !== null) sliceGoto(t, { offset: o });
      else toast('偏移无效（支持十进制或 0x 十六进制）');
    } else {
      toast('请先修改页码或偏移量，再点「跳转」');
    }
  }


  /* ---------------- Git 源代码管理（仓库识别 / 变更列表 / 历史懒加载） ---------------- */

  async function loadGitStatus(withScm) {
    try {
      const [info, status] = await Promise.all([api('git/info'), api('git/status')]);
      state.git.info = info;
      const changes = {};
      (status.changes || []).forEach((c) => { changes[c.path] = c.status; });
      state.git.changes = changes;
      state.git.dirStatus = computeDirStatus(changes);
      state.git.loaded = !!info.isRepo;
    } catch (e) {
      state.git.loaded = false;
      state.git.info = { gitAvailable: false, isRepo: false };
    }
    renderTree();
    if (withScm) renderScmView();
    const t = tabOf(state.active);
    if (t && !t.slice && !t.dropped && !t.gitDeleted) prepareDiff(t);
  }

  async function loadScm() {
    await loadGitStatus(true);
    if (state.git.info && state.git.info.isRepo) {
      state.git.log = [];
      state.git.logSkip = 0;
      state.git.logHasMore = false;
      await loadGitLog(true);
    } else {
      renderScmLog();
    }
  }

  async function loadGitLog(reset) {
    if (state.git.logLoading) return;
    state.git.logLoading = true;
    try {
      const r = await api('git/log?skip=' + state.git.logSkip + '&limit=30');
      const commits = r.commits || [];
      state.git.log = reset ? commits : state.git.log.concat(commits);
      state.git.logSkip += commits.length;
      state.git.logHasMore = !!r.hasMore;
    } catch (e) {
      log('加载 git 历史失败：' + e.message, true);
    } finally {
      state.git.logLoading = false;
      renderScmLog();
    }
  }

  function fmtGitDate(iso) {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(iso || ''));
    return m ? m[1] + ' ' + m[2] : String(iso || '');
  }

  function renderScmView() {
    const info = state.git.info;
    const repo = $('scm-repo');
    repo.textContent = '';
    const line = (cls, text) => { const d = document.createElement('div'); if (cls) d.className = cls; d.textContent = text; repo.appendChild(d); };
    if (!info) { repo.textContent = '检测中…'; }
    else if (!info.gitAvailable) { repo.textContent = '未检测到 git 命令（安装 git 并加入 PATH 后点 ↻ 刷新）'; }
    else if (!info.isRepo) { repo.textContent = '当前工作区不是 git 仓库（在仓库目录内设为工作区即可识别）'; }
    else {
      line('scm-branch', '⎇ ' + info.branch + '  ·  ' + (info.headShort || ''));
      if (info.remote) line('scm-dim', '远程 ' + info.remote);
      line('scm-dim', '仓库 ' + info.root + (info.prefix ? '（工作区 = ' + info.prefix + '/）' : ''));
      if (info.userName) line('scm-dim', '提交者 ' + info.userName + (info.userEmail ? ' <' + info.userEmail + '>' : ''));
    }
    const box = $('scm-changes');
    box.textContent = '';
    const entries = Object.keys(state.git.changes).sort();
    $('scm-changes-title').textContent = '更改（' + entries.length + '）';
    if (!entries.length) {
      const e = document.createElement('div');
      e.className = 'scm-empty';
      e.textContent = state.git.loaded ? '工作区干净，没有未提交的变更' : '—';
      box.appendChild(e);
    }
    entries.forEach((p) => {
      const s = state.git.changes[p];
      const it = document.createElement('div');
      it.className = 'scm-item';
      it.title = (GIT_LABEL[s] || s) + '：' + p + '（点击查看差异）';
      const badge = document.createElement('span');
      badge.className = 'scm-badge git-' + s;
      badge.textContent = GIT_LETTER[s] || 'M';
      const nm = document.createElement('span');
      nm.className = 'scm-name git-' + s;
      nm.textContent = p.split('/').pop();
      const dir = document.createElement('span');
      dir.className = 'scm-path';
      dir.textContent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      it.append(badge, nm, dir);
      it.addEventListener('click', () => openGitChange(p, s));
      box.appendChild(it);
    });
    renderScmLog();
  }

  function renderScmLog() {
    const box = $('scm-log');
    box.textContent = '';
    if (!state.git.info || !state.git.info.isRepo) {
      const e = document.createElement('div');
      e.className = 'scm-empty';
      e.textContent = '—';
      box.appendChild(e);
      $('scm-more').classList.add('hidden');
      return;
    }
    if (!state.git.log.length) {
      const e = document.createElement('div');
      e.className = 'scm-empty';
      e.textContent = state.git.logLoading ? '加载中…' : '暂无提交历史';
      box.appendChild(e);
    }
    state.git.log.forEach((c) => {
      const row = document.createElement('div');
      row.className = 'scm-commit';
      row.title = c.hash + '\n' + c.author + ' · ' + fmtGitDate(c.date) + '\n' + c.subject + '\n（点击展开变更文件）';
      const top = document.createElement('div');
      top.className = 'scm-commit-top';
      const hash = document.createElement('span');
      hash.className = 'scm-hash';
      hash.textContent = c.short;
      const subj = document.createElement('span');
      subj.className = 'scm-subject';
      subj.textContent = c.subject;
      top.append(hash, subj);
      const meta = document.createElement('div');
      meta.className = 'scm-meta';
      meta.textContent = c.author + ' · ' + fmtGitDate(c.date);
      const files = document.createElement('div');
      files.className = 'scm-commit-files hidden';
      row.append(top, meta, files);
      row.addEventListener('click', async () => {
        if (!files.classList.contains('hidden')) { files.classList.add('hidden'); return; }
        files.classList.remove('hidden');
        if (files._loaded) return;
        files.textContent = '加载中…';
        try {
          const r = await api('git/commit?hash=' + encodeURIComponent(c.hash));
          files.textContent = '';
          (r.files || []).forEach((f) => {
            const it = document.createElement('div');
            it.className = 'scm-item';
            const badge = document.createElement('span');
            badge.className = 'scm-badge git-' + f.status;
            badge.textContent = GIT_LETTER[f.status] || 'M';
            const nm = document.createElement('span');
            nm.className = 'scm-name git-' + f.status;
            nm.textContent = f.path;
            it.append(badge, nm);
            it.addEventListener('click', (ev) => { ev.stopPropagation(); openGitChange(f.path, f.status); });
            files.appendChild(it);
          });
          if (!(r.files || []).length) files.textContent = '（该提交未涉及工作区内的文件）';
          files._loaded = true;
        } catch (e) {
          files.textContent = '加载失败：' + e.message;
        }
      });
      box.appendChild(row);
    });
    $('scm-more').classList.toggle('hidden', !state.git.logHasMore);
  }

  /** 点击变更文件：删除文件读 HEAD 基线（只读），其余打开工作区文件并定位首处差异。 */
  async function openGitChange(path, status) {
    if (status === 'deleted') { await openGitDeleted(path); return; }
    await openFile(path);
    const t = tabOf(path);
    if (t) {
      await prepareDiff(t);
      revealFirstChange(t);
    }
  }

  /** 打开已删除文件：显示 HEAD 原版本（只读），整文件标红。 */
  async function openGitDeleted(path) {
    const existing = tabOf(path);
    if (existing) { activateTab(path); return; }
    try {
      const r = await api('git/show?path=' + encodeURIComponent(path));
      if (!r.exists) { toast('该文件在 HEAD 中不存在：' + path); return; }
      const baseLines = splitLines(r.content);
      const t = {
        path, name: path.split('/').pop(), content: r.content, original: r.content, dirty: false, gitDeleted: true,
        diff: {
          status: 'deleted', base: r.content, baseLines, curLines: [],
          ops: [], hunks: [{ kind: 'del', curStart: 0, curEnd: 0, baseStart: 0, baseEnd: baseLines.length, delLeft: baseLines.length }],
          markers: {}, _content: r.content, _status: 'deleted', _v: ++diffSeq,
        },
      };
      // 整文件删除：每一行都挂红色删除标记
      for (let i = 0; i < baseLines.length; i++) t.diff.markers[i] = { types: { del: true }, hunks: [0] };
      if (r.encoding) t.encoding = r.encoding;
      state.tabs.push(t);
      activateTab(path);
      persistTabs();
      log('打开已删除文件（HEAD 基线，只读）' + path);
      toast('已删除文件：' + t.name + '（显示 HEAD 原版本，只读）');
    } catch (e) {
      toast('打开失败：' + e.message);
      log('打开已删除文件失败 ' + path + '：' + e.message, true);
    }
  }

  /* ---------------- 行级差异（绿增 / 红删 / 黄改）与版本对比 ---------------- */

  let diffSeq = 0;
  function splitLines(s) { return String(s == null ? '' : s).length ? String(s).split('\n') : []; }

  /** Myers 差分（贪心 + 回溯）；输入为裁剪公共前后缀后的中段行数组。 */
  function myersDiff(a, b) {
    const N = a.length, M = b.length, MAX = N + M;
    const off = MAX;
    const v = new Int32Array(2 * MAX + 2);
    const trace = [];
    let found = false;
    for (let d = 0; d <= MAX && !found; d++) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        let x;
        if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
        else x = v[off + k - 1] + 1;
        let y = x - k;
        while (x < N && y < M && a[x] === b[y]) { x++; y++; }
        v[off + k] = x;
        if (x >= N && y >= M) { found = true; break; }
      }
    }
    const ops = [];
    let x = N, y = M;
    for (let d = trace.length - 1; d >= 0; d--) {
      const vv = trace[d];
      const k = x - y;
      let prevK;
      if (k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1])) prevK = k + 1;
      else prevK = k - 1;
      const prevX = vv[off + prevK];
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) { ops.push({ t: 'eq' }); x--; y--; }
      if (d > 0) {
        if (x === prevX) { ops.push({ t: 'ins', b: y - 1 }); y--; }
        else { ops.push({ t: 'del', a: x - 1 }); x--; }
      }
    }
    ops.reverse();
    return ops;
  }

  /** 计算行级差异：ops[i] = eq/add/mod（当前文件每行）；hunks 供对比模态定位。 */
  function computeLineDiff(baseText, curText) {
    const a = splitLines(baseText), b = splitLines(curText);
    let pre = 0;
    while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    let suf = 0;
    while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
    const am = a.slice(pre, a.length - suf), bm = b.slice(pre, b.length - suf);
    const ops = new Array(b.length).fill('eq');
    const hunks = [];
    if (am.length || bm.length) {
      let steps;
      if (am.length + bm.length > 1500) {
        // 超大中段：整段视为修改（避免 Myers 轨迹内存膨胀）
        steps = [];
        for (let i = 0; i < am.length; i++) steps.push({ t: 'del', a: i });
        for (let i = 0; i < bm.length; i++) steps.push({ t: 'ins', b: i });
      } else {
        steps = myersDiff(am, bm);
      }
      let i = 0, cb = pre;
      while (i < steps.length) {
        if (steps[i].t === 'eq') { cb++; i++; continue; }
        let j = i;
        const dels = [], inss = [];
        while (j < steps.length && steps[j].t !== 'eq') {
          if (steps[j].t === 'del') dels.push(pre + steps[j].a);
          else inss.push(pre + steps[j].b);
          j++;
        }
        const paired = Math.min(dels.length, inss.length);
        for (let k = 0; k < paired; k++) ops[inss[k]] = 'mod';
        for (let k = paired; k < inss.length; k++) ops[inss[k]] = 'add';
        const kind = dels.length && inss.length ? 'mod' : (inss.length ? 'add' : 'del');
        hunks.push({
          kind,
          baseStart: dels.length ? dels[0] : (inss.length ? inss[0] : cb),
          baseEnd: dels.length ? dels[dels.length - 1] + 1 : (inss.length ? inss[inss.length - 1] + 1 : cb),
          curStart: inss.length ? inss[0] : cb,
          curEnd: inss.length ? inss[inss.length - 1] + 1 : cb,
          delLeft: dels.length - paired,
        });
        cb += inss.length;
        i = j;
      }
    }
    return { ops, hunks, baseLines: a, curLines: b };
  }

  /** 行号旁标记：add/mod 按行；删除挂在删除处后一行（红色 −）。 */
  function buildMarkers(d) {
    const m = {};
    const ensure = (i) => (m[i] = m[i] || { types: {}, hunks: [] });
    d.ops.forEach((op, i) => { if (op === 'add' || op === 'mod') ensure(i).types[op] = true; });
    d.hunks.forEach((h, hi) => {
      const s = h.curStart, e = Math.max(h.curEnd, h.curStart + 1);
      for (let i = s; i < e && i < d.curLines.length; i++) { const en = ensure(i); if (!en.hunks.includes(hi)) en.hunks.push(hi); }
      if (h.kind === 'del' || h.delLeft > 0) {
        const line = Math.min(h.curStart, Math.max(0, d.curLines.length - 1));
        const en = ensure(line);
        en.types.del = true;
        if (!en.hunks.includes(hi)) en.hunks.push(hi);
      }
    });
    return m;
  }

  /** 为当前标签准备行级 diff（基线 = git show HEAD:path）。 */
  async function prepareDiff(t) {
    if (!t || t.slice || t.dropped || t.gitDeleted || t.image || t.ext || t.card) return;
    if (!state.git.loaded || !state.git.info || !state.git.info.isRepo) {
      if (t.diff) { t.diff = null; if (state.active === t.path) renderGutter(); }
      return;
    }
    const status = state.git.changes[t.path];
    if (!status) {
      if (t.diff) { t.diff = null; if (state.active === t.path) renderGutter(); }
      return;
    }
    if (t.diff && t.diff._content === t.content && t.diff._status === status) return;
    try {
      let base = '';
      if (status !== 'added') {
        const r = await api('git/show?path=' + encodeURIComponent(t.path));
        if (r.exists && r.binary) {
          t.diff = { status, ops: [], hunks: [], binary: true, _content: t.content, _status: status, _v: ++diffSeq };
          if (state.active === t.path) renderGutter();
          return;
        }
        if (r.exists) base = r.content;
      }
      const d = computeLineDiff(base, t.content);
      d.status = status;
      d.base = base;
      d._content = t.content;
      d._status = status;
      d._v = ++diffSeq;
      d.markers = buildMarkers(d);
      t.diff = d;
      if (state.active === t.path) renderGutter();
    } catch (e) {
      log('差异计算失败 ' + t.path + '：' + e.message, true);
    }
  }

  let diffTimer = 0;
  function scheduleDiff() {
    clearTimeout(diffTimer);
    diffTimer = setTimeout(() => { const t = tabOf(state.active); if (t) prepareDiff(t); }, 350);
  }

  function revealFirstChange(t) {
    if (!t || !t.diff || !t.diff.markers) return;
    const lines = Object.keys(t.diff.markers).map(Number).sort((a, b) => a - b);
    if (!lines.length) return;
    const lh = parseFloat(getComputedStyle(editor).lineHeight) || 22;
    editor.scrollTop = Math.max(0, lineTop(Math.max(0, lines[0] - 2)));
    gutter.scrollTop = editor.scrollTop;
    syncHlScroll();
  }

  /* ---------------- 版本对比模态（原版本 / 新版本 双按钮切换） ---------------- */

  const diffState = { t: null, hunk: 0, side: 'new' };

  function openDiffModal(t, hi) {
    if (!t || !t.diff || !t.diff.hunks || !t.diff.hunks.length) { toast('该文件没有可对比的行级差异'); return; }
    diffState.t = t;
    diffState.hunk = Math.max(0, Math.min(hi || 0, t.diff.hunks.length - 1));
    diffState.side = t.gitDeleted ? 'old' : 'new';
    $('diff-modal').classList.remove('hidden');
    renderDiffModal();
  }

  function renderDiffModal() {
    const t = diffState.t;
    if (!t || !t.diff) return;
    const d = t.diff, h = d.hunks[diffState.hunk];
    const old = diffState.side === 'old';
    $('diff-old').classList.toggle('active', old);
    $('diff-new').classList.toggle('active', !old);
    $('diff-title').textContent = t.name + ' · ' + (h.kind === 'add' ? '新增' : h.kind === 'del' ? '删除' : '修改') + '（第 ' + (diffState.hunk + 1) + '/' + d.hunks.length + ' 处）';
    const view = $('diff-view');
    view.textContent = '';
    const CTX = 3;
    const lines = old ? d.baseLines : d.curLines;
    let start, end;
    if (old) {
      const anchor = h.kind === 'add' ? h.baseStart : h.baseStart;
      start = Math.max(0, anchor - CTX);
      end = Math.min(lines.length, (h.kind === 'add' ? h.baseStart : h.baseEnd) + CTX);
    } else {
      start = Math.max(0, h.curStart - CTX);
      end = Math.min(lines.length, Math.max(h.curEnd, h.curStart + 1) + CTX);
      if (h.kind === 'del') end = Math.min(lines.length, h.curStart + CTX);
    }
    for (let i = start; i < end; i++) {
      const row = document.createElement('div');
      let cls = 'ctx';
      if (old) {
        if (h.kind !== 'add' && i >= h.baseStart && i < h.baseEnd) cls = h.kind === 'del' ? 'del' : 'mod';
      } else {
        const op = d.ops[i];
        if (op === 'add') cls = 'add';
        else if (op === 'mod') cls = 'mod';
      }
      row.className = 'diff-line ' + cls;
      const ln = document.createElement('span');
      ln.className = 'diff-ln';
      ln.textContent = i + 1;
      row.appendChild(ln);
      row.appendChild(document.createTextNode(lines[i] === undefined ? '' : lines[i]));
      view.appendChild(row);
    }
    if (!view.childNodes.length) {
      const e = document.createElement('div');
      e.className = 'diff-line ctx';
      e.textContent = '（该版本此处无内容）';
      view.appendChild(e);
    }
    $('diff-tip').textContent = old
      ? '原版本 = HEAD 基线（git show HEAD:' + t.path + '）· 红=删除 黄=修改'
      : '新版本 = 当前工作区内容' + (t.dirty ? '（含未保存修改）' : '') + ' · 绿=新增 黄=修改';
  }

  /* ---------------- 文件操作 ---------------- */

  async function createEntry(kind) {
    const sel = activeDirForCreate();
    const name = window.prompt('在 ' + (sel || 'workspace 根目录') + ' 下新建' + (kind === 'dir' ? '文件夹' : '文件') + '：输入名称', kind === 'dir' ? '新文件夹' : 'note.js');
    if (!name) return;
    const full = (sel ? sel + '/' : '') + name.replace(/^[\\/]+|[\\/]+$/g, '');
    try {
      await api('create', { method: 'POST', body: JSON.stringify({ path: full, kind }) });
      log('新建 ' + (kind === 'dir' ? '[目录] ' : '') + full);
      await refreshTree(true);
      if (kind === 'file') { openFile(full); }
      toast('已创建 ' + name);
    } catch (e) {
      toast(e.message);
      log('新建失败 ' + full + '：' + e.message, true);
    }
  }

  function activeDirForCreate() {
    // 右键/选中逻辑简化：新建落在当前激活文件所在目录或根
    if (state.active) return state.active.split('/').slice(0, -1).join('/');
    return '';
  }

  async function renamePath(from, suggested) {
    const to = window.prompt('重命名 ' + from + ' 为：', suggested || from);
    if (!to || to === from) return;
    try {
      await api('rename', { method: 'POST', body: JSON.stringify({ from, to }) });
      log('重命名 ' + from + ' → ' + to);
      const t = tabOf(from);
      if (t) {
        t.path = to; t.name = to.split('/').pop();
        if (state.active === from) { state.active = to; renderBreadcrumb(to); $('st-lang').textContent = langOf(to); }
      }
      persistTabs();
      await refreshTree(true);
      toast('已重命名');
    } catch (e) {
      toast(e.message);
      log('重命名失败：' + e.message, true);
    }
  }

  async function deletePath(path) {
    const t = tabOf(path);
    const warn = t && t.dirty ? '\n\n注意：该文件有未保存的修改，删除的是最近一次保存的版本。' : '';
    const ok = window.confirm('删除 ' + path + ' ？\n\n（移入 Windows 回收站，可还原）' + warn);
    if (!ok) return;
    try {
      await api('delete', { method: 'POST', body: JSON.stringify({ path }) });
      log('删除 ' + path + '（已移入回收站）');
      if (tabOf(path)) closeTab(path);
      await refreshTree(true);
      toast('已移入回收站');
    } catch (e) {
      toast(e.message);
      log('删除失败 ' + path + '：' + e.message, true);
    }
  }

  /* ---------------- 右键菜单 ---------------- */

  /** 在树数据里按路径查节点（供 Delete 键判断选中项是否为文件）。 */
  function findTreeItem(p, nodes) {
    nodes = nodes || state.tree;
    for (const n of nodes || []) {
      if (n.path === p) return n;
      if (n.dir) { const r = findTreeItem(p, n.children); if (r) return r; }
    }
    return null;
  }

  async function openInExplorer(dirPath) {
    try {
      await api('open', { method: 'POST', body: JSON.stringify({ path: dirPath }) });
      log('已用系统资源管理器打开 ' + dirPath);
      toast('已在资源管理器中打开');
    } catch (e) {
      toast(e.message);
      log('以文件夹打开失败 ' + dirPath + '：' + e.message, true);
    }
  }

  /** 打开所在文件夹：在系统资源管理器中定位并选中该文件（Windows explorer /select）。 */
  async function openContainingFolder(p, abs) {
    try {
      await api('open', { method: 'POST', body: JSON.stringify({ path: p, select: 1, ...(abs ? { abs: 1 } : {}) }) });
      log('已在系统资源管理器中定位文件 ' + p);
      toast('已在资源管理器中定位文件');
    } catch (e) {
      toast(e.message);
      log('打开所在文件夹失败 ' + p + '：' + e.message, true);
    }
  }

  function showCtxMenu(ev, item) {
    const menu = $('ctxmenu');
    menu.textContent = '';
    const acts = item.dir
      ? [
          { label: '以文件夹打开', fn: () => openInExplorer(item.path) },
          { label: '设为工作区', fn: () => switchWorkspace({ rel: item.path, base: state.ws.current, label: item.name }) },
          { label: '新建文件', fn: () => { state.active = item.path; createEntry('file'); } },
          { label: '新建文件夹', fn: () => { state.active = item.path; createEntry('dir'); } },
          { label: '重命名…', fn: () => renamePath(item.path) },
          { label: '删除（回收站）', fn: () => deletePath(item.path) },
        ]
      : [
          { label: '打开', fn: () => openFile(item.path) },
          ...(item.dropped ? [] : [
            { label: '打开所在文件夹', fn: () => openContainingFolder(item.path, item.abs) },
            { label: '重命名…', fn: () => renamePath(item.path) },
            { label: '删除（回收站）', fn: () => deletePath(item.path) },
          ]),
        ];
    acts.push(...extCtxItems(item)); // 扩展贡献（svg-board：新建/在画板中打开等，激活后出现）
    acts.forEach((a) => {
      const mi = document.createElement('div');
      mi.className = 'menu-item';
      mi.textContent = a.label;
      mi.addEventListener('click', () => { menu.classList.add('hidden'); a.fn(); });
      menu.appendChild(mi);
    });
    menu.classList.remove('hidden');
    menu.style.left = Math.min(ev.clientX, innerWidth - 200) + 'px';
    menu.style.top = Math.min(ev.clientY, innerHeight - 140) + 'px';
  }

  document.addEventListener('click', (ev) => {
    if (!ev.target.closest('#ctxmenu')) $('ctxmenu').classList.add('hidden');
    if (!ev.target.closest('.menu')) document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
  });

  /* ---------------- 工作区（多目录切换；各视图持久化按工作区隔离） ---------------- */

  /** 按工作区隔离的 localStorage key：切走再切回，标签页/渲染文档等状态可复原。 */
  function wsKey(key) {
    const p = state.ws && state.ws.current ? state.ws.current.replace(/[\\/:]/g, '_') : 'default';
    return key + '::' + p;
  }

  async function loadWorkspaces() {
    const data = await api('workspace');
    state.ws.current = data.current || '';
    state.ws.workspaces = data.workspaces || [];
    if (!state.ws.workspaces.some((x) => x.path === state.ws.current)) {
      state.ws.workspaces.unshift({ name: 'workspace', path: state.ws.current });
    }
    renderWsBar();
    log('当前工作区：' + state.ws.current);
  }

  function renderWsBar() {
    const sel = $('ws-select');
    sel.textContent = '';
    state.ws.workspaces.forEach((w) => {
      const opt = document.createElement('option');
      opt.value = w.path;
      opt.textContent = w.name;
      opt.title = w.path;
      sel.appendChild(opt);
    });
    sel.value = state.ws.current || (state.ws.workspaces[0] || {}).path || '';
    const name = (state.ws.workspaces.find((x) => x.path === sel.value) || {}).name || 'WORKSPACE';
    $('workspace-title').textContent = (name + ' / workspace-root').toUpperCase();
  }

  /** 服务端切换/关闭工作区后的前端状态应用：清内存 → 按新工作区恢复（树/标签页/渲染/文档）。 */
  async function applyWorkspaceAfterSwitch(data) {
    state.ws.current = data.current;
    state.ws.workspaces = data.workspaces;
    renderWsBar();
    state.tabs = [];
    state.active = '';
    state.treeOpen = loadLs(wsKey(LS_KEYS.treeOpen), {}) || {};
    renderTabs();
    applyMainMode();
    await refreshTree();
    state.git = { info: null, changes: {}, dirStatus: {}, loaded: false, log: [], logSkip: 0, logHasMore: false, logLoading: false };
    loadGitStatus(true);
    await restoreSession();
    renderState.path = loadLs(wsKey('studio-render-path'), '') || '';
    await loadRenderView();
    chatState.docPath = loadLs(wsKey('studio-chat-doc'), '') || '';
    await loadChatDoc();
    // 培训演示项目：按新工作区重新检测 manifest.json（培训模式布局/章节/沙盒随之重建）
    await loadManifest();
    if (!state.active) { $('st-lang').textContent = '纯文本'; $('st-cursor').textContent = '行 1，列 1'; }
  }

  /** 切换工作区：切走前未保存内容缓存到各自文件所在目录，切入后按新工作区恢复各视图状态。 */
  async function switchWorkspace(target) {
    if (!target || chatState.sending) return;
    const dirty = state.tabs.filter((t) => t.dirty).map((t) => t.name);
    let msg = '切换到工作区「' + (target.label || target.abs || '') + '」？\n未保存的修改将自动缓存到各文件所在目录（.文件名.studio-unsaved），切回该工作区时恢复；各视图状态按工作区各自记忆。';
    if (dirty.length) msg += '\n\n未保存文件：' + dirty.join('、');
    if (!window.confirm(msg)) return;
    try {
      // 1. 切走前：未保存内容缓存 + 标签页/激活项存到它自己的 key
      await persistDirtyCaches();
      persistTabs();
      saveLs(wsKey(LS_KEYS.activeTab), state.active || '');
      // 2. 服务端切换
      const data = await api('workspace/switch', {
        method: 'POST',
        body: JSON.stringify(target.rel && target.base ? { path: target.rel, base: target.base } : { path: target.abs }),
      });
      // 3. 应用新工作区（树/标签页/渲染/文档按新工作区恢复）
      await applyWorkspaceAfterSwitch(data);
      toast('已切换工作区：' + (data.workspaces.find((x) => x.path === data.current) || {}).name);
      log('已切换工作区 → ' + data.current + '（终端会话保留原目录，新终端使用新工作区）');
    } catch (e) {
      toast(e.message);
      log('切换工作区失败：' + e.message, true);
    }
  }

  /** 关闭当前工作区：仅从列表移除（不动磁盘文件），未保存修改先缓存，自动切到剩余第一个。 */
  async function closeWorkspace() {
    if (chatState.sending) return;
    if ((state.ws.workspaces || []).length <= 1) {
      toast('最后一个工作区无法关闭，请先「＋」添加其他工作区');
      return;
    }
    const cur = state.ws.current;
    const curName = (state.ws.workspaces.find((x) => x.path === cur) || {}).name || cur;
    const dirty = state.tabs.filter((t) => t.dirty).map((t) => t.name);
    let msg = '关闭工作区「' + curName + '」？\n仅从工作区列表移除，不删除磁盘文件；未保存的修改将自动缓存到各文件所在目录，重新添加该文件夹后可恢复。';
    if (dirty.length) msg += '\n\n未保存文件：' + dirty.join('、');
    if (!window.confirm(msg)) return;
    try {
      await persistDirtyCaches();
      persistTabs();
      saveLs(wsKey(LS_KEYS.activeTab), state.active || '');
      const data = await api('workspace/close', { method: 'POST', body: JSON.stringify({ path: cur }) });
      await applyWorkspaceAfterSwitch(data);
      const nextName = (data.workspaces.find((x) => x.path === data.current) || {}).name || '';
      toast('已关闭工作区，当前：' + nextName);
      log('已关闭工作区 ' + cur + ' → 当前 ' + data.current + '（未保存缓存留在原文件夹，重新添加后可恢复）');
    } catch (e) {
      toast(e.message);
      log('关闭工作区失败：' + e.message, true);
    }
  }

  /** 文件菜单「打开文件夹为工作区」：调起系统原生文件夹选择框（不再手输路径）。 */
  let pickingWs = false;
  async function openWorkspaceDialog() {
    if (pickingWs) { toast('选择框已在等待选择，请到桌面/任务栏查看系统弹窗'); return; }
    pickingWs = true;
    const btn = $('ws-add-btn');
    if (btn) btn.disabled = true;
    toast('已打开系统文件夹选择器，请在弹窗中选择文件夹…');
    log('已调起系统文件夹选择器（选择期间页面可继续其他操作）');
    try {
      const r = await api('workspace/pick', { method: 'POST' });
      if (r.cancelled) { log('已取消选择工作区文件夹'); }
      else if (r.path) switchWorkspace({ abs: r.path });
    } catch (e) {
      toast('打开文件夹选择器失败：' + e.message);
      log('工作区选择器失败：' + e.message, true);
      // 降级：系统对话框弹不出来时改为手动输入路径，保证功能始终可用
      const manual = window.prompt('系统文件夹选择器不可用：' + e.message + '\n\n请手动输入要打开的文件夹完整路径：');
      if (manual && manual.trim()) switchWorkspace({ abs: manual.trim() });
    } finally {
      pickingWs = false;
      if (btn) btn.disabled = false;
    }
  }

  /* ---------------- 轻量 Markdown → HTML（对话视图 / 渲染视图共用） ---------------- */

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function mdInline(s) {
    return s
      .replace(/`([^`]+)`/g, (_, c) => '<code>' + c + '</code>')
      .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, a, u) => (/^(https?:|data:)/i.test(u) ? '<img src="' + u + '" alt="' + a + '">' : '<em>[' + a + ']</em>'))
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, t, u) => '<a href="' + u + '" target="_blank" rel="noopener">' + t + '</a>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>');
  }

  /** 轻量 Markdown 渲染：标题 / 代码块 / 行内代码 / 粗斜体 / 链接图片 / 引用 / 列表 / 表格 / 分隔线。 */
  function markdoc(md) {
    const out = [];
    const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    let listType = null; // 'ul' | 'ol'
    const closeList = () => { if (listType) { out.push('</' + listType + '>'); listType = null; } };
    while (i < lines.length) {
      const L = lines[i];
      if (/^```/.test(L)) {
        closeList();
        const lang = L.slice(3).trim();
        const buf = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++; // 跳过收尾 ```
        out.push('<pre class="md-code"' + (lang ? ' data-lang="' + esc(lang) + '"' : '') + '><code>' + esc(buf.join('\n')) + '</code></pre>');
        continue;
      }
      const h = /^(#{1,6})\s+(.*)$/.exec(L);
      if (h) { closeList(); out.push('<h' + h[1].length + '>' + mdInline(esc(h[2])) + '</h' + h[1].length + '>'); i++; continue; }
      if (/^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(L)) { closeList(); out.push('<hr>'); i++; continue; }
      if (/^\s*>\s?/.test(L)) {
        closeList();
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
        out.push('<blockquote>' + mdInline(esc(buf.join(' '))) + '</blockquote>');
        continue;
      }
      const ul = /^\s*[-*+]\s+(.*)$/.exec(L);
      const ol = /^\s*\d+[.)]\s+(.*)$/.exec(L);
      if (ul || ol) {
        const want = ul ? 'ul' : 'ol';
        if (listType !== want) { closeList(); listType = want; out.push('<' + want + '>'); }
        if (ul) out.push('<li>' + mdInline(esc(ul[1])) + '</li>'); else out.push('<li>' + mdInline(esc(ol[1])) + '</li>');
        i++; continue;
      }
      if (/^\s*\|.+\|\s*$/.test(L) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
        closeList();
        const rows = [];
        while (i < lines.length && /^\s*\|.+\|\s*$/.test(lines[i])) { rows.push(lines[i].trim().slice(1, -1).split('|').map((c) => c.trim())); i++; }
        rows.splice(1, 1); // 表头分隔线
        let t = '<table><thead><tr>';
        rows[0].forEach((c) => { t += '<th>' + mdInline(esc(c)) + '</th>'; });
        t += '</tr></thead><tbody>';
        for (let r = 1; r < rows.length; r++) {
          t += '<tr>';
          rows[r].forEach((c) => { t += '<td>' + mdInline(esc(c)) + '</td>'; });
          t += '</tr>';
        }
        out.push(t + '</tbody></table>');
        continue;
      }
      if (!L.trim()) { closeList(); i++; continue; }
      // 普通段落（连续非空行合并）
      const buf = [L.trim()];
      i++;
      while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|\s*>|\s*[-*+]\s|\s*\d+[.)]\s|\s*\|)/.test(lines[i])) { buf.push(lines[i].trim()); i++; }
      out.push('<p>' + buf.map((x) => mdInline(esc(x))).join('<br>') + '</p>');
    }
    closeList();
    return out.join('\n');
  }

  /** md → 完整 HTML 文档字符串（渲染视图 iframe srcdoc 用，纸面阅读样式）。 */
  function mdDocHtml(html) {
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><style>'
      + 'body{font:14px/1.75 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#2a2f36;background:#fbfaf7;margin:0;padding:20px 22px;max-width:820px;}'
      + 'h1,h2,h3,h4{color:#1f2428;line-height:1.3;margin:1.1em 0 .5em;}h1{font-size:24px;border-bottom:1px solid #e4e0d6;padding-bottom:.3em;}h2{font-size:19px;}'
      + 'a{color:#0b6fa4;}hr{border:none;border-top:1px solid #e4e0d6;margin:1.2em 0;}'
      + 'code{background:#efece4;border-radius:3px;padding:1px 5px;font:12.5px/1.6 Consolas,monospace;color:#8a4b08;}'
      + '.md-code{position:relative;background:#282c34;color:#abb2bf;border-radius:6px;padding:12px 14px;overflow:auto;}'
      + '.md-code code{background:none;color:inherit;padding:0;font:12.5px/1.6 Consolas,monospace;}'
      + '.md-code[data-lang]::before{content:attr(data-lang);position:absolute;top:4px;right:10px;font:10px Consolas,monospace;color:#5c6370;}'
      + 'blockquote{margin:.8em 0;padding:.4em 1em;border-left:3px solid #c9c2b2;background:#f4f1e9;color:#5c584c;}'
      + 'table{border-collapse:collapse;margin:.8em 0;font-size:13px;}th,td{border:1px solid #dcd6c6;padding:5px 10px;}th{background:#efece4;}'
      + 'img{max-width:100%;}ul,ol{padding-left:1.5em;}li{margin:.25em 0;}'
      + '</style></head><body>' + html + '</body></html>';
  }

  /* ---------------- 对话视图「文档」模式（渲染工作区内 md / html） ---------------- */

  function setChatDoc(p, anchor) {
    chatState.docPath = p || '';
    chatState.docAnchor = anchor || '';
    saveLs(wsKey('studio-chat-doc'), chatState.docPath);
    loadChatDoc();
  }

  async function loadChatDoc() {
    const frame = $('chat-doc-frame');
    const empty = $('chat-doc-empty');
    if (!chatState.docPath) {
      frame.classList.add('hidden');
      empty.classList.remove('hidden');
      $('chat-doc-path').textContent = '未选择文档';
      return;
    }
    $('chat-doc-path').textContent = chatState.docPath;
    try {
      const data = await api('file?path=' + encodeURIComponent(chatState.docPath));
      empty.classList.add('hidden');
      frame.classList.remove('hidden');
      const html = /\.html?$/i.test(chatState.docPath) ? data.content : mdDocHtml(markdoc(data.content));
      frame.srcdoc = injectNavBridge(html, chatState.docAnchor);
    } catch (e) {
      frame.classList.add('hidden');
      empty.classList.remove('hidden');
      if (/不存在/.test(e.message)) {
        chatState.docPath = '';
        saveLs(wsKey('studio-chat-doc'), '');
        empty.innerHTML = '点「▤ 文档」选择 workspace 里的<br><b>.md</b> / <b>.html</b> 文件渲染';
      } else {
        empty.textContent = '读取失败：' + e.message;
      }
    }
  }

  function setChatMode(m) {
    document.querySelectorAll('.sess-tab[data-chat-mode]').forEach((x) => x.classList.toggle('active', x.dataset.chatMode === m));
    $('chat-body').classList.toggle('hidden', m !== 'talk');
    $('chat-path').classList.toggle('hidden', m !== 'talk');
    $('chat-doc-body').classList.toggle('hidden', m !== 'doc');
  }

  /* ---------------- 会话（LLM 分支对话） ---------------- */

  const chatState = {
    sessions: [],       // 会话摘要列表
    session: null,      // 当前完整会话（树）
    forkParent: null,   // 分叉目标节点 id（null = 接续 activeLeaf / 起点）
    sending: false,
    mode: 'tree',       // 会话视图仅思路图一种展示
    docPath: '',        // 对话视图「文档」模式渲染的 md / html 文件
    docAnchor: '',      // 文档链接里的 #锚点
  };
  let popTimer = null; // 节点内容提示框自动淡出计时器

  function sessPath(leafId) {
    // 从叶子回溯到根，返回线性消息数组
    const s = chatState.session;
    const arr = [];
    let cur = leafId || (s ? s.activeLeaf : null);
    while (s && cur && s.messages[cur]) {
      arr.unshift(s.messages[cur]);
      cur = s.messages[cur].parentId;
    }
    return arr;
  }

  /** 从某节点沿最新子节点走到叶子（切换分支时决定新 activeLeaf）。 */
  function deepestLeaf(nodeId) {
    const s = chatState.session;
    let cur = nodeId;
    while (s.messages[cur] && s.messages[cur].children.length) {
      cur = s.messages[cur].children[s.messages[cur].children.length - 1];
    }
    return cur;
  }

  async function loadSessionList(pickFirst) {
    const data = await api('sessions');
    chatState.sessions = data.sessions || [];
    const sel = $('sess-select');
    sel.textContent = '';
    if (!chatState.sessions.length) {
      const opt = document.createElement('option');
      opt.textContent = '（暂无会话，点 ＋ 新建）';
      sel.appendChild(opt);
      return;
    }
    chatState.sessions.forEach((x) => {
      const opt = document.createElement('option');
      opt.value = x.id;
      opt.textContent = x.name + '（' + x.count + ' 条）';
      sel.appendChild(opt);
    });
    if (!chatState.session || !chatState.sessions.some((x) => x.id === chatState.session.id)) {
      if (pickFirst) {
        sel.value = chatState.sessions[0].id;
        await switchSession(chatState.sessions[0].id);
      }
    } else {
      sel.value = chatState.session.id;
    }
  }

  async function switchSession(id) {
    if (chatState.sending) return;
    const data = await api('sessions/' + id);
    chatState.session = data.session;
    chatState.forkParent = null;
    saveLs('studio-chat-session', id);
    $('sess-select').value = id; // 下拉显示与实际会话保持一致（loadSessionList 初始仅按列表第一项显示）
    renderSessionAll();
  }

  async function newSession() {
    if (chatState.sending) return;
    const data = await api('sessions', { method: 'POST', body: JSON.stringify({ name: '新会话 ' + new Date().toLocaleString('zh-CN', { hour12: false }) }) });
    chatState.session = data.session;
    chatState.forkParent = null;
    saveLs('studio-chat-session', data.session.id);
    await loadSessionList(false);
    $('sess-select').value = data.session.id;
    renderSessionAll();
    toast('已新建会话');
    log('新建会话 ' + data.session.id);
  }

  function renderSessionAll() {
    renderSessionTree();
    renderChatView();
    const s = chatState.session;
    const noMsg = !(chatState.session && Object.keys(chatState.session.messages).length);
    $('tree-empty').classList.toggle('hidden', !noMsg);
    $('chat-empty').classList.toggle('hidden', !noMsg);
    $('chat-path').textContent = s ? (s.name + ' · 当前分支 ' + sessPath().length + ' 条') : '未选择会话';
    renderForkTip();
  }

  function renderForkTip() {
    const s = chatState.session;
    const tip = $('sess-fork-tip');
    if (chatState.forkParent && s && s.messages[chatState.forkParent]) {
      tip.classList.remove('hidden');
      const n = s.messages[chatState.forkParent];
      const brief = n.content.replace(/\s+/g, ' ').slice(0, 60);
      $('sess-fork-text').textContent = '分叉点：『' + brief + (n.content.length > 60 ? '…' : '') + '』';
      $('sess-target-tip').textContent = '新消息将挂在该节点之后，开出新分支';
    } else {
      tip.classList.add('hidden');
      const has = s && Object.keys(s.messages).length;
      $('sess-target-tip').textContent = has ? '接续当前对话末端' : '将发出会话第一条消息';
    }
  }

  /** 左侧思路图（纵向延展）：SVG 会话树，含所有分支。
   * 交互：点击节点弹出淡入淡出的内容提示框（框内可切换分支，4 秒自动淡出，
   * 鼠标移入框暂停；Esc / 点击外部立即收起）；节点右上「⑂」可从任意节点分叉。 */
  function renderSessionTree() {
    const host = $('sess-tree');
    const pop = $('sess-node-pop');
    clearTimeout(popTimer);
    host.textContent = '';
    host.appendChild(pop); // 保留悬浮层容器（上面 textContent 已清空其它内容）
    pop.classList.remove('show');
    const s = chatState.session;
    if (!s || !Object.keys(s.messages).length) return;
    const activeSet = new Set(sessPath().map((x) => x.id));
    let row = 0;
    const pos = {}; // id → {row, depth}
    const roots = Object.keys(s.messages).filter((id) => !s.messages[id].parentId);
    const measure = (id, depth) => {
      const n = s.messages[id];
      if (!n.children.length) {
        pos[id] = { row: row++, depth };
        return pos[id].row;
      }
      const rows = n.children.map((c) => measure(c, depth + 1));
      pos[id] = { row: (Math.min(...rows) + Math.max(...rows)) / 2, depth };
      return pos[id].row;
    };
    roots.forEach((r) => measure(r, 0));
    const maxDepth = Math.max(...Object.values(pos).map((p) => p.depth));
    // 纵向延展：depth → Y（每层一行），叶子按序横向排开
    const NW = 172, NH = 44, GAP_X = 22, GAP_Y = 26;
    const X = (r) => r * (NW + GAP_X) + 10;
    const Y = (d) => d * (NH + GAP_Y) + 10;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', Math.max(row, 1) * (NW + GAP_X) + 12);
    svg.setAttribute('height', (maxDepth + 1) * (NH + GAP_Y) + 16);
    svg.setAttribute('class', 'sess-svg');
    Object.keys(s.messages).forEach((id) => {
      const n = s.messages[id];
      if (!n.parentId) return;
      const a = pos[n.parentId];
      const b = pos[id];
      if (!a || !b) return;
      const hot = activeSet.has(id) && activeSet.has(n.parentId);
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      const x1 = X(a.row) + NW / 2, y1 = Y(a.depth) + NH, x2 = X(b.row) + NW / 2, y2 = Y(b.depth);
      const my = (y1 + y2) / 2;
      p.setAttribute('d', 'M' + x1 + ',' + y1 + ' C' + x1 + ',' + my + ' ' + x2 + ',' + my + ' ' + x2 + ',' + y2);
      p.setAttribute('class', hot ? 'edge hot' : 'edge');
      svg.appendChild(p);
    });
    const showPop = (id) => {
      const n = s.messages[id];
      pop.textContent = '';
      const head = document.createElement('div');
      head.className = 'pop-head ' + (n.role === 'user' ? 'u' : 'a');
      head.textContent = n.role === 'user' ? '你' : 'AI';
      const body = document.createElement('div');
      body.className = 'pop-body';
      body.textContent = n.content;
      const actions = document.createElement('div');
      actions.className = 'pop-actions';
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'pop-switch';
      if (activeSet.has(id)) {
        sw.disabled = true;
        sw.textContent = '当前分支';
      } else {
        sw.textContent = '⑂ 切换到此分支';
        sw.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (chatState.sending) return;
          clearTimeout(popTimer);
          pop.classList.remove('show');
          const leaf = deepestLeaf(id);
          await api('sessions/' + chatState.session.id + '/focus', { method: 'POST', body: JSON.stringify({ nodeId: leaf }) });
          chatState.session.activeLeaf = leaf;
          chatState.forkParent = null;
          renderSessionAll();
        });
      }
      actions.appendChild(sw);
      pop.append(head, body, actions);
      const pt = pos[id];
      const px = X(pt.row) + NW + 10;
      const maxX = Math.max(row, 1) * (NW + GAP_X) + 12;
      const overRight = px + 300 > maxX && X(pt.row) - 306 >= 0;
      // SVG 元素没有 offsetLeft/offsetTop，用视口坐标差 + 滚动量换算 pop 在滚动内容中的位置
      const hostR = host.getBoundingClientRect();
      const svgR = svg.getBoundingClientRect();
      const dx = svgR.left - hostR.left + host.scrollLeft;
      const dy = svgR.top - hostR.top + host.scrollTop;
      pop.style.left = (dx + (overRight ? X(pt.row) - 306 : px)) + 'px';
      pop.style.top = (dy + Y(pt.depth)) + 'px';
      // 淡入显示；4 秒后自动淡出（鼠标移入框会取消计时）
      clearTimeout(popTimer);
      pop.classList.add('show');
      popTimer = setTimeout(() => pop.classList.remove('show'), 4000);
    };
    Object.keys(s.messages).forEach((id) => {
      const n = s.messages[id];
      const pt = pos[id];
      const isUser = n.role === 'user';
      const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      g.setAttribute('class', 'nodeg ' + (isUser ? 'u' : 'a') + (activeSet.has(id) ? ' hot' : ''));
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', X(pt.row));
      r.setAttribute('y', Y(pt.depth));
      r.setAttribute('width', NW);
      r.setAttribute('height', NH);
      r.setAttribute('rx', 9);
      g.appendChild(r);
      const who = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      who.setAttribute('x', X(pt.row) + 12);
      who.setAttribute('y', Y(pt.depth) + 17);
      who.setAttribute('class', 'nwho');
      who.textContent = isUser ? '你' : 'AI';
      g.appendChild(who);
      const brief = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      brief.setAttribute('x', X(pt.row) + 34);
      brief.setAttribute('y', Y(pt.depth) + 17);
      brief.setAttribute('class', 'nbrief');
      const txt = n.content.replace(/\s+/g, ' ').trim();
      brief.textContent = txt.length > 16 ? txt.slice(0, 16) + '…' : txt;
      g.appendChild(brief);
      // 从此分叉：任意节点（含提问节点）都可开新分支
      const fk = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      fk.setAttribute('x', X(pt.row) + NW - 18);
      fk.setAttribute('y', Y(pt.depth) + 29);
      fk.setAttribute('class', 'nfork');
      fk.textContent = '⑂';
      fk.title = '从此节点分叉：新消息将挂在该节点之后';
      fk.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (chatState.sending) return;
        chatState.forkParent = id;
        renderForkTip();
        $('sess-input').focus();
      });
      g.appendChild(fk);
      const dots = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      dots.setAttribute('x', X(pt.row) + 12);
      dots.setAttribute('y', Y(pt.depth) + 34);
      dots.setAttribute('class', 'nmute');
      dots.textContent = (n.children.length > 1 ? '· ' + n.children.length + ' 分叉 ' : '') + n.content.length + ' 字';
      g.appendChild(dots);
      // 点击节点：弹出淡入淡出的内容提示框（不再直接切分支；框内按钮切换）
      g.addEventListener('click', () => showPop(id));
      svg.appendChild(g);
    });
    const legend = document.createElement('div');
    legend.className = 'sess-legend';
    legend.innerHTML = '<span class="dot u"></span>你的提问　<span class="dot a"></span>AI 回答　点节点弹出内容 · 框内可切分支 · 节点⑂从该节点分叉';
    host.append(svg, legend);
  }

  /** 右侧对话视图：当前分支全部消息，AI 回答按 Markdown 渲染。 */
  function renderChatView() {
    const box = $('chat-body');
    box.textContent = '';
    const path = sessPath();
    path.forEach((m) => {
      const isUser = m.role === 'user';
      const el = document.createElement('div');
      el.className = 'chat-msg ' + (isUser ? 'u' : 'a');
      const who = document.createElement('div');
      who.className = 'chat-who';
      who.textContent = isUser ? '你' : 'AI';
      const body = document.createElement('div');
      body.className = 'chat-content';
      if (isUser) body.textContent = m.content;
      else body.innerHTML = markdoc(m.content);
      el.append(who, body);
      box.appendChild(el);
    });
    if (chatState.sending) {
      const el = document.createElement('div');
      el.className = 'chat-msg a thinking';
      el.innerHTML = '<div class="chat-who">AI</div><div class="chat-content">思考中<span class="dots">…</span></div>';
      box.appendChild(el);
    }
    box.scrollTop = box.scrollHeight;
  }

  async function sendSessionMsg() {
    const input = $('sess-input');
    const content = input.value.trim();
    if (!content || chatState.sending) return;
    const s = chatState.session;
    if (!s) { toast('尚未选择会话，请先点 ＋ 新建'); return; }
    let parentId = chatState.forkParent;
    if (!parentId && s.activeLeaf) {
      const leaf = s.messages[s.activeLeaf];
      // 焦点在 AI 回复上：正常接续；焦点在你的提问上：挂回其父回答处（重新分叉提问）
      parentId = leaf.role === 'assistant' ? s.activeLeaf : leaf.parentId;
    }
    chatState.sending = true;
    input.disabled = true;
    $('sess-send-btn').disabled = true;
    $('sess-send-btn').textContent = '… 生成中';
    renderChatView();
    log('向 LLM 发送消息（' + content.length + ' 字，分叉 ' + (parentId || '起点') + '）');
    try {
      const data = await api('sessions/' + s.id + '/send', { method: 'POST', body: JSON.stringify({ parentId, content }) });
      chatState.session = data.session;
      chatState.forkParent = null;
      input.value = '';
      renderSessionAll();
      log('LLM 回复完成（' + (sessPath().slice(-1)[0] || {}).content.length + ' 字）');
    } catch (e) {
      toast(e.message);
      log('发送失败：' + e.message, true);
      renderChatView();
    } finally {
      const wasSending = chatState.sending;
      chatState.sending = false;
      input.disabled = false;
      $('sess-send-btn').disabled = false;
      $('sess-send-btn').textContent = '▶ 发送';
      // sending 已复位，重绘全部会话视图（清「思考中」气泡 + 解除分支按钮禁用）
      if (wasSending) renderSessionAll();
      input.focus();
    }
  }

  /** Ctrl+Alt+I：编辑器选中文字 → 会话输入框（自动唤起会话视图，已有草稿则追加）→ 直接提问。 */
  function askFromSelection() {
    const sel = editor.value.substring(editor.selectionStart, editor.selectionEnd);
    if (!sel.trim()) { toast('请先在编辑器中选中要提问的文字或代码'); return; }
    if (chatState.sending) { toast('LLM 正在生成中，请稍候再提问'); return; }
    ensurePageVisible('session');
    const input = $('sess-input');
    input.value = (input.value.trim() ? input.value.replace(/\s+$/, '') + '\n\n' : '') + sel;
    input.focus();
    log('Ctrl+Alt+I：选中 ' + sel.length + ' 字直接提问');
    sendSessionMsg();
  }

  /* ---------------- 渲染视图（md / html 按浏览器页面渲染） ---------------- */

  const renderState = { path: '', anchor: '' }; // anchor：从链接里拆出的 #锚点（加载后自动滚到该节）
  let pickerTarget = 'render'; // 'render' = 渲染视图；'chat' = 对话视图「文档」模式

  /* ----- iframe 链接导航桥：srcdoc 渲染的页面没有真实 URL，相对链接点击后端路由不存在 →
     由注入脚本拦截点击 postMessage 给父页，父页重新读工作区文件渲染，并联动左栏章节高亮。----- */

  /** 把 iframe 里的相对链接解析为 workspace 相对路径（基于当前渲染文档所在目录）；外链/空链接返回 null。 */
  function resolveWsRelPath(href, baseRel) {
    if (!href) return null;
    if (/^(https?:|data:|mailto:|javascript:|file:)/i.test(href) || href.startsWith('//')) return null;
    const raw = String(href).split(/[?#]/)[0];
    if (!raw) return null;
    const baseDir = String(baseRel || '').split('/').slice(0, -1).filter(Boolean);
    const stack = raw.startsWith('/') ? [] : baseDir.slice();
    for (let p of raw.split('/')) {
      if (p === '' || p === '.') continue;
      if (p === '..') { if (stack.length) stack.pop(); continue; }
      try { p = decodeURIComponent(p); } catch { /* 保留原样 */ }
      stack.push(p);
    }
    if (!stack.length) return null;
    return stack.join('/');
  }

  /** 锚点白名单（防把任意文本注入进 bridge 脚本）。 */
  function anchorSafe(a) {
    const m = String(a || '').match(/[a-zA-Z0-9_\u4e00-\u9fa5.-]+/);
    return m ? m[0] : '';
  }

  /** 在渲染文档 HTML 末尾注入导航桥：
   *  · 相对链接 → preventDefault + postMessage 给父页（父页重读文件渲染）；
   *  · #锚点 → 页内 scrollIntoView，不出 iframe；
   *  · 外链 → 放行默认行为（弹窗）；
   *  · anchor 参数：加载后自动滚到该锚点。 */
  function injectNavBridge(html, anchor) {
    const anc = anchorSafe(anchor);
    let js = '(function(){var B=function(ev){var t=ev.target;var a=t&&t.closest?t.closest("a[href]"):null;'
      + 'if(!a)return;var h=a.getAttribute("href")||"";if(!h)return;'
      + 'if(h.charAt(0)==="#"){ev.preventDefault();var id=h.slice(1);var e=document.getElementById(id);'
      + 'if(!e){var n=document.getElementsByName(id);e=n&&n[0];}if(e)e.scrollIntoView();return;}'
      + 'if(/^(https?:|data:|mailto:|javascript:)/i.test(h))return;'
      + 'ev.preventDefault();try{parent.postMessage({__studioNav:1,href:h},"*");}catch(e){}};'
      + 'document.addEventListener("click",B,true);';
    if (anc) {
      js += 'setTimeout(function(){var e=document.getElementById(' + JSON.stringify(anc) + ');'
        + 'if(!e){var n=document.getElementsByName(' + JSON.stringify(anc) + ');e=n&&n[0];}'
        + 'if(e)e.scrollIntoView();},80);';
    }
    js += '})();';
    const tag = '<script data-studio-nav="1">' + js + '</script>';
    if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, tag + '</body>');
    return html + tag;
  }

  /** 渲染页跳转后同步左栏章节高亮与记忆（不动编辑器标签页）。 */
  function syncChapterFromPage(path) {
    const m = state.manifest;
    if (!m) return;
    const ch = (m.chapters || []).find((c) => (c.page || '') === path);
    if (ch && ch.id !== state.chapter) {
      state.chapter = ch.id;
      saveLs(wsKey('studio-course-chapter'), ch.id);
      renderCourseView();
      log('渲染视图跳转 → 章节「' + (ch.title || ch.id) + '」（编辑器标签页保持不动）');
    }
  }

  // 父页路由：收到 iframe 导航消息 → 重读文件渲染到对应视图；拆出 #锚点自动滚动
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__studioNav !== 1) return;
    const href = String(d.href || '').slice(0, 512);
    let target = '';
    try {
      if (ev.source === $('render-frame').contentWindow) target = 'render';
      else if (ev.source === $('chat-doc-frame').contentWindow) target = 'chat';
    } catch { return; }
    if (!target) return;
    const base = target === 'render' ? renderState.path : chatState.docPath;
    const rel = resolveWsRelPath(href, base);
    if (!rel || !/\.(md|html?)$/i.test(rel)) {
      toast('仅支持跳转到工作区内的 .md / .html 文档：' + href);
      return;
    }
    const hi = href.indexOf('#');
    const hash = hi >= 0 ? anchorSafe(href.slice(hi + 1)) : '';
    if (target === 'render') {
      setRenderPath(rel, hash).then(() => syncChapterFromPage(rel));
      log('渲染视图链接跳转：' + rel + (hash ? ' #' + hash : ''));
    } else {
      setChatDoc(rel, hash);
      log('文档视图链接跳转：' + rel + (hash ? ' #' + hash : ''));
    }
  });

  function collectRenderFiles(nodes, prefix, out) {
    (nodes || []).forEach((n) => {
      if (n.dir) collectRenderFiles(n.children, prefix + n.name + '/', out);
      else if (/\.(md|html)$/i.test(n.name)) out.push({ path: n.path, name: prefix + n.name });
    });
    return out;
  }

  /** 打开文件选择器：target 决定选中后交给渲染视图还是对话视图「文档」模式。 */
  function openPicker(target) {
    pickerTarget = target === 'chat' ? 'chat' : 'render';
    const list = $('picker-list');
    list.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'picker-tip';
    loading.textContent = '加载中…';
    list.appendChild(loading);
    $('picker-title').textContent = pickerTarget === 'chat' ? '选择要在对话视图打开的文件' : '选择要渲染的文件';
    $('picker-tip').textContent = '来自当前工作区 ' + (state.ws.current || '') + ' 的 .md / .html 文件';
    $('picker-modal').classList.remove('hidden');
    api('tree?recursive=1').then((data) => {
      const files = collectRenderFiles(data.tree, '', []).sort((a, b) => a.name.localeCompare(b.name));
      list.textContent = '';
      if (!files.length) {
        const e = document.createElement('div');
        e.className = 'picker-tip';
        e.textContent = '工作区里没有 .md / .html 文件';
        list.appendChild(e);
        return;
      }
      files.forEach((f) => {
        const it = document.createElement('div');
        it.className = 'picker-item' + (f.path === (pickerTarget === 'render' ? renderState.path : chatState.docPath) ? ' active' : '');
        const dot = document.createElement('span');
        dot.textContent = /\.html$/i.test(f.name) ? '🌐' : '📄';
        const nm = document.createElement('span');
        nm.textContent = f.name;
        it.append(dot, nm);
        it.addEventListener('click', () => {
          $('picker-modal').classList.add('hidden');
          if (pickerTarget === 'chat') {
            setChatMode('doc');
            setChatDoc(f.path);
          } else {
            setRenderPath(f.path);
          }
        });
        list.appendChild(it);
      });
    }).catch((e) => { loading.textContent = '加载失败：' + e.message; });
  }

  async function setRenderPath(p, anchor) {
    renderState.path = p;
    renderState.anchor = anchor || '';
    saveLs(wsKey('studio-render-path'), p);
    await loadRenderView();
  }

  async function loadRenderView() {
    const frame = $('render-frame');
    const empty = $('render-empty');
    if (!renderState.path) { frame.classList.add('hidden'); empty.classList.remove('hidden'); $('render-path').textContent = '未选择文件'; return; }
    $('render-path').textContent = renderState.path;
    try {
      const data = await api('file?path=' + encodeURIComponent(renderState.path));
      empty.classList.add('hidden');
      frame.classList.remove('hidden');
      const html = /\.html?$/i.test(renderState.path) ? data.content : mdDocHtml(markdoc(data.content));
      frame.srcdoc = injectNavBridge(html, renderState.anchor);
    } catch (e) {
      frame.classList.add('hidden');
      empty.classList.remove('hidden');
      if (/不存在/.test(e.message)) {
        // 记住的文件已被删除：清掉记忆，恢复空态，避免每次刷新都报 404
        renderState.path = '';
        saveLs('studio-render-path', '');
        empty.innerHTML = '选择 workspace 里的 <b>.md</b> 或 <b>.html</b> 文件，<br>按浏览器页面效果渲染。';
      } else {
        empty.textContent = '读取失败：' + e.message;
      }
    }
  }

  /* ---------------- LLM 配置弹窗 ---------------- */

  function openLlmModal() {
    $('llm-test-out').textContent = '';
    $('llm-models').textContent = '';
    api('llm').then((d) => {
      $('llm-base').value = d.baseUrl || '';
      $('llm-key').value = '';
      $('llm-key').placeholder = d.apiKeySet ? '（已配置，留空保持不变）' : '本地服务可留空';
      $('llm-model').value = d.model || '';
    }).catch(() => {});
    $('llm-modal').classList.remove('hidden');
  }

  /** 探测本机 Ollama 模型并渲染可选列表（点击即选用）。 */
  function loadLlmModels() {
    const box = $('llm-models');
    box.textContent = '探测中…';
    api('llm/models').then((d) => {
      box.textContent = '';
      if (!d.models || !d.models.length) {
        const tip = document.createElement('div');
        tip.className = 'llm-models-tip';
        if (d.source === 'generic') tip.textContent = d.error || '当前端点非 Ollama，请手填模型名';
        else tip.innerHTML = '本机 Ollama 还没有模型。可在系统终端执行：<code>ollama pull qwen2.5:7b</code>（中文对话推荐，约 4.7GB）\u5176他常用：<code>ollama pull llama3</code> · <code>ollama pull deepseek-r1:8b</code>';
        box.appendChild(tip);
        return;
      }
      d.models.forEach((m) => {
        const it = document.createElement('button');
        it.type = 'button';
        it.className = 'llm-model-pill' + (m.name === d.current ? ' active' : '');
        it.textContent = m.name.replace(':latest', '') + (m.params ? ' · ' + m.params : '');
        it.title = m.name + ' · ' + Math.round((m.size || 0) / 1073741824 * 10) / 10 + 'GB' + (m.q ? ' · ' + m.q : '');
        it.addEventListener('click', () => {
          $('llm-model').value = m.name;
          document.querySelectorAll('.llm-model-pill').forEach((x) => x.classList.remove('active'));
          it.classList.add('active');
        });
        box.appendChild(it);
      });
      const note = document.createElement('div');
      note.className = 'llm-models-tip';
      note.textContent = '点击选用 → 保存后生效。当前仅装以上模型，更多可 ollama pull 拉取。';
      box.appendChild(note);
    }).catch((e) => {
      box.textContent = '探测失败：' + e.message;
    });
  }




  const PAGES = {
    explorer: { title: '资源管理器', node: 'view-explorer', native: 'left' },
    search:   { title: '搜索',       node: 'view-search',   native: 'left' },
    scm:      { title: '源代码管理', node: 'view-scm',      native: 'left' },
    run:      { title: '运行和调试', node: 'view-run',      native: 'left' },
    ext:      { title: '扩展',       node: 'view-ext',      native: 'left' },
    settings: { title: '管理',       node: 'view-settings', native: 'left' },
    tabshost: { title: '标签页',     node: 'view-tabshost', native: 'left' },
    session:  { title: '会话',       node: 'view-session',  native: 'left' },
    course:   { title: '课程章节',   node: 'view-course',   native: 'left' },
    outline:  { title: '大纲',       node: 'view-outline',  native: 'right' },
    minimap:  { title: '缩略图',     node: 'view-minimap',  native: 'right' },
    symdiff:  { title: '对比',       node: 'view-symdiff',  native: 'right' },
    render:   { title: '渲染视图',   node: 'view-render',   native: 'right' },
    chat:     { title: '对话视图',   node: 'view-chat',     native: 'right' },
    output:   { title: '输出',       node: 'panel-output',  native: 'bottom' },
    console:  { title: '调试控制台', node: 'panel-console', native: 'bottom' },
    terminal: { title: '终端',       node: 'panel-terminal',native: 'bottom' },
    problems: { title: '问题',       node: 'panel-problems',native: 'bottom' },
    sandbox:  { title: '沙盒',       node: 'panel-sandbox', native: 'bottom' },
  };
  // 培训演示项目专属页面：仅在 manifest 工作区（kind=training-demo）出现
  const MANIFEST_PAGES = ['course', 'sandbox'];
  const ZONES = ['main', 'left', 'right', 'bottom'];
  const ZONE_LABELS = { main: '主页面', left: '左侧栏', right: '右侧栏', bottom: '底部面板' };

  function pageNode(id) { return $(PAGES[id].node); }

  function initDocks() {
    Object.keys(PAGES).forEach((id) => { state.dock[id] = PAGES[id].native; });
    const saved = loadLs('studio-docks', {});
    Object.keys(saved).forEach((id) => {
      if (PAGES[id] && ZONES.includes(saved[id])) state.dock[id] = saved[id];
    });
    state.dock.tabshost = 'left'; // 标签页宿主恒在左栏
    const za = loadLs('studio-zone-active', {});
    ZONES.forEach((z) => { if (za[z] && PAGES[za[z]] && state.dock[za[z]] === z) state.zoneActive[z] = za[z]; });
    if (za.tabsHostInner && PAGES[za.tabsHostInner]) state.zoneActive.tabsHostInner = za.tabsHostInner;
  }

  function saveDockState() {
    saveLs('studio-docks', state.dock);
    saveLs('studio-zone-active', state.zoneActive);
  }

  function zonePages(zone) {
    return Object.keys(PAGES).filter((id) => id !== 'tabshost' && state.dock[id] === zone && (state.manifest || !MANIFEST_PAGES.includes(id)));
  }

  function buildDockHead(id) {
    const head = document.createElement('div');
    head.className = 'dock-head';
    const t = document.createElement('span');
    t.className = 'dock-title';
    t.textContent = PAGES[id].title;
    const acts = document.createElement('span');
    acts.className = 'panel-log-bar';
    const mv = document.createElement('button');
    mv.className = 'icon-btn';
    mv.title = '移动此页面到其他区域';
    mv.textContent = '⋯';
    mv.setAttribute('data-move-btn', id);
    const home = document.createElement('button');
    home.className = 'icon-btn';
    home.title = '返回底部（原生位置）';
    home.textContent = '⌂';
    home.addEventListener('click', () => dockPage(id, PAGES[id].native));
    acts.append(mv, home);
    head.append(t, acts);
    return head;
  }

  /** 全量重排：把每个页面挂到 dock 所在容器并控制显隐。 */
  function renderDocks() {
    // DOM 归位
    Object.keys(PAGES).forEach((id) => {
      const node = pageNode(id);
      if (!node) return;
      const zone = state.dock[id];
      const parent =
        zone === 'left'  ? (PAGES[id].native === 'left' ? $('sidebar') : $('tabs-host-body'))
        : zone === 'right'  ? $('right-host')
        : zone === 'bottom' ? $('panel')
        : $('page-host');
      if (node.parentElement !== parent) parent.appendChild(node);
    });

    // 底栏系页面在非底部区域时注入页头，返回底部时移除
    Object.keys(PAGES).forEach((id) => {
      const node = pageNode(id);
      if (!node || PAGES[id].native !== 'bottom') return;
      const needHead = state.dock[id] !== 'bottom';
      const head = node.querySelector(':scope > .dock-head');
      if (needHead && !head) node.prepend(buildDockHead(id));
      if (!needHead && head) head.remove();
    });

    // 左栏：原生页面按 zoneActive.left 显隐
    Object.keys(PAGES).forEach((id) => {
      if (PAGES[id].native !== 'left') return;
      const node = pageNode(id);
      node.classList.toggle('hidden', state.zoneActive.left !== id);
    });
    // 左栏标签页内容：外来页面 chips + 显隐
    renderTabsHost();
    // 右栏
    renderRightTabs();
    // 底栏
    renderBottomTabs();
    // 主区
    renderMainPages();
    // 培训页面最终态：非培训工作区强制隐藏（放末尾覆盖各区域循环的显隐结果）
    if (!state.manifest) {
      MANIFEST_PAGES.forEach((id) => {
        const node = pageNode(id);
        if (node) node.classList.add('hidden');
      });
    }
    updateActbar();
    saveDockState();
  }

  function renderTabsHost() {
    const foreign = Object.keys(PAGES).filter((id) => id !== 'tabshost' && PAGES[id].native !== 'left' && state.dock[id] === 'left');
    const chipsBox = $('tabs-host-tabs');
    chipsBox.textContent = '';
    foreign.forEach((id) => {
      const chip = document.createElement('span');
      chip.className = 'tabs-host-chip' + (state.zoneActive.tabsHostInner === id ? ' active' : '');
      chip.setAttribute('data-page', id);
      const name = document.createElement('span');
      name.textContent = PAGES[id].title;
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = '×';
      x.title = '返回原区域（' + ZONE_LABELS[PAGES[id].native] + '）';
      chip.append(name, x);
      chipsBox.appendChild(chip);
    });
    $('tabs-host-empty').classList.toggle('hidden', foreign.length > 0);
    // 外来页面显隐
    foreign.forEach((id) => {
      pageNode(id).classList.toggle('hidden', state.zoneActive.tabsHostInner !== id);
    });
  }

  function renderRightTabs() {
    const pages = zonePages('right');
    const box = $('right-dock-tabs');
    box.textContent = '';
    pages.forEach((id) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'dock-chip' + (state.zoneActive.right === id ? ' active' : '');
      chip.setAttribute('data-page', id);
      chip.textContent = PAGES[id].title;
      chip.title = state.dock[id];
      box.appendChild(chip);
    });
    box.classList.toggle('hidden', pages.length === 0);
    pages.forEach((id) => {
      pageNode(id).classList.toggle('hidden', state.zoneActive.right !== id);
    });
  }

  function renderBottomTabs() {
    const pages = zonePages('bottom');
    const box = $('panel-tabs-dyn');
    box.textContent = '';
    pages.forEach((id) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'dock-chip' + (state.zoneActive.bottom === id ? ' active' : '');
      chip.setAttribute('data-page', id);
      chip.textContent = PAGES[id].title;
      box.appendChild(chip);
    });
    pages.forEach((id) => {
      pageNode(id).classList.toggle('hidden', state.zoneActive.bottom !== id);
    });
    if (pages.length && !pages.includes(state.zoneActive.bottom)) {
      state.zoneActive.bottom = pages[0];
      const first = box.firstChild;
      if (first) first.classList.add('active');
      pages.forEach((id) => pageNode(id).classList.toggle('hidden', id !== state.zoneActive.bottom));
    }
  }

  function renderMainPages() {
    const pages = zonePages('main');
    pages.forEach((id) => {
      pageNode(id).classList.toggle('hidden', !(state.mainMode === 'page' && state.zoneActive.main === id));
    });
    $('page-host').classList.toggle('hidden', !(state.mainMode === 'page' && state.zoneActive.main && pages.includes(state.zoneActive.main)));
    if (state.mainMode === 'page' && !pages.includes(state.zoneActive.main)) {
      if (pages.length) state.zoneActive.main = pages[0];
      else state.mainMode = 'file';
    }
    renderTabs();
  }

  /** 主区在文件编辑器（含图片/画板专属视图）与页面之间切换。 */
  function applyMainMode() {
    renderMainPages();
    const at = tabOf(state.active);
    const showImg = state.mainMode === 'file' && !!(at && at.image);
    const showExt = state.mainMode === 'file' && !!(at && at.ext);
    const showCard = state.mainMode === 'file' && !!(at && at.card);
    $('image-view').classList.toggle('hidden', !showImg);
    $('card-view').classList.toggle('hidden', !showCard);
    // 扩展面板：全部收起，仅显示当前标签所属扩展的面板
    document.querySelectorAll('#editor-body [data-ext-panel]').forEach((p) => {
      p.classList.toggle('hidden', !(showExt && at && at.ext && p.dataset.extPanel === at.ext.id));
    });
    if (state.mainMode === 'page' && state.zoneActive.main) {
      showEditor(false);
      $('editor-empty').classList.add('hidden');
    } else {
      $('page-host').classList.add('hidden');
      zonePages('main').forEach((id) => pageNode(id).classList.add('hidden'));
      if (state.tabs.length && state.active) {
        showEditor(!showImg && !showExt && !showCard);
        if (showImg || showExt || showCard) $('editor-empty').classList.add('hidden');
      } else {
        showEditor(false);
        $('editor-empty').classList.toggle('hidden', false);
      }
    }
    renderTabs();
  }

  function showMainPage(id) {
    state.mainMode = 'page';
    state.zoneActive.main = id;
    applyMainMode();
    saveDockState();
  }

  /** 把页面移动到指定区域。 */
  function dockPage(pageId, zone) {
    if (!PAGES[pageId] || !ZONES.includes(zone)) return;
    if (state.dock[pageId] === zone) return;
    state.dock[pageId] = zone;
    if (zone === 'main') { state.zoneActive.main = pageId; state.mainMode = 'page'; }
    else if (zone === 'left') {
      if (PAGES[pageId].native === 'left') state.zoneActive.left = pageId;
      else { state.zoneActive.tabsHostInner = pageId; state.zoneActive.left = 'tabshost'; }
    }
    else if (zone === 'right') state.zoneActive.right = pageId;
    else if (zone === 'bottom') state.zoneActive.bottom = pageId;
    renderDocks();
    ensurePageVisible(pageId);
    log('页面「' + PAGES[pageId].title + '」已移到' + ZONE_LABELS[zone]);
  }

  /** 确保某页面所在区域可见并激活它。 */
  function ensurePageVisible(pageId) {
    const zone = state.dock[pageId];
    if (!zone) return;
    // 扩展页面：首次显示才加载 iframe（懒加载）
    const pn = pageNode(pageId);
    const fr = pn && pn.querySelector('iframe[data-ext-src]');
    if (fr && !fr.getAttribute('src')) fr.setAttribute('src', fr.dataset.extSrc);
    if (zone === 'left') {
      showZone('left', true);
      if (PAGES[pageId].native === 'left') state.zoneActive.left = pageId;
      else { state.zoneActive.tabsHostInner = pageId; state.zoneActive.left = 'tabshost'; }
    } else if (zone === 'right') {
      showZone('right', true);
      state.zoneActive.right = pageId;
    } else if (zone === 'bottom') {
      showZone('bottom', true);
      state.zoneActive.bottom = pageId;
    } else if (zone === 'main') {
      state.mainMode = 'page';
      state.zoneActive.main = pageId;
    }
    renderDocks();
  }

  /** 区域显隐（left/right/bottom）。 */
  function showZone(zone, visible) {
    if (zone === 'left') {
      $('sidebar').classList.toggle('hidden', !visible);
      $('sash-left').classList.toggle('hidden', !visible);
      saveLs('studio-left-hidden', !visible);
      if (visible) {
        const w = loadLs('studio-left-last-w', 0);
        if (w > SASH.foldW) setZoneWidth($('sidebar'), w);
      }
    } else if (zone === 'right') {
      $('sidebar-right').classList.toggle('hidden', !visible);
      $('sash-right').classList.toggle('hidden', !visible);
      saveLs('studio-right-hidden', !visible);
      if (visible) {
        const w = loadLs('studio-right-last-w', 0);
        if (w > SASH.foldW) setZoneWidth($('sidebar-right'), w);
      }
    } else if (zone === 'bottom') {
      $('panel').classList.toggle('hidden', !visible);
      $('sash-bottom').classList.toggle('hidden', !visible);
      if (visible) {
        const h = loadLs('studio-panel-last-h', 0);
        if (h > SASH.foldH) $('panel').style.height = h + 'px';
      }
      syncPanelOpenFlag();
    }
  }

  function syncPanelOpenFlag() {
    saveLs(LS_KEYS.panelOpen, !$('panel').classList.contains('hidden'));
  }

  /** 活动栏按钮高亮：页面所在区域的激活页 = 该页。 */
  function updateActbar() {
    document.querySelectorAll('.act-btn').forEach((b) => {
      const v = b.dataset.view;
      if (!PAGES[v]) { b.classList.remove('active'); return; }
      const zone = state.dock[v];
      const activeNow = zone === 'left'
        ? (PAGES[v].native === 'left' ? state.zoneActive.left === v : (state.zoneActive.left === 'tabshost' && state.zoneActive.tabsHostInner === v))
        : zone === 'right' ? state.zoneActive.right === v
        : zone === 'bottom' ? state.zoneActive.bottom === v
        : (state.mainMode === 'page' && state.zoneActive.main === v);
      b.classList.toggle('active', !!activeNow);
    });
  }

  /** 活动栏入口：跳转到页面所在区域并激活。 */
  function setPageActive(pageId) {
    if (!PAGES[pageId] || pageId === 'tabshost') {
      state.zoneActive.left = 'tabshost';
      ensurePageVisible('tabshost');
      return;
    }
    ensurePageVisible(pageId);
    if (pageId === 'run') loadRuntimes(false);
    if (pageId === 'scm') loadScm();
  }

  /** 兼容层：底栏页签切换 / 三个区域折叠开关。 */
  function setPanelTab(name) {
    if (!PAGES[name]) return;
    state.zoneActive.bottom = name;
    renderDocks();
  }

  function toggleSidebar()  { showZone('left', $('sidebar').classList.contains('hidden')); }
  function toggleRightSidebar() { showZone('right', $('sidebar-right').classList.contains('hidden')); }
  function togglePanel()    { showZone('bottom', $('panel').classList.contains('hidden')); }

  /** 应用三栏页面布局：按「三栏内容区」（窗口 − 活动栏 − 两条拖拽条）严格分配，
   *  左/右栏显式设宽，中栏 flex 自适应 = 内容区 × 中百分比，三栏比例精确成立。 */
  function applyPageLayout(leftPct, rightPct) {
    const area = document.querySelector('.main-area') || document.body;
    const abar = $('activitybar');
    const fixed = (abar ? abar.getBoundingClientRect().width : 0)
      + $('sash-left').getBoundingClientRect().width
      + $('sash-right').getBoundingClientRect().width;
    const base = Math.max(240, area.clientWidth - fixed); // 三栏可用内容区总宽
    const lw = Math.round(base * leftPct);
    const rw = Math.round(base * rightPct);
    showZone('left', true);
    showZone('right', true);
    setZoneWidth($('sidebar'), lw);
    setZoneWidth($('sidebar-right'), rw);
    saveLs('studio-sidebar-w', lw);
    saveLs('studio-sidebar-right-w', rw);
    saveLs('studio-left-last-w', lw);
    saveLs('studio-right-last-w', rw);
    const midPct = Math.round((1 - leftPct - rightPct) * 100);
    const desc = '左 ' + Math.round(leftPct * 100) + '% · 中 ' + midPct + '% · 右 ' + Math.round(rightPct * 100) + '%';
    toast('已应用页面布局：' + desc + '（按三栏内容区严格分配）');
    log('页面布局：' + desc + '（左 ' + lw + 'px / 中 ' + (base - lw - rw) + 'px / 右 ' + rw + 'px，内容区 ' + base + 'px）');
  }

  /* 移动菜单（复用 ctxmenu 容器） */
  function showMoveMenu(ev, pageId) {
    const menu = $('ctxmenu');
    menu.textContent = '';
    const cur = state.dock[pageId];
    const head = document.createElement('div');
    head.className = 'menu-item';
    head.textContent = '移动「' + PAGES[pageId].title + '」到：';
    head.style.color = '#8a8a8a';
    head.style.pointerEvents = 'none';
    menu.appendChild(head);
    ZONES.filter((z) => z !== cur).forEach((z) => {
      const mi = document.createElement('div');
      mi.className = 'menu-item';
      mi.textContent = ZONE_LABELS[z] + (z === PAGES[pageId].native ? '（默认）' : '');
      mi.addEventListener('click', () => { menu.classList.add('hidden'); dockPage(pageId, z); });
      menu.appendChild(mi);
    });
    const home = document.createElement('div');
    home.className = 'menu-item';
    home.textContent = '各页面回到默认位置';
    home.addEventListener('click', () => {
      menu.classList.add('hidden');
      Object.keys(PAGES).forEach((id) => { state.dock[id] = PAGES[id].native; });
      state.zoneActive = { left: 'explorer', right: 'outline', bottom: 'output', main: '', tabsHostInner: '' };
      state.mainMode = 'file';
      renderDocks(); applyMainMode();
      log('页面布局已重置为默认');
    });
    menu.appendChild(home);
    menu.classList.remove('hidden');
    menu.style.left = Math.min(ev.clientX, innerWidth - 220) + 'px';
    menu.style.top = Math.min(ev.clientY, innerHeight - 200) + 'px';
    ev.stopPropagation();
  }

  /* ---------------- 搜索（按文件名） ---------------- */

  async function doSearch() {
    const q = $('search-input').value.trim();
    const box = $('search-results');
    box.textContent = '';
    if (!q) return;
    let hits = [];
    try {
      const r = await api('find?name=' + encodeURIComponent(q));
      hits = (r.paths || []).map((x) => x.path);
    } catch (e) {
      log('搜索失败：' + e.message, true);
      return;
    }
    hits.slice(0, 50).forEach((p) => {
      const row = document.createElement('div');
      row.className = 'row';
      const icon = document.createElement('span');
      icon.className = 'ficon';
      icon.textContent = '◇';
      const name = document.createElement('span');
      name.textContent = p;
      row.append(icon, name);
      row.addEventListener('click', () => openFile(p));
      box.appendChild(row);
    });
    log('搜索 "' + q + '"：' + hits.length + ' 个结果');
  }

  /* ---------------- 查找 / 替换（当前文件，Ctrl+F / Ctrl+H） ---------------- */

  const findState = {
    open: false,          // 查找会话是否由快捷键唤起（再按同一快捷键返回原面板）
    replaceMode: false,   // 替换行是否展开
    caseSensitive: false,
    matches: [],          // [{start, end}]，基于 editor.value（只读分页视图为当前页）
    index: -1,
    prevLeft: '',         // 唤起前左栏激活页，关闭时还原
    prevHidden: false,    // 唤起前左栏是否折叠
  };
  const FIND_MAX = 100000;

  let findCharW = 0;
  function findCharWidth() {
    if (findCharW) return findCharW;
    const cs = getComputedStyle(editor);
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = cs.fontSize + ' ' + cs.fontFamily;
    findCharW = ctx.measureText('M').width || 8;
    return findCharW;
  }

  /** 高亮层内容容器：外层只负责定位与裁剪，内层承载文字并用 transform 跟随滚动。 */
  function hlInner(layer) {
    if (!layer._inner || layer._inner.parentElement !== layer) {
      layer.textContent = '';
      const inner = document.createElement('div');
      inner.className = 'hl-inner';
      layer.appendChild(inner);
      layer._inner = inner;
    }
    return layer._inner;
  }

  /** 高亮层几何 / 字体与 textarea 精确对齐（尺寸变化时由 ResizeObserver 重调）。 */
  function syncHlBox() {
    const cs = getComputedStyle(editor);
    const r = editor.getBoundingClientRect();
    const base = $('editor-main').getBoundingClientRect();
    for (const hl of [$('syntax-hl'), $('find-hl')]) {
      hl.style.left = (r.left - base.left) + 'px';
      hl.style.top = (r.top - base.top) + 'px';
      hl.style.width = r.width + 'px';
      hl.style.height = r.height + 'px';
      const inner = hlInner(hl);
      inner.style.fontFamily = cs.fontFamily;
      inner.style.fontSize = cs.fontSize;
      inner.style.lineHeight = cs.lineHeight;
      inner.style.letterSpacing = cs.letterSpacing;
      inner.style.padding = cs.padding;
      inner.style.tabSize = cs.tabSize;
      const at = tabOf(state.active);
      const on = !!(at && at.wrap && !at.image && !at.ext && !at.card && !at.slice);
      // 换行时层宽须用 clientWidth（扣除纵向滚动条），否则折行点比 textarea 宽出一个滚动条、深滚动漂移
      hl.style.width = (on ? editor.clientWidth : r.width) + 'px';
      inner.style.whiteSpace = on ? 'pre-wrap' : 'pre';
      inner.style.overflowWrap = on ? 'break-word' : 'normal';
      inner.style.width = on ? '100%' : 'max-content';
      inner.style.boxSizing = on ? 'border-box' : 'content-box';
    }
    syncHlScroll();
  }

  /** 滚动同步：内容层直接按 textarea 滚动量平移。
   *  不用 scrollTop（会被各层自身 scrollHeight 钳位，长文件深滚动时与光标漂移）。 */
  function syncHlScroll() {
    const x = editor.scrollLeft, y = editor.scrollTop;
    for (const id of ['syntax-hl', 'find-hl']) {
      const inner = $(id)._inner;
      if (inner) inner.style.transform = 'translate(' + (-x) + 'px,' + (-y) + 'px)';
    }
  }

  /** 渲染查找高亮层：全部匹配淡色底纹，当前匹配亮色底纹（>2000 个时只画当前匹配）。
   *  焦点在查找框时 textarea 原生选区不可见，靠本层让用户看到匹配位置。 */
  function renderFindHighlight() {
    const hl = $('find-hl');
    const st = findState;
    const t = tabOf(state.active);
    if (!st.open || !st.matches.length || !t || t.image || t.ext || t.card || state.mainMode !== 'file') {
      hl.classList.add('hidden');
      if (hl._val !== null && hl._val !== undefined) { hlInner(hl).textContent = ''; hl._val = null; }
      return;
    }
    const val = editor.value;
    const sig = st.index + ':' + st.matches.length + ':' + st.caseSensitive;
    if (hl._val !== val || hl._sig !== sig) {
      const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      let html = '';
      let pos = 0;
      const put = (m, cur) => {
        html += esc(val.slice(pos, m.start)) + '<mark' + (cur ? ' class="cur"' : '') + '>' + esc(val.slice(m.start, m.end)) + '</mark>';
        pos = m.end;
      };
      if (st.matches.length <= 2000) st.matches.forEach((m, i) => put(m, i === st.index));
      else if (st.index >= 0) put(st.matches[st.index], true);
      html += esc(val.slice(pos));
      hlInner(hl).innerHTML = html;
      hl._val = val;
      hl._sig = sig;
    }
    hl.classList.remove('hidden');
    syncHlBox();
  }

  /** 选中并滚动到第 idx 个匹配（焦点保留在查找框，选区以灰色高亮显示）。 */
  function revealMatch(idx) {
    const m = findState.matches[idx];
    if (!m) return;
    editor.setSelectionRange(m.start, m.end);
    if (editor.clientHeight > 0) {
      const lh = parseFloat(getComputedStyle(editor).lineHeight) || 19;
      const before = editor.value.slice(0, m.start);
      const line = before.split('\n').length - 1;
      const col = m.start - (before.lastIndexOf('\n') + 1);
      const top = lineTop(line);
      if (top < editor.scrollTop + lh || top > editor.scrollTop + editor.clientHeight - 2 * lh) {
        editor.scrollTop = Math.max(0, top - editor.clientHeight / 2);
      }
      const x = col * findCharWidth();
      if (x < editor.scrollLeft || x > editor.scrollLeft + editor.clientWidth - 60) {
        editor.scrollLeft = Math.max(0, x - editor.clientWidth / 2);
      }
      gutter.scrollTop = editor.scrollTop;
      syncHlScroll();
    }
    updateCursor();
    renderFindHighlight();
  }

  function updateFindCount() {
    const el = $('find-count');
    const t = tabOf(state.active);
    if (!t || t.image || t.ext || t.card || state.mainMode !== 'file') { el.textContent = '未打开文件'; return; }
    if (!$('find-input').value) { el.textContent = '输入以查找'; return; }
    const n = findState.matches.length;
    const suffix = t.slice ? '（当前页内）' : '';
    el.textContent = n
      ? (findState.index + 1) + ' / ' + (n >= FIND_MAX ? FIND_MAX + '+' : n) + suffix
      : '无结果' + suffix;
  }

  /** 重新计算全部匹配；选中最靠近光标（向后）的一个；reveal 为真时滚动定位。 */
  function findRefresh(reveal) {
    const st = findState;
    st.matches = [];
    st.index = -1;
    const q = $('find-input').value;
    const t = tabOf(state.active);
    if (q && t && !t.image && !t.ext && !t.card && state.mainMode === 'file') {
      const hay = st.caseSensitive ? editor.value : editor.value.toLowerCase();
      const needle = st.caseSensitive ? q : q.toLowerCase();
      let i = hay.indexOf(needle);
      while (i !== -1 && st.matches.length < FIND_MAX) {
        st.matches.push({ start: i, end: i + needle.length });
        i = hay.indexOf(needle, i + needle.length);
      }
    }
    if (st.matches.length) {
      const from = editor.selectionStart || 0;
      let idx = st.matches.findIndex((m) => m.start >= from);
      if (idx === -1) idx = 0;
      st.index = idx;
      if (reveal) revealMatch(idx);
    }
    updateFindCount();
    if (!reveal) renderFindHighlight();
  }

  /** 下一个 / 上一个匹配（循环）。 */
  function findStep(dir) {
    const st = findState;
    if (!st.matches.length) { findRefresh(true); if (!st.matches.length) return; }
    st.index = (st.index + dir + st.matches.length) % st.matches.length;
    revealMatch(st.index);
    updateFindCount();
  }

  function setReplaceMode(on) {
    findState.replaceMode = on;
    $('replace-row').classList.toggle('hidden', !on);
    $('replace-actions').classList.toggle('hidden', !on);
    $('find-replace-toggle').classList.toggle('on', on);
  }

  /** 替换当前匹配并跳到下一个（从替换点之后继续，避免替换文本含查找词时原地打转）。 */
  function replaceOne() {
    const t = tabOf(state.active);
    if (!t || state.mainMode !== 'file') { toast('请先在编辑器中打开一个文件'); return; }
    if (t.slice) { toast('当前为只读分页视图，不支持替换'); return; }
    if (!findState.matches.length) { toast('没有可替换的匹配'); return; }
    if (findState.index < 0) findState.index = 0;
    const m = findState.matches[findState.index];
    editor.setRangeText($('replace-input').value, m.start, m.end, 'end');
    markDirty();
    findRefresh(true);
    $('replace-input').focus();
  }

  /** 全部替换：倒序逐个 setRangeText，保留原生撤销栈。 */
  function replaceAll() {
    const t = tabOf(state.active);
    if (!t || state.mainMode !== 'file') { toast('请先在编辑器中打开一个文件'); return; }
    if (t.slice) { toast('当前为只读分页视图，不支持替换'); return; }
    if (!findState.matches.length) { toast('没有可替换的匹配'); return; }
    const rep = $('replace-input').value;
    const n = findState.matches.length;
    for (let i = n - 1; i >= 0; i--) {
      const m = findState.matches[i];
      editor.setRangeText(rep, m.start, m.end, 'preserve');
    }
    markDirty();
    findRefresh(false);
    toast('已替换 ' + n + ' 处');
    log('替换 "' + $('find-input').value + '" → "' + rep + '"：' + n + ' 处（' + t.path + '）');
    $('replace-input').focus();
  }

  /** 搜索面板当前是否可见（页面可被移到任意区域）。 */
  function searchPanelVisible() {
    const node = pageNode('search');
    if (!node || node.classList.contains('hidden')) return false;
    const zone = state.dock.search;
    if (zone === 'left') return !$('sidebar').classList.contains('hidden');
    if (zone === 'right') return !$('sidebar-right').classList.contains('hidden');
    if (zone === 'bottom') return !$('panel').classList.contains('hidden');
    return state.mainMode === 'page' && state.zoneActive.main === 'search';
  }

  /** Ctrl+F / Ctrl+H 入口：唤起搜索面板并聚焦查找框；同一快捷键再按一次返回原面板。
   *  已打开时 Ctrl+F ↔ Ctrl+H 互按：在查找 / 替换模式间切换，不关闭面板。 */
  function openFindReplace(withReplace) {
    if (findState.open && searchPanelVisible()) {
      if (withReplace !== findState.replaceMode) {
        setReplaceMode(withReplace);
        $(withReplace ? 'replace-input' : 'find-input').focus();
        return;
      }
      closeFind();
      return;
    }
    findState.prevLeft = state.zoneActive.left;
    findState.prevHidden = $('sidebar').classList.contains('hidden');
    findState.open = true;
    setReplaceMode(withReplace);
    ensurePageVisible('search');
    // 编辑器已有选区（单行）时自动带入查找框
    if (state.mainMode === 'file' && tabOf(state.active)) {
      const sel = editor.value.slice(editor.selectionStart, editor.selectionEnd);
      if (sel && !sel.includes('\n')) $('find-input').value = sel;
      findRefresh(true);
    } else updateFindCount();
    $('find-input').focus();
    $('find-input').select();
    renderFindHighlight();
  }

  /** 关闭查找会话：左栏还原到唤起前的面板，焦点交回编辑器。 */
  function closeFind() {
    findState.open = false;
    renderFindHighlight();
    if (state.dock.search === 'left') {
      const prev = findState.prevLeft;
      const ok = prev && prev !== 'search' && PAGES[prev] && state.dock[prev] === 'left';
      state.zoneActive.left = ok ? prev : 'explorer';
      renderDocks();
      if (findState.prevHidden) showZone('left', false);
    }
    if (state.active && state.mainMode === 'file') { editor.focus(); updateCursor(); }
  }

  /** Ctrl+F1 截图兑底触发：全局热键注册成功时按键被系统直接消费（不会走到这里）；
   *  热键被占用/未注册时经 /api/screencut 触发（exe 内置，node 版代理到截图助手）。 */
  async function triggerScreencut() {
    try {
      await api('screencut', { method: 'POST', body: JSON.stringify({ action: 'trigger' }) });
      toast('截图已触发：拖动框选区域，松开完成（Esc / 右键取消）');
    } catch (e) {
      toast('截图不可用：' + e.message);
    }
  }

  /* ---------------- 运行和调试 ---------------- */

  let runtimesLoaded = false;

  async function loadRuntimes(force) {
    if (runtimesLoaded && !force) return;
    $('run-meta').textContent = force ? '（重新扫描中…）' : '（环境扫描中…）';
    try {
      const data = force ? await api('rescan', { method: 'POST' }) : await api('runtime');
      state.runtimes = data.runtimes || [];
      runtimeScannedAt = data.scannedAt || '';
      renderRuntimes();
      runtimesLoaded = true;
      log((force ? '重新扫描' : '加载') + '本机运行环境：' + state.runtimes.length + ' 个' + (state.runtimes.length ? '（' + state.runtimes.map((r) => r.name).join(', ') + '）' : ''));
    } catch (e) {
      $('run-meta').textContent = '环境加载失败：' + e.message;
      log('运行环境加载失败：' + e.message, true);
    }
  }

  let runtimeScannedAt = '';

  function renderRuntimes() {
    const sel = $('runtime-select');
    const list = $('run-list');
    sel.textContent = '';
    list.textContent = '';

    if (!state.runtimes.length) {
      const empty = document.createElement('div');
      empty.className = 'run-empty';
      empty.textContent = '未在 PATH 上发现任何运行环境，请安装后点 ↻ 重新扫描。';
      list.appendChild(empty);
      $('run-meta').textContent = '扫描于 ' + (runtimeScannedAt || '-') + ' · 0 个环境';
      return;
    }

    state.runtimes.forEach((rt) => {
      const opt = document.createElement('option');
      opt.value = rt.name;
      opt.textContent = rt.label + (rt.version ? '  ' + rt.version : '');
      sel.appendChild(opt);

      const item = document.createElement('div');
      item.className = 'run-item';
      item.title = rt.path;
      const name = document.createElement('div');
      const nm = document.createElement('span');
      nm.className = 'rt-name';
      nm.textContent = rt.name;
      const ver = document.createElement('span');
      ver.className = 'rt-ver';
      ver.textContent = rt.version || '';
      name.append(nm, ver);
      const p = document.createElement('div');
      p.className = 'rt-path';
      p.textContent = rt.path;
      item.append(name, p);
      item.addEventListener('click', () => { sel.value = rt.name; saveLs('studio-runtime', rt.name); });
      list.appendChild(item);
    });

    $('run-meta').textContent = '扫描于 ' + (runtimeScannedAt || '-') + ' · ' + state.runtimes.length + ' 个环境';
    syncRuntimeSelect();
  }

  /** 按当前文件扩展名选中默认运行环境。 */
  function syncRuntimeSelect() {
    const sel = $('runtime-select');
    if (!sel.options.length) return;
    const ext = '.' + (state.active.split('.').pop() || '');
    const match = state.runtimes.find((r) => (r.exts || []).includes(ext));
    let saved = '';
    try { saved = JSON.parse(localStorage.getItem('studio-runtime') || '""') || ''; } catch { /* ignore */ }
    if (match) sel.value = match.name;
    else if (state.runtimes.some((r) => r.name === saved)) sel.value = saved;
    else sel.selectedIndex = 0;
  }

  function consoleBlock(text, cls) {
    const box = $('console-log');
    const div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = text;
    box.appendChild(div);
    while (box.children.length > 400) box.removeChild(box.firstChild);
    box.parentElement.scrollTop = box.parentElement.scrollHeight;
  }

  function openConsolePanel() {
    ensurePageVisible('console');
  }

  async function runCurrentFile() {
    if (!state.active) { toast('请先在编辑器中打开一个文件'); return; }
    const dirtyTab = tabOf(state.active);
    if (dirtyTab && dirtyTab.dirty) {
      await saveTab(state.active);
    }
    const sel = $('runtime-select');
    const rtName = sel.value;
    if (!rtName) { toast('本机未发现运行环境，请先扫描'); return; }
    const rt = state.runtimes.find((r) => r.name === rtName);

    const btn = $('btn-run-file');
    btn.disabled = true;
    btn.textContent = '… 运行中';
    openConsolePanel();
    consoleBlock('$ ' + (rt ? rt.label : rtName) + '  ' + state.active, 'cmd');
    consoleBlock('──────────', 'sep');
    try {
      const r = await api('run', { method: 'POST', body: JSON.stringify({ path: state.active, runtime: rtName, ...(tabOf(state.active)?.abs ? { abs: 1 } : {}) }) });
      if (r.ran === false) {
        consoleBlock('编译失败：', 'e');
        if (r.stderr) consoleBlock(r.stderr, 'e');
        log('运行 ' + state.active + ' 编译失败', true);
      } else {
        if (r.compile && r.compile.stderr) consoleBlock('[编译警告] ' + r.compile.stderr, 'dim');
        if (r.stdout) consoleBlock(r.stdout, '');
        if (r.stderr) consoleBlock(r.stderr, 'e');
      }
      const meta = (r.timedOut ? '（超时终止） ' : '') + '— exit ' + r.exitCode + ' · ' + r.ms + 'ms';
      consoleBlock(meta, 'dim');
      log('运行 ' + state.active + ' @ ' + rtName + ' → exit ' + r.exitCode + '（' + r.ms + 'ms）');
    } catch (e) {
      consoleBlock('运行失败：' + e.message, 'e');
      log('运行失败 ' + state.active + '：' + e.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '▶ 运行文件';
    }
  }

  /* ---------------- 区域拖拽调宽/调高（左栏、右栏、底栏全部可调） ---------------- */

  const SASH = {
    defaultW: 260,   // 左右栏默认宽（双击还原）
    defaultH: 180,   // 底栏默认高
    foldW: 60,       // 左右栏拖到低于此宽 = 折叠整栏
    foldH: 34,       // 底栏拖到低于此高 = 折叠整栏
    padX: 96,        // 屏幕两侧保留量（防拖满屏）
    padY: 140,       // 顶栏+状态栏保留量
  };

  function setZoneWidth(el, w) {
    el.style.width = Math.max(0, Math.round(w)) + 'px';
    return Math.round(w);
  }

  /**
   * 水平拖拽条：side='left'（右拖变宽） | 'right'（右拖变窄）
   * 拖到 foldW 以下松手 → 整栏折叠；折叠后双击/快捷键/活动栏恢复。
   */
  function bindSash(sashEl, sidebarEl, side, lsKey, foldFlag, restoreWKey) {
    let startX = 0;
    let startW = 0;
    let dragging = false;

    function apply(clientX) {
      const dx = clientX - startX;
      const w = side === 'left' ? startW + dx : startW - dx;
      setZoneWidth(sidebarEl, w);
    }

    sashEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      startX = e.clientX;
      startW = sidebarEl.getBoundingClientRect().width;
      sashEl.classList.add('dragging');
      document.body.classList.add('sash-resizing');
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      apply(e.clientX);
    });

    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      sashEl.classList.remove('dragging');
      document.body.classList.remove('sash-resizing');
      const w = Math.round(sidebarEl.getBoundingClientRect().width);
      if (w < SASH.foldW) {
        // 折叠：记录上次可用宽度，隐藏整栏
        saveLs(restoreWKey, Math.max(SASH.defaultW, w));
        showZone(side === 'left' ? 'left' : 'right', false);
      } else {
        saveLs(lsKey, Math.min(w, innerWidth * 0.85));
      }
    });

    // 双击还原默认宽（未折叠时）
    sashEl.addEventListener('dblclick', () => {
      setZoneWidth(sidebarEl, SASH.defaultW);
      saveLs(lsKey, SASH.defaultW);
    });
  }

  /** 恢复某个侧栏的宽度与显隐（init 用）。 */
  function restoreSidebar(side) {
    const el = $(side === 'left' ? 'sidebar' : 'sidebar-right');
    const w = loadLs(side === 'left' ? 'studio-sidebar-w' : 'studio-sidebar-right-w', 0);
    if (w > SASH.foldW && w <= innerWidth * 0.85) setZoneWidth(el, w);
    const hid = loadLs(side === 'left' ? 'studio-left-hidden' : 'studio-right-hidden', false);
    if (hid) showZone(side, false);
  }

  /** 底栏垂直拖拽：调高度，拖到底部折叠。 */
  function bindVSash(sashEl, panelEl) {
    let startY = 0;
    let startH = 0;
    let dragging = false;

    function apply(clientY) {
      const dy = clientY - startY;
      const h = startH - dy;
      panelEl.style.height = Math.max(0, Math.round(h)) + 'px';
    }

    sashEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || panelEl.classList.contains('hidden')) return;
      dragging = true;
      startY = e.clientY;
      startH = panelEl.getBoundingClientRect().height;
      sashEl.classList.add('dragging');
      document.body.classList.add('sash-resizing-v');
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      apply(e.clientY);
    });

    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      sashEl.classList.remove('dragging');
      document.body.classList.remove('sash-resizing-v');
      const h = Math.round(panelEl.getBoundingClientRect().height);
      if (h < SASH.foldH) {
        saveLs('studio-panel-last-h', Math.max(SASH.defaultH, h));
        showZone('bottom', false);
      } else {
        saveLs('studio-panel-h', Math.min(h, innerHeight - SASH.padY));
      }
    });

    sashEl.addEventListener('dblclick', () => {
      panelEl.style.height = SASH.defaultH + 'px';
      saveLs('studio-panel-h', SASH.defaultH);
    });
  }

  function restoreBottom() {
    const panel = $('panel');
    const h = loadLs('studio-panel-h', 0);
    if (h > SASH.foldH && h <= innerHeight - SASH.padY) panel.style.height = h + 'px';
    else panel.style.height = SASH.defaultH + 'px';
    if (!loadLs(LS_KEYS.panelOpen, false)) showZone('bottom', false);
    else $('sash-bottom').classList.remove('hidden');
  }

  bindSash($('sash-left'), $('sidebar'), 'left', 'studio-sidebar-w', 'studio-left-hidden', 'studio-left-last-w');
  bindSash($('sash-right'), $('sidebar-right'), 'right', 'studio-sidebar-right-w', 'studio-right-hidden', 'studio-right-last-w');
  bindVSash($('sash-bottom'), $('panel'));

  /* ---------------- 快捷键驱动的页面移动 ---------------- */

  /** 判定"当前页面"：主页面（页面模式）> 右侧栏激活 > 左侧栏激活（含标签页内部）。 */
  function currentPageAndZone() {
    if (state.mainMode === 'page' && state.zoneActive.main && state.dock[state.zoneActive.main] === 'main') {
      return { id: state.zoneActive.main, zone: 'main' };
    }
    const rightVisible = !$('sidebar-right').classList.contains('hidden');
    if (rightVisible && state.zoneActive.right && state.dock[state.zoneActive.right] === 'right') {
      return { id: state.zoneActive.right, zone: 'right' };
    }
    const leftVisible = !$('sidebar').classList.contains('hidden');
    if (leftVisible) {
      if (state.zoneActive.left === 'tabshost') {
        if (state.zoneActive.tabsHostInner && state.dock[state.zoneActive.tabsHostInner] === 'left') {
          return { id: state.zoneActive.tabsHostInner, zone: 'left' };
        }
      } else if (state.zoneActive.left && state.dock[state.zoneActive.left] === 'left') {
        return { id: state.zoneActive.left, zone: 'left' };
      }
    }
    return null;
  }

  /** 方向移动：up=底栏→主区；down=当前页→底栏；left/right 按 右→主→左 / 左→主→右 链条。 */
  function pageMove(dir) {
    if (dir === 'up') {
      const id = state.zoneActive.bottom;
      if (id && PAGES[id] && state.dock[id] === 'bottom') { dockPage(id, 'main'); }
      else toast('底部面板没有激活页面');
      return;
    }
    const cur = currentPageAndZone();
    if (!cur) { toast('当前没有激活页面'); return; }
    if (dir === 'down') {
      if (cur.zone === 'bottom') { toast('页面已在底部面板'); return; }
      dockPage(cur.id, 'bottom');
    } else if (dir === 'left') {
      if (cur.zone === 'right') dockPage(cur.id, 'main');
      else if (cur.zone === 'main') dockPage(cur.id, 'left');
      else toast('「' + PAGES[cur.id].title + '」已在最左侧');
    } else if (dir === 'right') {
      if (cur.zone === 'left') dockPage(cur.id, 'main');
      else if (cur.zone === 'main') dockPage(cur.id, 'right');
      else toast('「' + PAGES[cur.id].title + '」已在最右侧');
    }
  }

  /* ---------------- 快捷键列表模态 ---------------- */

  let shortcutCache = null;

  async function openShortcutModal() {
    const modal = $('shortcut-modal');
    modal.classList.remove('hidden');
    const box = $('shortcut-groups');
    box.textContent = '';
    try {
      if (!shortcutCache) shortcutCache = await api('shortcuts');
      const groups = [];
      (shortcutCache.shortcuts || []).forEach((s) => {
        const g = s.group || '其他';
        if (!groups[g]) groups[g] = [];
        groups[g].push(s);
      });
      Object.keys(groups).forEach((g) => {
        const title = document.createElement('div');
        title.className = 'sc-group-title';
        title.textContent = g;
        box.appendChild(title);
        groups[g].forEach((s) => {
          const row = document.createElement('div');
          row.className = 'sc-row';
          const k = document.createElement('span');
          k.className = 'sc-key';
          k.textContent = s.key;
          const d = document.createElement('span');
          d.className = 'sc-desc';
          d.textContent = s.description;
          row.append(k, d);
          box.appendChild(row);
        });
      });
    } catch (e) {
      box.textContent = '快捷键列表加载失败：' + e.message;
    }
  }

  $('shortcut-close').addEventListener('click', () => $('shortcut-modal').classList.add('hidden'));
  $('shortcut-modal').addEventListener('click', (ev) => {
    if (ev.target === $('shortcut-modal')) $('shortcut-modal').classList.add('hidden');
  });

  /* ---------------- 集成终端 ---------------- */

  const term = {
    sessions: [],        // {sid, shell, cwd, rc, history: []}
    active: '',          // 激活会话 sid
    outputOffset: {},    // sid → 已取走的 buffer 长度
    polling: null,
    historyIdx: -1,
  };

  const termInput = $('term-input');
  const termLog = $('term-log');

  function termActiveSession() { return term.sessions.find((s) => s.sid === term.active); }

  function termRenderChips() {
    const chips = $('term-chips');
    chips.textContent = '';
    term.sessions.forEach((s) => {
      const chip = document.createElement('span');
      chip.className = 'term-chip' + (s.sid === term.active ? ' active' : '');
      chip.textContent = s.shell;
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = '×';
      x.title = '关闭该终端';
      chip.appendChild(x);
      chip.addEventListener('click', (ev) => {
        if (ev.target === x) { termKill(s.sid); return; }
        termSwitch(s.sid);
      });
      chips.appendChild(chip);
    });
  }

  function termPromptOf(s) {
    const s0 = s || termActiveSession();
    return (s0 ? (s0.cwd || 'workspace').split(/[\\/]/).pop() : 'workspace') + '>';
  }

  function termScrollBottom() {
    termLog.scrollTop = termLog.scrollHeight;
  }

  async function termStart(shell) {
    try {
      const r = await api('term', { method: 'POST', body: JSON.stringify({ action: 'start', shell }) });
      const sess = { sid: r.sid, shell: r.shell, cwd: 'workspace', rc: 0, history: [] };
      term.sessions.push(sess);
      term.outputOffset[r.sid] = 0;
      termSwitch(r.sid);
      termStartPolling(); // 不依赖页签切换：任何路径新建终端都必须立即启动输出轮询（ensurePageVisible 会绕过 setPanelTab）
      termAppend('（已启动 ' + r.shell + ' · 工作目录 web-studio\\workspace）\r\n');
      termInput.focus();
      ensurePageVisible('terminal');
    } catch (e) {
      toast('终端启动失败：' + e.message);
      log('终端启动失败：' + e.message, true);
    }
  }

  function termAppend(text) {
    termLog.textContent += text;
    // 控制总长
    const total = termLog.textContent.length;
    if (total > 200_000) termLog.textContent = termLog.textContent.slice(total - 200_000);
    termScrollBottom();
  }

  function termSwitch(sid) {
    term.active = sid;
    termRenderChips();
    renderTermPrompt();
  }

  function renderTermPrompt() {
    const s = termActiveSession();
    $('term-prompt').textContent = s ? (s.shell === 'powershell' ? 'PS ' + termPromptOf(s) : termPromptOf(s)) : 'workspace>';
    termRenderStatus();
  }

  function termRenderStatus() {
    const s = termActiveSession();
    if (s && typeof s.rc === 'number' && s.rc !== 0) {
      $('term-prompt').title = '上一条命令退出码 ' + s.rc;
    }
  }

  function termPollOnce() {
    term.sessions.forEach(async (s) => {
      try {
        const r = await api('term', { method: 'POST', body: JSON.stringify({ action: 'output', sid: s.sid, offset: term.outputOffset[s.sid] || 0 }) });
        s.strikes = 0;
        if (r.data) {
          term.outputOffset[s.sid] = r.next;
          if (s.sid === term.active) {
            // 拆行展示：标记驱动 cwd 已由后端剥离
            termAppend(r.data);
          }
          s.cwd = r.cwd || s.cwd;
          s.rc = r.rc;
          if (s.sid === term.active) renderTermPrompt();
        }
        if (r.exited && s.sid === term.active) renderTermPrompt();
      } catch {
        // 会话失效（服务重启/被清理）：连续失败 5 次后自动移出列表，避免无限 404 轮询
        s.strikes = (s.strikes || 0) + 1;
        if (s.strikes >= 5) {
          term.sessions = term.sessions.filter((x) => x !== s);
          if (term.active === s.sid) {
            term.active = '';
            if (term.sessions.length) termSwitch(term.sessions[term.sessions.length - 1].sid);
            else { termRenderChips(); renderTermPrompt(); }
          } else {
            termRenderChips();
          }
          termAppend('（一个 ' + (s.shell || '') + ' 终端已失效，自动移出列表）\r\n');
        }
      }
    });
  }

  function termStartPolling() {
    if (term.polling) return;
    term.polling = setInterval(termPollOnce, 700);
  }

  async function termSend(cmdText) {
    const s = termActiveSession();
    if (!s) { toast('没有活动终端，点「＋ 新建」'); return; }
    const clean = cmdText.trim();
    // 命令回显由服务端完成（无 TTY 下 cmd /Q 与 powershell 均不回显，服务端补一行命令文本）
    if (clean) {
      s.history.push(clean);
      term.historyIdx = s.history.length;
    }
    try {
      await api('term', { method: 'POST', body: JSON.stringify({ action: 'input', sid: s.sid, cmd: clean }) });
    } catch (e) {
      termAppend('（发送失败：' + e.message + '）\r\n');
    }
  }

  async function termKill(sid) {
    try { await api('term', { method: 'POST', body: JSON.stringify({ action: 'kill', sid }) }); } catch { /* ignore */ }
    const idx = term.sessions.findIndex((s) => s.sid === sid);
    if (idx >= 0) {
      const s = term.sessions[idx];
      if (s.sid === term.active) {
        term.sessions.splice(idx, 1);
        if (term.sessions.length) termSwitch(term.sessions[term.sessions.length - 1].sid);
        else { term.active = ''; termRenderChips(); renderTermPrompt(); }
      } else {
        term.sessions.splice(idx, 1);
      }
    }
    log('终端会话已关闭');
  }

  function termClear() {
    termLog.textContent = '';
  }

  $('term-new-btn').addEventListener('click', () => termStart($('term-new-shell').value));
  $('term-clear-btn').addEventListener('click', termClear);
  $('term-kill-btn').addEventListener('click', () => { if (term.active) termKill(term.active); else toast('没有活动终端'); });

  termInput.addEventListener('keydown', async (e) => {
    const s = termActiveSession();
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = termInput.value;
      termInput.value = '';
      await termSend(v);
    } else if (e.key === 'ArrowUp' && s) {
      e.preventDefault();
      if (term.historyIdx > 0) { term.historyIdx--; termInput.value = s.history[term.historyIdx] || ''; }
    } else if (e.key === 'ArrowDown' && s) {
      e.preventDefault();
      if (term.historyIdx < s.history.length) { term.historyIdx++; termInput.value = s.history[term.historyIdx] || ''; }
    } else if (e.key.toLowerCase() === 'l' && e.ctrlKey) {
      e.preventDefault();
      termClear();
    }
  });

  /** 从服务端找回会话（页面刷新后 UI 丢失 sid 时）：有则恢复并重播输出，没有则退回新建。 */
  async function termResume() {
    try {
      const r = await api('term', { method: 'POST', body: JSON.stringify({ action: 'list' }) });
      const live = (r.sessions || []).filter((x) => !x.exited && x.origin !== 'sandbox'); // 沙盒会话由沙盒面板自己找回/清理，不抢进主终端
      if (live.length) {
        live.forEach((x) => {
          if (!term.sessions.some((s) => s.sid === x.sid)) {
            term.sessions.push({ sid: x.sid, shell: x.shell, cwd: 'workspace', rc: x.rc || 0, history: [] });
            term.outputOffset[x.sid] = 0;
          }
        });
        const liveIds = new Set(live.map((x) => x.sid));
        term.sessions = term.sessions.filter((s) => liveIds.has(s.sid));
        if (!term.sessions.some((s) => s.sid === term.active)) termSwitch(term.sessions[term.sessions.length - 1].sid);
        else { termRenderChips(); renderTermPrompt(); }
        termAppend('（已找回 ' + live.length + ' 个服务端终端会话，输出将重播）\r\n');
        log('已恢复服务端终端会话 ×' + live.length);
      } else {
        await termStart('cmd');
      }
    } catch {
      await termStart('cmd');
    }
  }

  // 切到终端页签时聚焦输入行；首次切到：先找回服务端会话，没有才新建
  let termAutoStarted = false;
  const origSetPanelTab = setPanelTab;
  setPanelTab = function (name) {
    origSetPanelTab(name);
    if (name === 'terminal') {
      if (!termAutoStarted && !term.sessions.length) {
        termAutoStarted = true;
        termResume();
      }
      termStartPolling();
      setTimeout(() => termInput.focus(), 50);
    }
    if (name === 'sandbox') {
      // 培训沙盒：切到沙盒页签即拉起沙盒 shell 并聚焦命令行
      if (state.manifest && !sb.sid) sandboxStart();
      setTimeout(() => { try { $('sandbox-input').focus(); } catch { /* ignore */ } }, 50);
    }
  };

  /* ---------------- 培训演示项目（manifest.json · kind=training-demo） ----------------
     工作区根带 manifest.json 且 kind=training-demo 时进入培训模式：
       左栏  = 课程章节视图（章节 + 代码库列表，点击章节 → 右栏渲染讲义 + 主区载入沙盒代码）
       右栏  = 渲染视图（章节网页）
       主区  = 沙盒代码编辑视图
       底部  = 沙盒标签（左：沙盒目录树；右：沙盒执行 shell；一键启动沙盒运行环境） */

  /** 载入当前工作区的 manifest.json：培训模式初始化总入口。 */
  async function loadManifest() {
    let m = null;
    try {
      const r = await api('manifest');
      m = r.manifest || null;
    } catch { m = null; }
    state.manifest = m;
    // 活动栏「课程章节」按钮仅培训模式显示
    const cbtn = document.querySelector('.act-btn[data-view="course"]');
    if (cbtn) cbtn.classList.toggle('hidden', !m);
    if (!m) {
      // 非培训工作区：沙盒会话不再需要 → 立即关闭（不留到 30 分钟闲置回收）
      if (sb.sid) {
        try { await api('term', { method: 'POST', body: JSON.stringify({ action: 'kill', sid: sb.sid }) }); } catch { /* ignore */ }
        sb.sid = ''; sb.offset = 0; sb.cwd = ''; sb.backoffUntil = 0;
      }
      // 修正 zoneActive 并重新 dock（course/sandbox 页面隐藏）
      if (state.zoneActive.left === 'course') state.zoneActive.left = 'explorer';
      if (state.zoneActive.bottom === 'sandbox') state.zoneActive.bottom = 'output';
      renderDocks();
      return;
    }
    // 沙盒启动按钮提示 = manifest 定义的启动命令
    const s = m.sandbox || {};
    const bootCmd = s.start || (s.entry ? (s.runtime || 'node') + ' ' + s.entry : '');
    $('sandbox-boot-btn').title = bootCmd ? '在沙盒 shell 中执行：' + bootCmd : 'manifest.json 未定义 sandbox.start / sandbox.entry';
    // 沙盒会话回收：关闭切换工作区前遗留的旧会话；找回本工作区残留会话（页面刷新后复用，不重复新建）
    await reclaimSandboxSession(m);
    renderCourseView();
    renderSandboxFiles();
    applyTrainingLayout();
    sandboxStartPolling();
    renderSandboxPrompt();
    // 恢复上次浏览章节（无记忆则第一章）
    const lastId = loadLs(wsKey('studio-course-chapter'), '');
    const chs = m.chapters || [];
    const ch = chs.find((c) => c.id === lastId) || chs[0];
    if (ch) await openChapter(ch.id, { silent: true });
    log('培训演示项目已载入：「' + (m.name || '未命名课程') + '」（' + chs.length + ' 章 · 沙盒目录 ' + (s.dir || 'workspace') + '）');
  }

  /** 沙盒会话回收与复用（防泄漏）：
   *  · 切换工作区时旧沙盒会话的工作目录已属旧工作区 → 直接关闭；
   *  · 页面刷新后前端丢失 sid，但服务端会话还活着 → 按工作目录匹配找回复用，不重复新建；
   *  · 其他工作区遗留的沙盒会话 → 一并清理，释放会话名额。 */
  async function reclaimSandboxSession(m) {
    const kill = async (sid) => {
      if (!sid) return;
      try { await api('term', { method: 'POST', body: JSON.stringify({ action: 'kill', sid }) }); } catch { /* ignore */ }
    };
    if (sb.sid) {
      await kill(sb.sid);
      sb.sid = ''; sb.offset = 0; sb.cwd = ''; sb.backoffUntil = 0;
    }
    const dir = (m && m.sandbox && m.sandbox.dir) || '';
    if (!dir) return;
    const norm = (p) => String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
    const want = norm((state.ws.current || '') + '/' + dir);
    try {
      const r = await api('term', { method: 'POST', body: JSON.stringify({ action: 'list' }) });
      for (const x of r.sessions || []) {
        if (x.exited || x.origin !== 'sandbox') continue;
        if (norm(x.cwd) === want) {
          if (!sb.sid) { sb.sid = x.sid; sb.shell = x.shell; sb.offset = 0; sb.strikes = 0; }
        } else {
          await kill(x.sid);
          log('已清理遗留沙盒会话（' + x.cwd + '）');
        }
      }
    } catch { /* list 失败忽略：退化为直接新建 */ }
  }

  /** 培训模式默认布局：左=课程章节，右=渲染视图（讲义），底=沙盒，三栏 18/44/38。 */
  function applyTrainingLayout() {
    const m = state.manifest;
    if (!m) return;
    state.dock.course = 'left';
    state.dock.sandbox = 'bottom';
    state.dock.render = 'right';
    state.zoneActive.left = 'course';
    state.zoneActive.right = 'render';
    state.zoneActive.bottom = 'sandbox';
    showZone('left', true);
    showZone('right', true);
    showZone('bottom', true);
    // 底部面板太矮则抬高，保证沙盒 shell 可读
    const ph = parseInt($('panel').style.height, 10);
    if (!(ph >= 200)) $('panel').style.height = '280px';
    applyPageLayout(0.18, 0.38);
    renderDocks();
  }

  /** 课程章节视图：课程名 + 概要 + 章节列表 + 代码库树。 */
  function renderCourseView() {
    const m = state.manifest;
    if (!m) return;
    $('course-title').textContent = m.name || '课程章节';
    $('course-name').textContent = m.name || '培训演示项目';
    $('course-desc').textContent = m.description || '';
    const box = $('course-list');
    box.textContent = '';
    (m.chapters || []).forEach((ch, i) => {
      const row = document.createElement('div');
      row.className = 'course-ch' + (ch.id === state.chapter ? ' active' : '');
      const no = document.createElement('span');
      no.className = 'course-no';
      no.textContent = String(i + 1).padStart(2, '0');
      const t = document.createElement('span');
      t.className = 'course-title';
      t.textContent = ch.title || ch.id || '';
      t.title = '讲义：' + (ch.page || '无') + (ch.code ? ' · 代码：' + ch.code : '');
      row.append(no, t);
      if (chapterRunCmd(ch)) {
        const run = document.createElement('button');
        run.type = 'button';
        run.className = 'course-run';
        run.textContent = '▶';
        run.title = '在沙盒 shell 中运行本章代码';
        run.addEventListener('click', (ev) => { ev.stopPropagation(); sandboxRunChapter(ch); });
        row.appendChild(run);
      }
      row.addEventListener('click', () => openChapter(ch.id));
      box.appendChild(row);
    });
    renderCourseLib();
  }

  /** 代码库列表：manifest.library 各目录渲染成树（点击文件 → 主区编辑）。 */
  async function renderCourseLib() {
    const m = state.manifest;
    const box = $('course-lib');
    box.textContent = '';
    if (!m) return;
    const dirs = m.library && m.library.length ? m.library : (m.sandbox && m.sandbox.dir ? [m.sandbox.dir] : []);
    for (const dir of dirs) {
      const head = document.createElement('div');
      head.className = 'course-lib-head';
      head.textContent = dir;
      head.title = '代码库目录：' + dir;
      box.appendChild(head);
      let nodes = null;
      try { const d = await api('tree?path=' + encodeURIComponent(dir) + '&recursive=1'); nodes = d.tree; } catch { nodes = null; }
      if (nodes) buildNodes(box, nodes, false);
      else {
        const tip = document.createElement('div');
        tip.className = 'side-info';
        tip.textContent = '（目录不存在：' + dir + '）';
        box.appendChild(tip);
      }
    }
    if (!dirs.length) {
      const tip = document.createElement('div');
      tip.className = 'side-info';
      tip.textContent = '（manifest 未声明 library / sandbox.dir）';
      box.appendChild(tip);
    }
  }

  /** 打开章节：右侧渲染视图 → 讲义页，主区编辑器 → 沙盒代码。 */
  async function openChapter(id, opts) {
    const m = state.manifest;
    if (!m) return;
    const ch = (m.chapters || []).find((c) => c.id === id);
    if (!ch) return;
    state.chapter = id;
    saveLs(wsKey('studio-course-chapter'), id);
    renderCourseView();
    if (ch.page) await setRenderPath(ch.page);
    if (ch.code) await openFile(ch.code);
    if (!opts || !opts.silent) {
      log('章节「' + (ch.title || id) + '」' + (ch.page ? ' → 渲染视图已打开' : '') + (ch.code ? ' · 编辑器载入 ' + ch.code : ''));
    }
  }

  /* ---------------- 培训沙盒（底部面板：左目录树 + 右执行 shell） ---------------- */

  const sb = {
    sid: '',          // 沙盒 shell 的服务端会话 id
    shell: 'cmd',
    offset: 0,        // 输出游标
    cwd: '',          // 服务端回报的当前目录
    history: [], historyIdx: 0,
    polling: null, strikes: 0,
    backoffUntil: 0,      // 启动失败退避截止时间戳（轮询期间不重试，防刷屏）
  };

  function sbLog(text) {
    const box = $('sandbox-log');
    box.textContent += text;
    const total = box.textContent.length;
    if (total > 200_000) box.textContent = box.textContent.slice(total - 200_000);
    box.scrollTop = box.scrollHeight;
  }

  /** 启动沙盒 shell：工作目录直接落在 manifest.sandbox.dir（一次性，幂等）。
   *  启动失败（如会话达上限）后 15 秒退避，避免轮询每 700ms 重试刷屏；手动按钮不受退避限制。 */
  async function sandboxStart() {
    const m = state.manifest;
    if (!m || sb.sid) return;
    const dir = (m.sandbox && m.sandbox.dir) || '';
    try {
      const r = await api('term', { method: 'POST', body: JSON.stringify({ action: 'start', shell: (m.sandbox && m.sandbox.shell) || 'cmd', cwd: dir, origin: 'sandbox' }) });
      sb.sid = r.sid; sb.shell = r.shell; sb.offset = 0; sb.strikes = 0; sb.backoffUntil = 0;
      sbLog('（沙盒 shell 已启动 · 工作目录 ' + (dir || 'workspace') + '）\r\n');
      renderSandboxPrompt();
    } catch (e) {
      sb.backoffUntil = Date.now() + 15000;
      sbLog('（沙盒 shell 启动失败：' + e.message + '\r\n  已暂停自动重试，15 秒后自动恢复；可点「⟳ 重启」立即重试）\r\n');
    }
  }

  function sandboxStop() {
    sb.sid = ''; sb.offset = 0; sb.cwd = '';
    renderSandboxPrompt();
  }

  async function sandboxKill() {
    if (sb.sid) {
      try { await api('term', { method: 'POST', body: JSON.stringify({ action: 'kill', sid: sb.sid }) }); } catch { /* ignore */ }
    }
    sandboxStop();
    sbLog('（沙盒 shell 已重启）\r\n');
    await sandboxStart();
  }

  function sandboxPollOnce() {
    if (!sb.sid) return;
    api('term', { method: 'POST', body: JSON.stringify({ action: 'output', sid: sb.sid, offset: sb.offset }) }).then((r) => {
      sb.strikes = 0;
      if (r.data) { sb.offset = r.next; sbLog(r.data); if (r.cwd) sb.cwd = r.cwd; }
      if (r.exited) { sbLog('\r\n[沙盒 shell 已退出]\r\n'); sandboxStop(); return; }
      renderSandboxPrompt();
    }).catch(() => {
      sb.strikes++;
      if (sb.strikes >= 5) { sandboxStop(); sbLog('（沙盒 shell 会话已失效）\r\n'); }
    });
  }

  /** 轮询：仅培训模式 + 沙盒页可见时工作（不可见不拉起不轮询，省请求）；启动失败退避期内不重试。 */
  function sandboxStartPolling() {
    if (sb.polling) return;
    sb.polling = setInterval(() => {
      if (!state.manifest) return;
      const el = $('panel-sandbox');
      if (!el || el.classList.contains('hidden')) return;
      if (!sb.sid) {
        if (Date.now() < (sb.backoffUntil || 0)) return;
        sandboxStart();
        return;
      }
      sandboxPollOnce();
    }, 700);
  }

  function renderSandboxPrompt() {
    const m = state.manifest;
    const dir = (m && m.sandbox && m.sandbox.dir) || '';
    const name = (sb.cwd || dir || 'sandbox').split(/[\\/]/).pop();
    $('sandbox-prompt').textContent = (sb.shell === 'powershell' ? 'PS ' : '') + name + '>';
    $('sandbox-status').textContent = sb.sid
      ? ((m && m.sandbox && m.sandbox.label) || '沙盒') + ' · ' + (sb.cwd || dir || '')
      : 'shell 未启动（点击标签页自动拉起）';
  }

  async function sbSend(cmd) {
    const clean = String(cmd || '').trim();
    if (!sb.sid) await sandboxStart();
    if (!sb.sid) return;
    if (clean) { sb.history.push(clean); sb.historyIdx = sb.history.length; }
    try {
      await api('term', { method: 'POST', body: JSON.stringify({ action: 'input', sid: sb.sid, cmd: clean }) });
    } catch (e) {
      sbLog('（发送失败：' + e.message + '）\r\n');
    }
  }

  /** 一键启动沙盒运行环境：执行 manifest.sandbox.start（或 runtime + entry）。 */
  async function sandboxBoot() {
    const m = state.manifest;
    if (!m) return;
    const s = m.sandbox || {};
    let cmd = s.start || '';
    if (!cmd && s.entry) cmd = (s.runtime || 'node') + ' ' + s.entry;
    if (!cmd) { toast('manifest.json 未定义沙盒启动命令（sandbox.start / sandbox.entry）'); return; }
    ensurePageVisible('sandbox');
    await sbSend(cmd);
    log('沙盒运行环境已启动：' + cmd);
  }

  /** 章节运行命令：优先 chapter.run / chapter.runtime，否则 sandbox.runtime + 相对沙盒目录的代码路径。
   *  运行器扩展名白名单外的文件（如 node 遇 .sol）返回空串 → 左栏不显示 ▶、运行按钮给出提示。 */
  const RT_EXTS = { node: ['.js', '.mjs', '.cjs'], python: ['.py'], ruby: ['.rb'], lua: ['.lua'], perl: ['.pl'], php: ['.php'], go: ['.go'] };
  function chapterRunCmd(ch) {
    const m = state.manifest;
    if (!ch || !ch.code) return '';
    if (ch.run) return ch.run;
    const s = m.sandbox || {};
    const rt = ch.runtime || s.runtime || 'node';
    const dir = s.dir || '';
    let target = ch.code;
    if (dir && target.startsWith(dir + '/')) target = target.slice(dir.length + 1);
    else if (dir && target === dir) target = '.';
    const exts = RT_EXTS[rt];
    if (exts && !exts.some((e) => target.toLowerCase().endsWith(e))) return '';
    return rt + ' ' + target;
  }

  async function sandboxRunChapter(ch) {
    const cmd = chapterRunCmd(ch);
    if (!cmd) { toast('该章节未关联可运行的沙盒代码'); return; }
    ensurePageVisible('sandbox');
    await sbSend(cmd);
    log('沙盒运行「' + (ch.title || ch.id) + '」：' + cmd);
  }

  /** 沙盒目录树（面板左侧）：manifest.sandbox.dir，点击文件 → 主区编辑。 */
  async function renderSandboxFiles() {
    const m = state.manifest;
    const box = $('sandbox-files');
    if (!m || !box) return;
    const dir = (m.sandbox && m.sandbox.dir) || '';
    box.textContent = '';
    const head = document.createElement('div');
    head.className = 'course-lib-head';
    head.textContent = '◆ ' + (dir || 'workspace');
    head.title = dir ? '沙盒目录：' + dir : '工作区根';
    box.appendChild(head);
    let nodes = null;
    try { const d = await api('tree?recursive=1' + (dir ? '&path=' + encodeURIComponent(dir) : '')); nodes = d.tree; } catch { nodes = null; }
    if (!nodes) {
      const tip = document.createElement('div');
      tip.className = 'side-info';
      tip.textContent = '（沙盒目录不存在：' + dir + '）';
      box.appendChild(tip);
      return;
    }
    buildNodes(box, nodes, false);
  }

  // 沙盒面板事件绑定
  $('sandbox-boot-btn').addEventListener('click', sandboxBoot);
  $('sandbox-chapter-btn').addEventListener('click', () => {
    const m = state.manifest;
    const ch = m && (m.chapters || []).find((c) => c.id === state.chapter);
    if (!ch) { toast('请先在左侧选择一个章节'); return; }
    sandboxRunChapter(ch);
  });
  $('sandbox-refresh-btn').addEventListener('click', async () => {
    await refreshTree();
    renderSandboxFiles();
    renderCourseLib();
    toast('沙盒目录已刷新');
  });
  $('sandbox-clear-btn').addEventListener('click', () => { $('sandbox-log').textContent = ''; });
  $('sandbox-kill-btn').addEventListener('click', sandboxKill);
  $('sandbox-input').addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = $('sandbox-input').value;
      $('sandbox-input').value = '';
      await sbSend(v);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (sb.historyIdx > 0) { sb.historyIdx--; $('sandbox-input').value = sb.history[sb.historyIdx] || ''; }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (sb.historyIdx < sb.history.length) { sb.historyIdx++; $('sandbox-input').value = sb.history[sb.historyIdx] || ''; }
    } else if (e.key.toLowerCase() === 'l' && e.ctrlKey) {
      e.preventDefault();
      $('sandbox-log').textContent = '';
    }
  });

  /* ---------------- 菜单与快捷键 ---------------- */

  function menuAction(act) {
    switch (act) {
      case 'newfile': createEntry('file'); break;
      case 'newfolder': createEntry('dir'); break;
      case 'extmgr': showExtView(); break;
      case 'open-file': openSingleFile(); break;
      case 'open-workspace': openWorkspaceDialog(); break;
      case 'close-workspace': closeWorkspace(); break;
      case 'refresh': refreshTree(true).then(() => toast('已刷新')); break;
      case 'scm-refresh': loadScm().then(() => toast('已刷新仓库状态')); break;
      case 'course-refresh': refreshTree(true).then(() => { renderCourseView(); toast('章节与代码库已刷新'); }); break;
      case 'save': saveTab(); break;
      case 'saveall': saveAll(); break;
      case 'closetab': if (state.active) closeTab(state.active); break;
      case 'undo': document.execCommand('undo'); break;
      case 'redo': document.execCommand('redo'); break;
      case 'find': openFindReplace(false); break;
      case 'replace': openFindReplace(true); break;
      case 'toggle-sidebar': toggleSidebar(); break;
      case 'toggle-right': toggleRightSidebar(); break;
      case 'toggle-panel': togglePanel(); break;
      case 'layout-15-45-40': applyPageLayout(0.15, 0.40); break;
      case 'layout-30-35-35': applyPageLayout(0.30, 0.35); break;
      case 'runfile': runCurrentFile(); break;
      case 'rescan': loadRuntimes(true).then(() => toast('运行环境已重新扫描')); break;
      case 'clear-output':
        $('output-log').textContent = '';
        $('console-log').textContent = '';
        break;
      case 'shortcuts': openShortcutModal(); break;
      case 'about':
        log('web-studio 0.2.0 · VS Code 风格本地工作台 · Node.js / Rust 双引擎 · 扩展机制已上线（extensions/）');
        ensurePageVisible('output');
        break;
      case 'stop': stopService(); break;
      default: break;
    }
  }

  async function stopService() {
    if (!window.confirm('停止本地服务（14999）？\n页面将无法保存文件，需重新运行 start.cmd。')) return;
    try { await api('shutdown', { method: 'POST' }); } catch { /* 忽略 */ }
    setService(false, '服务已停止');
    toast('服务已停止，可重新运行 start.cmd');
  }

  function setService(ok, note) {
    state.serviceOk = ok;
    const el = $('st-service');
    el.className = 'status-item remote ' + (ok ? 'ok' : 'bad');
    el.textContent = ok ? (note || '本地服务 14999') : (note || '服务未连接');
  }

  document.querySelectorAll('.menu').forEach((m) => {
    m.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const wasOpen = m.classList.contains('open');
      document.querySelectorAll('.menu.open').forEach((x) => x.classList.remove('open'));
      if (!wasOpen) m.classList.add('open');
    });
    m.addEventListener('mouseenter', () => {
      if (document.querySelector('.menu.open')) {
        document.querySelectorAll('.menu.open').forEach((x) => x.classList.remove('open'));
        m.classList.add('open');
      }
    });
  });
  document.querySelectorAll('.menu-item[data-act]').forEach((mi) => {
    mi.addEventListener('click', () => menuAction(mi.dataset.act));
  });
  document.querySelectorAll('.act-btn').forEach((b) => b.addEventListener('click', () => setPageActive(b.dataset.view)));

  // 底栏动态页签
  $('panel-tabs-dyn').addEventListener('click', (ev) => {
    const chip = ev.target.closest('.dock-chip[data-page]');
    if (chip) setPanelTab(chip.dataset.page);
  });
  // 右栏动态页签（点击切换激活页）
  $('right-dock-tabs').addEventListener('click', (ev) => {
    const chip = ev.target.closest('.dock-chip[data-page]');
    if (chip) { state.zoneActive.right = chip.dataset.page; renderDocks(); }
  });
  // 底栏「移动当前页面」
  $('panel-move-btn').addEventListener('click', (ev) => {
    const cur = state.zoneActive.bottom;
    if (cur && PAGES[cur]) showMoveMenu(ev, cur);
  });
  // 左栏标签页 chips（点击切换 / × 返回原区域）
  $('tabs-host-tabs').addEventListener('click', (ev) => {
    const chip = ev.target.closest('.tabs-host-chip[data-page]');
    if (!chip) return;
    const id = chip.dataset.page;
    if (ev.target.classList.contains('x')) { dockPage(id, PAGES[id].native); return; }
    state.zoneActive.tabsHostInner = id;
    renderDocks();
  });
  // 各页面头部的「移动」按钮（事件委托）
  document.addEventListener('click', (ev) => {
    const mv = ev.target.closest('[data-move-btn]');
    if (mv) { ev.stopPropagation(); showMoveMenu(ev, mv.dataset.moveBtn); return; }
  });
  // 栏关闭按钮 + 标签页重置按钮
  $('close-sidebar').addEventListener('click', () => showZone('left', false));
  $('close-sidebar-right').addEventListener('click', () => showZone('right', false));
  const tabshostHome = document.querySelector('[data-tabshost-home]');
  if (tabshostHome) tabshostHome.addEventListener('click', () => {
    Object.keys(PAGES).forEach((id) => { state.dock[id] = PAGES[id].native; });
    state.zoneActive = { left: 'explorer', right: 'outline', bottom: 'output', main: '', tabsHostInner: '' };
    state.mainMode = 'file';
    renderDocks(); applyMainMode();
    log('页面布局已重置为默认');
  });

  document.querySelectorAll('[data-act]').forEach((b) => {
    if (b.classList.contains('menu-item') || b.closest('.menu')) return;
    b.addEventListener('click', () => menuAction(b.dataset.act));
  });
  document.querySelectorAll('.empty-links a[data-open]').forEach((a) => {
    a.addEventListener('click', () => openFile(a.dataset.open));
  });

  editor.addEventListener('input', () => { markDirty(); scheduleSyntax(); scheduleDiff(); if (findState.open) findRefresh(false); });
  editor.addEventListener('keyup', updateCursor);
  editor.addEventListener('click', updateCursor);
  editor.addEventListener('scroll', () => {
    gutter.scrollTop = editor.scrollTop;
    syncHlScroll();
  });
  // 编辑器尺寸变化（拖分隔条 / 窗口缩放 / HEX 宽行号）时重对齐高亮层
  new ResizeObserver(() => { syncHlBox(); const at = tabOf(state.active); if (at && at.wrap) scheduleMeasure(); }).observe(editor);
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
      markDirty();
      scheduleSyntax();
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    // Ctrl+Alt+I：把选中的文字/代码直接发送到会话提问（自动唤起会话视图）
    if (mod && e.altKey && !e.shiftKey && e.code === 'KeyI') { e.preventDefault(); askFromSelection(); return; }
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveTab(); }
  });

  $('btn-run-file').addEventListener('click', runCurrentFile);
  $('runtime-select').addEventListener('change', (e) => saveLs('studio-runtime', e.target.value));

  // 分页导航（大文件 / HEX 只读视图）
  const activeSliceTab = () => { const t = tabOf(state.active); return t && t.slice ? t : null; };
  $('pn-first').addEventListener('click', () => { const t = activeSliceTab(); if (t) sliceGoto(t, { first: true }); });
  $('pn-prev').addEventListener('click', () => { const t = activeSliceTab(); if (t) sliceGoto(t, { rel: -1 }); });
  $('pn-next').addEventListener('click', () => { const t = activeSliceTab(); if (t) sliceGoto(t, { rel: 1 }); });
  $('pn-last').addEventListener('click', () => { const t = activeSliceTab(); if (t) sliceGoto(t, { last: true }); });
  $('pn-jump').addEventListener('click', () => pageNavJump());
  $('pn-page').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); pageNavJump('page'); } });
  $('pn-offset').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); pageNavJump('offset'); } });

  $('search-input').addEventListener('input', doSearch);
  $('search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });

  // 查找 / 替换面板事件
  $('find-input').addEventListener('input', () => findRefresh(true));
  $('find-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  $('replace-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); replaceOne(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  $('find-prev').addEventListener('click', () => { findStep(-1); $('find-input').focus(); });
  $('find-next').addEventListener('click', () => { findStep(1); $('find-input').focus(); });
  $('find-close').addEventListener('click', closeFind);
  $('find-case').addEventListener('click', () => {
    findState.caseSensitive = !findState.caseSensitive;
    $('find-case').classList.toggle('on', findState.caseSensitive);
    findRefresh(true);
    $('find-input').focus();
  });
  $('find-replace-toggle').addEventListener('click', () => {
    setReplaceMode(!findState.replaceMode);
    $(findState.replaceMode ? 'replace-input' : 'find-input').focus();
  });
  $('replace-one').addEventListener('click', replaceOne);
  $('replace-all').addEventListener('click', replaceAll);

  // 拖放打开：资源管理器拖文件进窗口任意位置（树内部拖动是 text/studio-path，无 Files，互不干扰）
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  document.addEventListener('dragenter', (e) => {
    if (hasFiles(e)) { dragDepth++; $('drop-hint').classList.remove('hidden'); }
  });
  document.addEventListener('dragleave', (e) => {
    if (hasFiles(e)) { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('drop-hint').classList.add('hidden'); }
  });
  document.addEventListener('dragover', (e) => {
    if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
  });
  document.addEventListener('drop', async (e) => {
    dragDepth = 0;
    $('drop-hint').classList.add('hidden');
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files).slice(0, 10);
    // 句柄须在 drop 事件期间发起获取；与 files 按 kind=file 的 items 顺序对应
    const items = Array.from(e.dataTransfer.items || []).filter((it) => it.kind === 'file');
    const handles = files.map((f, i) => {
      try { return items[i] && items[i].getAsFileSystemHandle ? items[i].getAsFileSystemHandle() : Promise.resolve(null); }
      catch { return Promise.resolve(null); }
    });
    for (let i = 0; i < files.length; i++) {
      let handle = null;
      try { handle = await handles[i]; } catch { handle = null; }
      if (handle && handle.kind !== 'file') handle = null;
      try { await openDroppedFile(files[i], handle); }
      catch (err) { toast('拖放打开失败：' + err.message); log('拖放打开失败 ' + files[i].name + '：' + err.message, true); }
    }
  });
  $('menu-file').parentElement;

  document.addEventListener('keydown', (e) => {
    // Esc：收起节点内容提示框
    if (e.key === 'Escape') {
      const p = $('sess-node-pop');
      if (p.classList.contains('show')) { clearTimeout(popTimer); p.classList.remove('show'); }
    }
    // 反引号组：Ctrl+` 底栏 / Alt+` 右栏（再按收起）
    if (e.code === 'Backquote' && !e.shiftKey) {
      if (e.ctrlKey && !e.altKey) { e.preventDefault(); togglePanel(); return; }
      if (e.altKey && !e.ctrlKey) { e.preventDefault(); toggleRightSidebar(); return; }
    }
    // Ctrl+Alt+方向：页面移动
    if (e.ctrlKey && e.altKey && !e.shiftKey) {
      if (e.key === 'ArrowUp')    { e.preventDefault(); pageMove('up'); return; }
      if (e.key === 'ArrowDown')  { e.preventDefault(); pageMove('down'); return; }
      if (e.key === 'ArrowLeft')  { e.preventDefault(); pageMove('left'); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); pageMove('right'); return; }
      // Ctrl+Alt+A：唤起会话面板（所在区域立即显示并激活）并聚焦会话输入框
      if (e.code === 'KeyA') {
        e.preventDefault();
        ensurePageVisible('session');
        setTimeout(() => { try { $('sess-input').focus(); } catch { /* ignore */ } }, 60);
        return;
      }
      // Ctrl+Alt+O：右侧栏切换到对话视图
      if (e.code === 'KeyO') { e.preventDefault(); ensurePageVisible('chat'); return; }
      // Ctrl+Alt+P：聚焦切换到主页面编辑区
      if (e.code === 'KeyP') {
        e.preventDefault();
        if (state.mainMode !== 'file' && state.active) { state.mainMode = 'file'; applyMainMode(); }
        editor.focus();
        updateCursor();
        return;
      }
      // Ctrl+Alt+C：切换到底部面板当前开启的标签；若为终端则聚焦命令输入行
      if (e.code === 'KeyC') {
        e.preventDefault();
        const bottom = PAGES[state.zoneActive.bottom] ? state.zoneActive.bottom : 'output';
        ensurePageVisible(bottom);
        if (bottom === 'terminal') setTimeout(() => termInput.focus(), 60);
        return;
      }
    }
    // Delete：删除文件树中当前选中的文件（移入回收站，可还原；焦点在编辑器/输入框/终端时不触发）
    if (e.key === 'Delete' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) return;
      if (state.active) {
        const at = tabOf(state.active);
        if (at && (at.ext || at.card) && state.mainMode === 'file') { e.preventDefault(); return; }
        const it = findTreeItem(state.active);
        if (it && !it.dir) { e.preventDefault(); deletePath(state.active); }
      }
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    // 扩展视图（画板等）激活且焦点不在输入控件时：Ctrl+Z 交由扩展自己处理
    if (k === 'z' && !e.altKey && !e.shiftKey) {
      const at = tabOf(state.active);
      const ae = document.activeElement;
      const inText = ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable);
      if (at && (at.ext || at.card) && state.mainMode === 'file' && !inText) { return; }
    }
    if (k === 'f' && !e.altKey && !e.shiftKey) { e.preventDefault(); openFindReplace(false); return; }
    if (k === 'h' && !e.altKey && !e.shiftKey) { e.preventDefault(); openFindReplace(true); return; }
    if (k === 'f1' && !e.altKey && !e.shiftKey) { e.preventDefault(); triggerScreencut(); return; }
    if (k === 's' && !e.shiftKey) { e.preventDefault(); saveTab(); }
    else if (k === 's' && e.shiftKey) { e.preventDefault(); saveAll(); }
    else if (k === 'b' && !e.altKey) { e.preventDefault(); toggleSidebar(); }
    else if (k === 'b' && e.altKey) { e.preventDefault(); toggleRightSidebar(); }
    else if (k === 'j') { e.preventDefault(); togglePanel(); }
    else if (k === 'w' && state.active) { e.preventDefault(); closeTab(state.active); }
    else if (k === 'q' && state.active) { e.preventDefault(); closeTab(state.active); }
    else if (k === 'n') { e.preventDefault(); createEntry('file'); }
    else if (k === 'o' && !e.altKey) { e.preventDefault(); openSingleFile(); }
    else if (e.key === 'F5') { e.preventDefault(); runCurrentFile(); }
  });

  // 防手滑关闭页面 / 窗口（Ctrl+W、点关闭按钮）：有打开标签时弹确认，给一次取消机会。
  // Ctrl+W 是浏览器保留快捷键，页面无法直接拦截，beforeunload 是最后一道防线；
  // 程序内自动刷新（前端构建更新）先置 __studioAllowUnload 豁免，不被确认框卡住。
  window.addEventListener('beforeunload', (e) => {
    if (window.__studioAllowUnload) return;
    if (state.tabs.length) { e.preventDefault(); e.returnValue = ''; }
  });

  /* ---------------- 状态持久化 ---------------- */

  function saveLs(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore */ } }
  function loadLs(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v === null || v === undefined ? fallback : v; } catch { return fallback; }
  }

  function persistTabs() {
    // 工作区相对路径存字符串（兼容旧数据）；工作区外单文件存对象 {path, abs:1}；拖放标签无磁盘路径不持久化
    saveLs(wsKey(LS_KEYS.openTabs), state.tabs.filter((t) => !t.dropped && !t.gitDeleted).map((t) => (t.abs ? { path: t.path, abs: 1 } : t.path)));
  }

  async function restoreSession() {
    const open = loadLs(wsKey(LS_KEYS.openTabs), []);
    const active = loadLs(wsKey(LS_KEYS.activeTab), '');
    for (const p of open.slice(0, 12)) {
      if (typeof p === 'object' && p && p.abs) await openFile(p.path, { abs: true });
      else if (typeof p === 'string') await openFile(p);
    }
    if (active && tabOf(active)) activateTab(active);
    else if (state.tabs.length) activateTab(state.tabs[0].path);
  }

  /* ---------------- 启动 ---------------- */

  // 前端构建指纹：服务端 ping / open-queue 返回；检测到服务侧前端已更新时自动刷新界面，
  // 避免 exe 单实例置前的旧窗口一直跑旧版 JS（有未保存文件时先提示保存，保存后自动刷新）
  let buildToken = '';
  let buildMismatchNotified = false;

  async function init() {
    try {
      const ping = await api('ping');
      buildToken = ping.build || '';
      setService(true, '本地服务 14999 · v' + ping.version);
      log('web-studio 已连接本地服务（v' + ping.version + '）');
    } catch {
      setService(false, '服务未连接');
      log('本地服务未连接：请运行 web-studio\\start.cmd 后刷新页面', true);
      return;
    }

    // 先加载工作区（config/workspace.yml），各视图状态按工作区隔离恢复
    try { await loadWorkspaces(); } catch (e) { log('工作区加载失败：' + e.message, true); }

    // 扩展清单（menu 贡献随之布置；懒加载的具体代码在打开文件/命中菜单时才 import）
    try { await extInit(); } catch (e) { log('扩展清单加载失败：' + e.message, true); }

    state.treeOpen = loadLs(wsKey(LS_KEYS.treeOpen), {});
    try { await refreshTree(); } catch (e) { log('目录加载失败：' + e.message, true); }
    loadGitStatus(false); // 识别 git 仓库，给文件树异动配色

    // 页面 dock 初始化 + 三区域宽度/显隐恢复
    initDocks();
    restoreSidebar('left');
    restoreSidebar('right');
    restoreBottom();
    renderDocks();
    applyMainMode();

    // 底栏显隐持久化（拖拽折叠也会触发）
    const panelObs = new MutationObserver(() => { syncPanelOpenFlag(); });
    panelObs.observe($('panel'), { attributes: true, attributeFilter: ['class'] });

    await restoreSession();
    log('会话已恢复（' + state.tabs.length + ' 个文件标签页）');

    // 文件外部变动监视：每 2s 轮询打开标签的 mtime（无本地修改自动刷新；有未保存修改则标签下提示行提醒）
    watchTimer = setInterval(pollExternalChanges, 2000);

    // 双击文件启动 / 已开界面时再次双击：exe 把文件经 ?open=<绝对路径> 传入
    // （工作区内 → 相对路径与树联动；工作区外 → 独立单文件标签）。处理后清掉 URL 参数，避免刷新重复打开。
    try {
      const openParams = new URLSearchParams(location.search).getAll('open');
      if (openParams.length) {
        history.replaceState(null, '', location.pathname);
        for (const f of openParams) await openSmartFile(f);
        log('已在界面中打开命令行传入的 ' + openParams.length + ' 个文件');
      }
    } catch (e) {
      log('打开传入文件失败：' + e.message, true);
    }

    // 单实例协作 ①：心跳（5s 一次）——让本机 studio.exe 知道界面窗口在线，双击文件时不再新开窗口
    // （专用 /api/heartbeat，与 ping 分离：exe 启动探测 ping 时不误点亮在线状态）
    setInterval(() => { api('heartbeat', { method: 'POST' }).catch(() => {}); }, 5000);

    // 单实例协作 ②：待打开文件队列（1s 轮询 GET /api/open-queue）——
    // studio.exe 复用服务时会先把双击的文件推入队列，这里取走并直接在当前窗口打开
    setInterval(async () => {
      try {
        const r = await api('open-queue');
        // 服务侧前端已更新（exe 重编 / 前端文件变更）：无未保存内容时自动刷新加载新版
        if (r && r.build && buildToken && r.build !== buildToken) {
          if (state.tabs.some((t) => t.dirty)) {
            if (!buildMismatchNotified) {
              buildMismatchNotified = true;
              toast('检测到界面新版本：请先 Ctrl+S 保存，保存后将自动刷新');
              log('服务侧前端已更新；当前有未保存文件，暂缓自动刷新（保存后自动刷新，或 Ctrl+R 立即刷新）', true);
            }
          } else {
            log('检测到前端更新，自动刷新界面…');
            window.__studioAllowUnload = true; // 程序内自动刷新：豁免防误关确认
            location.reload();
            return;
          }
        }
        if (r && Array.isArray(r.files) && r.files.length) {
          for (const f of r.files) await openSmartFile(f);
          log('已在当前窗口打开 ' + r.files.length + ' 个文件（双击 / 命令行传入）');
          try { window.focus(); } catch { /* ignore */ }
        }
      } catch { /* 服务未就绪等，静默 */ }
    }, 1000);

    // 会话视图：恢复上次会话（无则取最新一个）
    try {
      await loadSessionList(false);
      const last = loadLs('studio-chat-session', '');
      const want = chatState.sessions.find((x) => x.id === last) ? last : (chatState.sessions[0] || {}).id;
      if (want && want !== chatState.session?.id) await switchSession(want);
      else if (!want) renderSessionAll();
    } catch (e) {
      log('会话视图初始化失败：' + e.message, true);
    }

    // 渲染视图：恢复上次渲染的文件（按工作区隔离）
    renderState.path = loadLs(wsKey('studio-render-path'), '') || '';
    await loadRenderView();

    // 对话视图「文档」模式：恢复上次打开的文档（按工作区隔离）
    chatState.docPath = loadLs(wsKey('studio-chat-doc'), '') || '';
    await loadChatDoc();

    // 培训演示项目：检测工作区根 manifest.json（kind=training-demo），进入培训模式布局
    await loadManifest();
  }

  /* ---------------- 会话 / 渲染视图 / LLM 配置的事件绑定 ---------------- */

  $('sess-select').addEventListener('change', (e) => { if (e.target.value) switchSession(e.target.value); });
  $('sess-new-btn').addEventListener('click', newSession);
  $('sess-llm-btn').addEventListener('click', openLlmModal);
  $('sess-send-btn').addEventListener('click', sendSessionMsg);
  $('sess-fork-cancel').addEventListener('click', () => { chatState.forkParent = null; renderForkTip(); });
  $('sess-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      sendSessionMsg();
    }
  });
  // 节点内容提示框：鼠标移入取消自动淡出，移出重新计时；点击框外任意处立即淡出
  $('sess-node-pop').addEventListener('mouseenter', () => clearTimeout(popTimer));
  $('sess-node-pop').addEventListener('mouseleave', () => {
    clearTimeout(popTimer);
    popTimer = setTimeout(() => $('sess-node-pop').classList.remove('show'), 2000);
  });
  document.addEventListener('click', (e) => {
    const p = $('sess-node-pop');
    if (p.classList.contains('show') && !p.contains(e.target) && !e.target.closest('.nodeg')) {
      clearTimeout(popTimer);
      p.classList.remove('show');
    }
  });

  // 工作区栏：切换 / 新增
  $('ws-select').addEventListener('change', (e) => {
    if (e.target.value && e.target.value !== state.ws.current) switchWorkspace({ abs: e.target.value });
    else if (e.target.value) e.target.value = state.ws.current;
  });
  $('ws-add-btn').addEventListener('click', openWorkspaceDialog);
  $('ws-close-btn').addEventListener('click', closeWorkspace);

  $('render-pick-btn').addEventListener('click', () => openPicker('render'));
  $('render-refresh-btn').addEventListener('click', () => loadRenderView());
  $('picker-close').addEventListener('click', () => $('picker-modal').classList.add('hidden'));
  $('picker-modal').addEventListener('click', (ev) => { if (ev.target === $('picker-modal')) $('picker-modal').classList.add('hidden'); });

  // Git 版本对比模态：双按钮切换原版本 / 新版本
  $('diff-close').addEventListener('click', () => $('diff-modal').classList.add('hidden'));
  $('diff-modal').addEventListener('click', (ev) => { if (ev.target === $('diff-modal')) $('diff-modal').classList.add('hidden'); });
  $('diff-old').addEventListener('click', () => { diffState.side = 'old'; renderDiffModal(); });
  $('diff-new').addEventListener('click', () => { diffState.side = 'new'; renderDiffModal(); });
  $('scm-more').addEventListener('click', () => loadGitLog(false));

  $('llm-close').addEventListener('click', () => $('llm-modal').classList.add('hidden'));
  $('llm-modal').addEventListener('click', (ev) => { if (ev.target === $('llm-modal')) $('llm-modal').classList.add('hidden'); });
  $('llm-models-btn').addEventListener('click', loadLlmModels);
  $('llm-test-btn').addEventListener('click', async () => {
    const out = $('llm-test-out');
    out.textContent = '测试中…';
    try {
      // 先保存当前填写的值再测试
      await api('llm', { method: 'POST', body: JSON.stringify({ baseUrl: $('llm-base').value.trim(), model: $('llm-model').value.trim(), apiKey: $('llm-key').value }) });
      const r = await api('llm/test', { method: 'POST' });
      out.textContent = '✓ 连通（' + r.reply + '，' + r.ms + 'ms）';
    } catch (e) {
      out.textContent = '✗ ' + e.message;
    }
  });
  $('llm-save-btn').addEventListener('click', async () => {
    try {
      await api('llm', { method: 'POST', body: JSON.stringify({ baseUrl: $('llm-base').value.trim(), model: $('llm-model').value.trim(), apiKey: $('llm-key').value }) });
      $('llm-modal').classList.add('hidden');
      toast('LLM 配置已保存');
      log('LLM 配置已更新：' + $('llm-base').value.trim() + ' · ' + $('llm-model').value.trim());
    } catch (e) {
      toast(e.message);
    }
  });
  // 对话视图：会话 / 文档双模式
  document.querySelectorAll('.sess-tab[data-chat-mode]').forEach((t) => {
    t.addEventListener('click', () => setChatMode(t.dataset.chatMode));
  });
  $('chat-doc-btn').addEventListener('click', () => { setChatMode('doc'); openPicker('chat'); });
  $('chat-doc-pick').addEventListener('click', () => openPicker('chat'));
  $('chat-doc-close').addEventListener('click', () => setChatDoc(''));
  $('chat-refresh-btn').addEventListener('click', () => {
    if (chatState.session) switchSession(chatState.session.id).catch((e) => toast(e.message));
  });

  init();
})();