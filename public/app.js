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
    const map = { js: 'JavaScript', mjs: 'JavaScript', ts: 'TypeScript', json: 'JSON', html: 'HTML', css: 'CSS', md: 'Markdown', rb: 'Ruby', py: 'Python', rs: 'Rust', go: 'Go', sol: 'Solidity', sh: 'Shell', yml: 'YAML', yaml: 'YAML', toml: 'TOML', txt: '纯文本', ini: 'INI' };
    return map[e] || '纯文本';
  }

  /* ---------------- 树 ---------------- */

  function countFiles(nodes) {
    let n = 0;
    (nodes || []).forEach((x) => { if (x.dir) n += countFiles(x.children); else n++; });
    return n;
  }

  function renderTree() {
    const box = $('tree');
    box.textContent = '';
    buildNodes(box, state.tree, true);
    $('st-filecount').textContent = state.fileCount + ' 个文件';
  }

  function buildNodes(box, nodes, root) {
    const wrap = document.createElement('div');
    wrap.className = 'children';
    (nodes || []).forEach((item) => {
      const node = document.createElement('div');
      node.className = 'node' + (item.dir ? '' : ' file') + (state.treeOpen[item.path] && item.dir ? '' : ' closed');
      const row = document.createElement('div');
      row.className = 'row ' + (item.dir ? 'dir' : 'file');
      if (item.path === state.active) row.classList.add('active');

      const chev = document.createElement('span');
      chev.className = 'chevron';
      chev.textContent = '▾';
      const icon = document.createElement('span');
      icon.className = 'ficon';
      icon.textContent = item.dir ? '▤' : '◇';
      const name = document.createElement('span');
      name.className = 'fname';
      name.textContent = item.name;
      row.append(chev, icon, name);

      if (item.dir) {
        row.addEventListener('click', () => {
          const open = !node.classList.contains('closed') ? false : true;
          node.classList.toggle('closed');
          if (open) state.treeOpen[item.path] = true; else delete state.treeOpen[item.path];
          saveLs(wsKey(LS_KEYS.treeOpen), state.treeOpen);
        });
      } else {
        row.addEventListener('click', () => openFile(item.path));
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

      node.appendChild(row);
      if (item.dir) buildNodes(node, item.children, false);
      wrap.appendChild(node);
    });
    box.appendChild(wrap);
    if (root && !nodes.length) {
      const empty = document.createElement('div');
      empty.className = 'side-info';
      empty.textContent = '（工作区为空，点 ⊞ 新建文件）';
      box.appendChild(empty);
    }
  }

  async function refreshTree(keepScroll) {
    const box = $('tree');
    const sc = keepScroll ? box.scrollTop : 0;
    const data = await api('tree');
    state.tree = data.tree;
    state.fileCount = countFiles(state.tree);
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
      el.className = 'tab' + (fileActive ? ' active' : '') + (t.dirty ? ' dirty' : '');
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
  }

  function renderBreadcrumb(path) {
    const bc = $('breadcrumb');
    bc.textContent = '';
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
  }

  function renderGutter() {
    const t = tabOf(state.active);
    const hex = !!(t && t.slice && t.slice.mode === 'hex-page');
    const lineBytes = (t && t.slice && t.slice.lineBytes) || 32;
    const base = (t && t.slice && t.slice.offset) || 0;
    const lines = editor.value.split('\n').length;
    const key = lines + ':' + (hex ? 'hex:' + base + ':' + lineBytes : 'txt');
    if (gutter._key === key) return;
    gutter._key = key;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < lines; i++) {
      const d = document.createElement('div');
      d.textContent = hex
        ? (base + i * lineBytes).toString(16).toUpperCase().padStart(8, '0')
        : i + 1;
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

  async function loadUnsavedCache(relPath) {
    try { return await api('unsaved-cache?path=' + encodeURIComponent(relPath)); }
    catch { return { exists: false }; }
  }
  async function saveUnsavedCache(relPath, content) {
    await api('unsaved-cache', { method: 'POST', body: JSON.stringify({ action: 'save', path: relPath, content }) });
  }
  async function clearUnsavedCache(relPath) {
    try { await api('unsaved-cache', { method: 'POST', body: JSON.stringify({ action: 'clear', path: relPath }) }); } catch { /* ignore */ }
  }
  /** 把当前所有未保存（且可编辑）标签页的内容写入各自所在目录的缓存文件。 */
  async function persistDirtyCaches() {
    for (const t of state.tabs) {
      if (t.dirty && !t.slice) {
        try { await saveUnsavedCache(t.path, t.content); }
        catch (e) { log('缓存未保存内容失败 ' + t.path + '：' + e.message, true); }
      }
    }
  }

  async function openFile(path) {
    const existing = tabOf(path);
    if (existing) { activateTab(path); return; }
    try {
      const data = await api('read?path=' + encodeURIComponent(path));
      const t = { path, name: path.split('/').pop(), dirty: false };
      if (data.mode === 'full') {
        t.content = data.content;
        t.original = data.content;
        // 切换工作区前自动缓存的未保存内容：存在则恢复，标签页保持 dirty 状态
        const cache = await loadUnsavedCache(path);
        if (cache && cache.exists) {
          t.content = cache.content;
          t.dirty = true;
        }
      } else {
        // 大文本 / 二进制：只读分页视图（大文本每页 4096 字符；HEX 每页 4096 个十六进制字符）
        t.slice = {
          mode: data.mode,
          offset: data.charStart !== undefined ? data.charStart : data.offset,
          size: data.size,
          totalChars: data.totalChars || null,
          pageBytes: data.pageBytes || 2048,
          lineBytes: data.lineBytes || 32,
        };
        t.content = data.content;
      }
      state.tabs.push(t);
      activateTab(path);
      const note = t.dirty
        ? '含未保存缓存，已恢复'
        : t.slice
          ? (data.mode === 'hex-page' ? '二进制，HEX 只读分页' : '大文件，只读分页（每页 4096 字符）')
          : '可编辑';
      log('打开 ' + path + '（' + formatBytes(data.size) + ' · ' + note + '）');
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
    editor.value = t.content;
    editor.readOnly = !!t.slice;
    gutter.classList.toggle('wide', !!(t.slice && t.slice.mode === 'hex-page'));
    renderGutter();
    updateCursor();
    renderBreadcrumb(path);
    renderPageNav();
    applyMainMode();
    $('st-lang').textContent = t.slice
      ? (t.slice.mode === 'hex-page' ? '二进制 · HEX' : '文本 · 只读分页')
      : langOf(path);
    saveLs(wsKey(LS_KEYS.activeTab), path);
    markTreeActive(path);
    syncRuntimeSelect();
    updateActbar();
    editor.scrollTop = 0; editor.scrollLeft = 0; gutter.scrollTop = 0;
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
      await clearUnsavedCache(path); // 丢弃修改：未保存缓存一并清除
    }
    const idx = state.tabs.indexOf(t);
    state.tabs.splice(idx, 1);
    if (state.active === path) {
      const next = state.tabs[idx] || state.tabs[idx - 1];
      if (next) activateTab(next.path);
      else {
        state.active = '';
        applyMainMode();
        $('st-lang').textContent = '纯文本';
      }
    } else renderTabs();
    persistTabs();
  }

  async function saveTab(path) {
    const t = tabOf(path || state.active);
    if (!t) return;
    if (t.slice) {
      toast('当前为只读分页视图（' + (t.slice.mode === 'hex-page' ? '二进制 HEX' : '大文件分页') + '），不支持保存');
      return;
    }
    try {
      await api('save', { method: 'POST', body: JSON.stringify({ path: t.path, content: t.content }) });
      t.original = t.content;
      t.dirty = false;
      await clearUnsavedCache(t.path); // 已落盘：未保存缓存作废
      renderTabs();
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
    if (!t || t.slice) return; // 只读分页视图不可编辑
    if (t.content !== editor.value) {
      t.content = editor.value;
      if (t.content !== t.original && !t.dirty) { t.dirty = true; renderTabs(); }
      else if (t.content === t.original && t.dirty) { t.dirty = false; renderTabs(); }
    }
    renderGutter();
    updateCursor();
  }

  /* ---------------- 大文件 / 二进制：只读分页导航 ---------------- */

  /** 解析页码/偏移输入：支持十进制与 0x 十六进制；非法返回 null。 */
  function parseNum(v) {
    v = String(v == null ? '' : v).trim();
    if (!v) return null;
    const n = /^0x/i.test(v) ? parseInt(v, 16) : parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  }

  function sliceMeta(t) {
    const s = t.slice;
    const hex = s.mode === 'hex-page';
    const pageSize = hex ? s.pageBytes : 4096;   // 每页单位数：HEX 按字节，大文本按字符
    const total = hex ? s.size : s.totalChars;
    const pages = Math.max(1, Math.ceil((total || 0) / pageSize));
    return { hex, pageSize, total: total || 0, pages };
  }

  /** 渲染分页导航条（在 activateTab / 翻页后调用）。 */
  function renderPageNav() {
    const t = tabOf(state.active);
    if (!t || !t.slice) { $('pagenav').classList.add('hidden'); return; }
    const s = t.slice;
    const m = sliceMeta(t);
    $('pagenav').classList.remove('hidden');
    $('pn-badge').textContent = m.hex
      ? 'HEX 只读 · 每行 ' + (s.lineBytes * 2) + ' 个十六进制字符'
      : '大文件只读 · 每页 4096 字符';
    const page = Math.floor(s.offset / m.pageSize) + 1;
    $('pn-page').value = String(page);
    $('pn-pages').textContent = String(m.pages);
    $('pn-offset').value = m.hex ? '0x' + s.offset.toString(16).toUpperCase() : String(s.offset);
    $('pn-total').textContent = m.hex
      ? '0x' + m.total.toString(16).toUpperCase() + '（' + formatBytes(m.total) + '）'
      : m.total.toLocaleString();
    $('pn-unit').textContent = m.hex ? '字节' : '字符';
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
    if (m.hex) pos -= pos % m.pageSize; // HEX 对齐页边界
    if (pos === t.slice.offset && !target.force) { renderPageNav(); return; }
    t.slice._busy = true;
    try {
      const data = await api('read?path=' + encodeURIComponent(t.path) + '&offset=' + pos);
      if (data.mode === 'full') return; // 文件变小/变文本了，忽略
      t.slice.offset = data.charStart !== undefined ? data.charStart : data.offset;
      if (data.totalChars) t.slice.totalChars = data.totalChars;
      t.slice.content = data.content;
      t.content = data.content;
      if (state.active === t.path) {
        editor.value = data.content;
        renderGutter();
        renderPageNav();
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
    const curOff = m.hex ? '0x' + t.slice.offset.toString(16).toUpperCase() : String(t.slice.offset);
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
          { label: '重命名…', fn: () => renamePath(item.path) },
          { label: '删除（回收站）', fn: () => deletePath(item.path) },
        ];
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
    api('tree').then((data) => {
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

  /** 主区在文件编辑器与页面之间切换。 */
  function applyMainMode() {
    renderMainPages();
    if (state.mainMode === 'page' && state.zoneActive.main) {
      showEditor(false);
      $('editor-empty').classList.add('hidden');
    } else {
      $('page-host').classList.add('hidden');
      zonePages('main').forEach((id) => pageNode(id).classList.add('hidden'));
      if (state.tabs.length && state.active) {
        showEditor(true);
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

  function doSearch() {
    const q = $('search-input').value.trim().toLowerCase();
    const box = $('search-results');
    box.textContent = '';
    if (!q) return;
    const flat = [];
    const walk = (nodes) => (nodes || []).forEach((n) => { if (n.dir) walk(n.children); else flat.push(n.path); });
    walk(state.tree);
    const hits = flat.filter((p) => p.toLowerCase().includes(q));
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
      const r = await api('run', { method: 'POST', body: JSON.stringify({ path: state.active, runtime: rtName }) });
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
  function renderCourseLib() {
    const m = state.manifest;
    const box = $('course-lib');
    box.textContent = '';
    if (!m) return;
    const dirs = m.library && m.library.length ? m.library : (m.sandbox && m.sandbox.dir ? [m.sandbox.dir] : []);
    dirs.forEach((dir) => {
      const head = document.createElement('div');
      head.className = 'course-lib-head';
      head.textContent = dir;
      head.title = '代码库目录：' + dir;
      box.appendChild(head);
      const nodes = findTreeNodes(state.tree, dir);
      if (nodes) buildNodes(box, nodes, false);
      else {
        const tip = document.createElement('div');
        tip.className = 'side-info';
        tip.textContent = '（目录不存在：' + dir + '）';
        box.appendChild(tip);
      }
    });
    if (!dirs.length) {
      const tip = document.createElement('div');
      tip.className = 'side-info';
      tip.textContent = '（manifest 未声明 library / sandbox.dir）';
      box.appendChild(tip);
    }
  }

  /** 在工作区树中按路径找子目录的节点列表；找不到返回 null。 */
  function findTreeNodes(nodes, path) {
    if (!path) return nodes || null;
    let cur = nodes || [];
    for (const p of String(path).split('/')) {
      if (!p) continue;
      const hit = cur.find((n) => n.name === p && n.dir);
      if (!hit) return null;
      cur = hit.children || [];
    }
    return cur;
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
  function renderSandboxFiles() {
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
    const nodes = dir ? findTreeNodes(state.tree, dir) : state.tree;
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
      case 'open-workspace': openWorkspaceDialog(); break;
      case 'close-workspace': closeWorkspace(); break;
      case 'refresh': refreshTree(true).then(() => toast('已刷新')); break;
      case 'course-refresh': refreshTree(true).then(() => { renderCourseView(); toast('章节与代码库已刷新'); }); break;
      case 'save': saveTab(); break;
      case 'saveall': saveAll(); break;
      case 'closetab': if (state.active) closeTab(state.active); break;
      case 'undo': document.execCommand('undo'); break;
      case 'redo': document.execCommand('redo'); break;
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
        log('web-studio 0.3.0 · VS Code 风格本地工作台 · Node.js 后端 · 端口 14999 · 零依赖 · 页面可在四个区域间自由移动');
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

  editor.addEventListener('input', markDirty);
  editor.addEventListener('keyup', updateCursor);
  editor.addEventListener('click', updateCursor);
  editor.addEventListener('scroll', () => { gutter.scrollTop = editor.scrollTop; });
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      editor.setRangeText('  ', editor.selectionStart, editor.selectionEnd, 'end');
      markDirty();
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
        const it = findTreeItem(state.active);
        if (it && !it.dir) { e.preventDefault(); deletePath(state.active); }
      }
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === 's' && !e.shiftKey) { e.preventDefault(); saveTab(); }
    else if (k === 's' && e.shiftKey) { e.preventDefault(); saveAll(); }
    else if (k === 'b' && !e.altKey) { e.preventDefault(); toggleSidebar(); }
    else if (k === 'b' && e.altKey) { e.preventDefault(); toggleRightSidebar(); }
    else if (k === 'j') { e.preventDefault(); togglePanel(); }
    else if (k === 'w' && state.active) { e.preventDefault(); closeTab(state.active); }
    else if (k === 'q' && state.active) { e.preventDefault(); closeTab(state.active); }
    else if (k === 'n') { e.preventDefault(); createEntry('file'); }
    else if (e.key === 'F5') { e.preventDefault(); runCurrentFile(); }
  });

  /* ---------------- 状态持久化 ---------------- */

  function saveLs(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* ignore */ } }
  function loadLs(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v === null || v === undefined ? fallback : v; } catch { return fallback; }
  }

  function persistTabs() {
    saveLs(wsKey(LS_KEYS.openTabs), state.tabs.map((t) => t.path));
  }

  async function restoreSession() {
    const open = loadLs(wsKey(LS_KEYS.openTabs), []);
    const active = loadLs(wsKey(LS_KEYS.activeTab), '');
    for (const p of open.slice(0, 12)) await openFile(p);
    if (active && tabOf(active)) activateTab(active);
    else if (state.tabs.length) activateTab(state.tabs[0].path);
  }

  /* ---------------- 启动 ---------------- */

  async function init() {
    try {
      const ping = await api('ping');
      setService(true, '本地服务 14999 · v' + ping.version);
      log('web-studio 已连接本地服务（v' + ping.version + '）');
    } catch {
      setService(false, '服务未连接');
      log('本地服务未连接：请运行 web-studio\\start.cmd 后刷新页面', true);
      return;
    }

    // 先加载工作区（config/workspace.yml），各视图状态按工作区隔离恢复
    try { await loadWorkspaces(); } catch (e) { log('工作区加载失败：' + e.message, true); }

    state.treeOpen = loadLs(wsKey(LS_KEYS.treeOpen), {});
    try { await refreshTree(); } catch (e) { log('目录加载失败：' + e.message, true); }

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