/* hex-viewer · 二进制 HEX 只读分页扩展
 *
 * 宿主契约（web-studio ≥0.2 扩展宿主）：
 *   打开类型 payload：{type:'hex-file', path, abs}（工作区内/外文件，经宿主 /api/read）
 *                  或 {type:'bin-local', file}（拖入的本地文件，File.slice 直读，不经服务端）。
 *   每页 4096 字节、每行 32 字节（64 个十六进制字符，每 4 字节一组），与服务端 /api/read hex-page 同格式。
 * 只读视图：无保存入口（文件落盘编辑须另行处理）。 */

const PAGE_BYTES = 4096;
const LINE_BYTES = 32;

export function activate(ctx) {
  let panel = null;
  function ensurePanel() {
    if (panel) return panel;
    panel = ctx.host.panel();       // data-ext-panel="hex-viewer" + hidden
    panel.className = 'hex-wrap';
    panel.innerHTML = [
      '<div class="hex-bar">',
      '  <span class="hex-badge">HEX 只读 · 每页 ' + PAGE_BYTES + ' 字节 · 每行 ' + LINE_BYTES + ' 字节</span>',
      '  <span class="hex-title" id="hx-title"></span>',
      '  <span class="pn-gap"></span>',
      '  <button type="button" class="icon-btn" data-hx="first" title="跳到第一页">⏮</button>',
      '  <button type="button" class="icon-btn" data-hx="prev" title="上一页">‹</button>',
      '  <span class="hex-field">第 <input type="text" id="hx-page" spellcheck="false" autocomplete="off"> / <span id="hx-pages">-</span> 页</span>',
      '  <button type="button" class="icon-btn" data-hx="next" title="下一页">›</button>',
      '  <button type="button" class="icon-btn" data-hx="last" title="跳到最后一页">⏭</button>',
      '  <span class="hex-field">跳到 <input type="text" id="hx-offset" spellcheck="false" autocomplete="off" title="字节偏移（十进制或 0x 十六进制）"> / <span id="hx-total">-</span> 字节</span>',
      '  <button type="button" class="icon-btn txt" data-hx="jump" title="按页码或偏移跳转（支持 0x）">跳转</button>',
      '  <span class="pn-gap"></span>',
      '  <button type="button" class="icon-btn txt" data-hx="folder" title="在系统资源管理器中定位并选中该文件">打开所在文件夹</button>',
      '</div>',
      '<div class="hex-host" id="hx-host">',
      '  <div class="hex-gutter" id="hx-gutter"></div>',
      '  <pre class="hex-rows" id="hx-rows" aria-hidden="false"></pre>',
      '</div>',
      '</div>',
    ].join('');
    const q = (s) => panel.querySelector(s);
    q('[data-hx="first"]').addEventListener('click', () => goToActive({ first: true }));
    q('[data-hx="prev"]').addEventListener('click', () => goToActive({ rel: -1 }));
    q('[data-hx="next"]').addEventListener('click', () => goToActive({ rel: 1 }));
    q('[data-hx="last"]').addEventListener('click', () => goToActive({ last: true }));
    q('[data-hx="jump"]').addEventListener('click', () => jump());
    q('[data-hx="folder"]').addEventListener('click', () => { const t = ctx.tabs.active(); if (t && t.abs !== undefined) ctx.tabs.openFolder(t.path, t.abs); });
    q('#hx-page').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); jump('page'); } });
    q('#hx-offset').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); jump('offset'); } });
    return panel;
  }

  /** 字节 → HEX 文本（与服务端同格式：每行 32 字节，每 4 字节一组）。 */
  function hexText(bytes) {
    const lines = [];
    for (let i = 0; i < bytes.length; i += LINE_BYTES) {
      let row = '';
      const end = Math.min(i + LINE_BYTES, bytes.length);
      for (let j = i; j < end; j++) row += bytes[j].toString(16).toUpperCase().padStart(2, '0');
      let g = '';
      for (let j = 0; j < row.length; j += 8) g += (g ? ' ' : '') + row.slice(j, j + 8);
      lines.push(g);
    }
    return lines.join('\n');
  }

  function meta(t) {
    const v = t.ext.view;
    const pages = Math.max(1, Math.ceil((v.size || 0) / PAGE_BYTES));
    return { pages, total: v.size || 0 };
  }

  async function readPage(v, pos) {
    pos -= pos % PAGE_BYTES; // 对齐页边界
    if (v.local) {
      const take = Math.min(PAGE_BYTES, Math.max(0, v.size - pos));
      const bytes = new Uint8Array(await v.file.slice(pos, pos + take).arrayBuffer());
      return { offset: pos, content: hexText(bytes) };
    }
    const data = await ctx.api('read?path=' + encodeURIComponent(v.path) + '&offset=' + pos + (v.abs ? '&abs=1' : ''));
    if (data.mode !== 'hex-page') return null; // 文件变小/变成文本了：忽略
    return { offset: data.offset, content: data.content };
  }

  async function open(payload) {
    let v;
    if (payload.type === 'bin-local') {
      const file = payload.file;
      const take = Math.min(PAGE_BYTES, file.size);
      v = { local: true, file, path: null, abs: false, size: file.size, offset: 0, content: hexText(new Uint8Array(await file.slice(0, take).arrayBuffer())) };
      return {
        path: payload.dropPath, name: file.name, dirty: false, dropped: true, content: v.content,
        ext: { id: 'hex-viewer', kind: 'hex', view: v },
      };
    }
    const path = String(payload.path || '').replace(/\\/g, '/');
    const abs = !!payload.abs;
    const data = await ctx.api('read?path=' + encodeURIComponent(path) + (abs ? '&abs=1' : ''));
    if (data.mode !== 'hex-page') return null;
    v = { local: false, path, abs, size: data.size, offset: data.offset || 0, content: data.content };
    ctx.ui.log('打开二进制 ' + path + '（HEX 只读分页）');
    return {
      path, name: path.split('/').pop(), dirty: false, content: v.content,
      ext: { id: 'hex-viewer', kind: 'hex', view: v },
    };
  }

  function render(t) {
    ensurePanel();
    const v = t.ext.view;
    const m = meta(t);
    const q = (s) => panel.querySelector(s);
    q('#hx-title').textContent = t.name + (t.abs ? ' · 工作区外' : '') + (t.dropped ? ' · 拖放' : '');
    q('#hx-pages').textContent = String(m.pages);
    q('#hx-total').textContent = '0x' + (m.total).toString(16).toUpperCase() + '（' + fmt(m.total) + '）';
    q('#hx-page').value = String(Math.floor(v.offset / PAGE_BYTES) + 1);
    q('#hx-offset').value = '0x' + v.offset.toString(16).toUpperCase();
    // 行号区 = 字节地址（每行 32 字节）
    const rows = String(v.content || '').split('\n');
    const gutter = q('#hx-gutter');
    if (gutter._key !== v.offset + ':' + rows.length) {
      gutter._key = v.offset + ':' + rows.length;
      let g = '';
      for (let i = 0; i < rows.length; i++) g += '<div>' + (v.offset + i * LINE_BYTES).toString(16).toUpperCase().padStart(8, '0') + '</div>';
      gutter.innerHTML = g;
    }
    q('#hx-rows').textContent = v.content || '';
    // 状态栏光标位同步当前页（宿主 DOM 契约：#st-cursor）
    const cur = document.getElementById('st-cursor');
    if (cur) cur.textContent = '0x' + v.offset.toString(16).toUpperCase() + ' / ' + fmt(v.size) + ' 字节';
  }

  function fmt(n) {
    if (n >= 1048576) return (n / 1048576).toFixed(1) + 'MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + 'KB';
    return n + 'B';
  }

  function status(t) {
    if (!t || !t.ext) return '';
    const v = t.ext.view;
    return '0x' + v.offset.toString(16).toUpperCase() + ' / ' + fmt(v.size);
  }

  /** 翻页加载：target 为 {first|last|rel|page|offset} 之一。 */
  async function goTo(t, target) {
    if (!t || !t.ext || t.ext.view._busy) return;
    const v = t.ext.view;
    const m = meta(t);
    if (!m.total) { ctx.ui.toast('空文件'); return; }
    let pos = v.offset;
    if (target.first) pos = 0;
    else if (target.last) pos = (m.pages - 1) * PAGE_BYTES;
    else if (target.rel) pos = v.offset + target.rel * PAGE_BYTES;
    else if (target.page !== undefined) pos = (Math.max(1, Math.min(target.page, m.pages)) - 1) * PAGE_BYTES;
    else if (target.offset !== undefined) pos = Math.max(0, Math.min(target.offset, m.total - 1));
    if (pos >= m.total) pos = (m.pages - 1) * PAGE_BYTES;
    if (pos === v.offset && !target.force) { render(t); return; }
    v._busy = true;
    try {
      const page = await readPage(v, pos);
      if (!page) return;
      v.offset = page.offset;
      v.content = page.content;
      t.content = page.content;
      if (ctx.tabs.active() === t) render(t);
    } catch (e) {
      ctx.ui.toast('翻页失败：' + e.message);
      ctx.ui.log('HEX 翻页失败 ' + (v.path || '(拖放)') + '：' + e.message, true);
    } finally {
      v._busy = false;
    }
  }

  function goToActive(target) {
    const t = ctx.tabs.active();
    if (t && t.ext && t.ext.id === 'hex-viewer') goTo(t, target);
  }

  function parseNum(x) {
    const v = String(x == null ? '' : x).trim();
    if (!v) return null;
    const n = /^0x/i.test(v) ? parseInt(v, 16) : parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  }

  function jump(prefer) {
    const t = ctx.tabs.active();
    if (!t || !t.ext || t.ext.id !== 'hex-viewer') return;
    const v = t.ext.view;
    const p = panel;
    const curPage = String(Math.floor(v.offset / PAGE_BYTES) + 1);
    const curOff = '0x' + v.offset.toString(16).toUpperCase();
    const pgEl = p.querySelector('#hx-page'), ofEl = p.querySelector('#hx-offset');
    const pgChanged = pgEl.value.trim() !== curPage && pgEl.value.trim() !== '';
    const offChanged = ofEl.value.trim().toLowerCase() !== curOff.toLowerCase() && ofEl.value.trim() !== '';
    if (prefer === 'page' || (prefer !== 'offset' && pgChanged)) {
      const n = parseNum(pgEl.value);
      if (n !== null) goTo(t, { page: n });
      else ctx.ui.toast('页码无效');
    } else if (prefer === 'offset' || offChanged) {
      const o = parseNum(ofEl.value);
      if (o !== null) goTo(t, { offset: o });
      else ctx.ui.toast('偏移无效（支持十进制或 0x 十六进制）');
    } else {
      ctx.ui.toast('请先修改页码或偏移量，再点「跳转」');
    }
  }

  /** 外部改动：视为只读视图，不动内容（核心在 reload 阶段会重读并放弃本视图改判）。 */
  async function reload(t) {
    const v = t.ext.view;
    if (v.local) return;
    try {
      const page = await readPage(v, v.offset);
      if (page) { v.content = page.content; t.content = page.content; if (ctx.tabs.active() === t) render(t); }
    } catch { /* ignore */ }
  }

  ctx.host.registerViewer({
    kind: 'hex',
    label: '二进制 · HEX',
    canOpen: (p) => p.type === 'hex-file' || p.type === 'bin-local',
    open,
    render,
    reload,
    status,
  });

  ctx.host.registerCtxFile(() => []); // 二进制文件无额外右键项（打开即自动进入 HEX）
}
