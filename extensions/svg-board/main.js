/* svg-board · 矢量画板扩展（draw.io 内核，本地内嵌 webapp，离线可用）
 *
 * 宿主契约（web-studio ≥0.2 扩展宿主）：
 *   export function activate(ctx) —— 宿主首次需要本扩展时动态 import 并调用一次；
 *   ctx.host.registerViewer({ canOpen, open, render, save?, status?, reload? })
 *   ctx.host.registerCommand(name, fn)            —— 响应 manifest.contributes.menus 声明的菜单命令
 *   ctx.host.registerCtxFile(fn(item)->[{label,fn}]) —— 文件树右键菜单贡献（文件与目录）
 *   画板内核 webapp 存于本扩展目录 webapp/（web-studio 根 drawio/ 迁移而来），
 *   宿主以 /ext/svg-board/webapp/ 静态托管；文件保存为标准 .svg（内嵌 mxfile 模型，可再编辑）。 */

export function activate(ctx) {
  const DRAWIO_URL = '/ext/svg-board/webapp/index.html?embed=1&proto=json&spin=1';

  const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const st = {
    ready: false, pendingXml: null, activePath: '',
    exportResolve: null, exportTimer: 0, shapesExpanded: false,
  };

  /* ---- 面板：懒创建于宿主 editor-body 内，data-ext-panel 归宿主管显隐 ---- */
  let panel = null;
  function ensurePanel() {
    if (panel) return panel;
    panel = ctx.host.panel();       // 已带 data-ext-panel="svg-board" + hidden
    panel.className = 'draw-wrap-ext';
    panel.tabIndex = 0;
    panel.innerHTML = [
      '<div class="draw-bar-ext">',
      '  <span class="draw-title" id="sb-title"></span>',
      '  <span class="draw-tip">左侧图形库拖入画布绘制 · 双击图形编辑文字 · 保存为 SVG（内嵌模型可再编辑）</span>',
      '  <span class="pn-gap"></span>',
      '  <button type="button" class="icon-btn txt" data-sb="open-folder" title="在系统资源管理器中定位并选中该文件">打开所在文件夹</button>',
      '  <button type="button" class="run-btn draw-save" data-sb="save" title="保存为 SVG 矢量图文件（Ctrl+S）">保存 SVG</button>',
      '</div>',
      '<div class="draw-host" id="sb-host"><iframe id="sb-frame" title="draw.io 画板"></iframe></div>',
      '<div class="draw-status" id="sb-status"></div>',
    ].join('');
    panel.querySelector('[data-sb="save"]').addEventListener('click', () => { const t = ctx.tabs.active(); if (t && t.ext) save(t); });
    panel.querySelector('[data-sb="open-folder"]').addEventListener('click', () => { const t = ctx.tabs.active(); if (t) ctx.tabs.openFolder(t.path, t.abs); });
    return panel;
  }

  function frame() { return ensurePanel().querySelector('#sb-frame'); }
  function post(msg) { const f = frame(); if (f && f.contentWindow) f.contentWindow.postMessage(JSON.stringify(msg), '*'); }
  function ensureFrame() { const f = frame(); if (f && !f.getAttribute('src')) f.setAttribute('src', DRAWIO_URL); }

  /* ---- embed 模式默认折叠图形库（compact）：首次加载后内置 Ctrl+Shift+K 展开 ---- */
  function expandShapes(tries) {
    try {
      const f = frame();
      const doc = f && f.contentDocument;
      if (doc) {
        const side = doc.querySelector('.geSidebarContainer');
        if (side && side.getBoundingClientRect().width > 40) return;
        const target = doc.querySelector('.geDiagramContainer');
        if (target) target.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', code: 'KeyK', keyCode: 75, which: 75, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      }
    } catch { /* 跨域或尚未就绪：忽略 */ }
    if (tries > 0) setTimeout(() => expandShapes(tries - 1), 800);
  }

  /* ---- 任意内容 → 画板可用的 mxfile XML ---- */
  function emptyMxfile() {
    return '<mxfile host="web-studio"><diagram id="studio-page" name="第 1 页">'
      + '<mxGraphModel dx="1000" dy="700" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1169" pageHeight="827" math="0" shadow="0">'
      + '<root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>';
  }
  function mxfileWithCells(cells) {
    return '<mxfile host="web-studio"><diagram id="studio-page" name="第 1 页">'
      + '<mxGraphModel dx="1000" dy="700" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1169" pageHeight="827" math="0" shadow="0">'
      + '<root><mxCell id="0"/><mxCell id="1" parent="0"/>' + cells + '</root></mxGraphModel></diagram></mxfile>';
  }

  /** 从 SVG 文本提取内嵌 mxfile（draw.io 导出的 SVG 带 content 属性）；本身是 mxfile 则直接返回。 */
  function mxfileFromSvg(content) {
    const s = String(content || '').trim();
    if (!s) return null;
    if (/^<mxfile/i.test(s)) return s;
    if (!/^<svg/i.test(s)) return null;
    try {
      const doc = new DOMParser().parseFromString(s, 'image/svg+xml');
      if (doc.querySelector('parsererror')) return null;
      const c = doc.documentElement.getAttribute('content');
      if (c && /<mxfile/i.test(c)) return c;
    } catch { /* ignore */ }
    return null;
  }

  /** 旧版 studio-draw 图形模型 → mxfile（保留可编辑性）。 */
  function shapesToMxfile(shapes) {
    let cells = ''; let id = 2;
    const col = (c) => c || 'none';
    for (const s of shapes) {
      const stroke = s.stroke || '#007acc'; const sw = s.sw || 2;
      if (s.type === 'line') {
        cells += '<mxCell id="' + (id++) + '" style="endArrow=none;html=1;strokeColor=' + stroke + ';strokeWidth=' + sw + ';" edge="1" parent="1">'
          + '<mxGeometry relative="1" as="geometry"><mxPoint x="' + s.x1 + '" y="' + s.y1 + '" as="sourcePoint"/><mxPoint x="' + s.x2 + '" y="' + s.y2 + '" as="targetPoint"/></mxGeometry></mxCell>';
      } else if (s.type === 'pen') {
        const pts = (s.pts || []).map((p) => '<mxPoint x="' + p[0] + '" y="' + p[1] + '"/>').join('');
        cells += '<mxCell id="' + (id++) + '" style="endArrow=none;html=1;curved=0;strokeColor=' + stroke + ';strokeWidth=' + sw + ';" edge="1" parent="1">'
          + '<mxGeometry relative="1" as="geometry"><Array as="points">' + pts + '</Array></mxGeometry></mxCell>';
      } else if (s.type === 'rect') {
        cells += '<mxCell id="' + (id++) + '" value="" style="rounded=0;whiteSpace=wrap;html=1;fillColor=' + col(s.fill) + ';strokeColor=' + stroke + ';strokeWidth=' + sw + ';" vertex="1" parent="1">'
          + '<mxGeometry x="' + s.x + '" y="' + s.y + '" width="' + s.w + '" height="' + s.h + '" as="geometry"/></mxCell>';
      } else if (s.type === 'ellipse') {
        cells += '<mxCell id="' + (id++) + '" value="" style="ellipse;whiteSpace=wrap;html=1;fillColor=' + col(s.fill) + ';strokeColor=' + stroke + ';strokeWidth=' + sw + ';" vertex="1" parent="1">'
          + '<mxGeometry x="' + (s.cx - s.rx) + '" y="' + (s.cy - s.ry) + '" width="' + (s.rx * 2) + '" height="' + (s.ry * 2) + '" as="geometry"/></mxCell>';
      } else if (s.type === 'text') {
        cells += '<mxCell id="' + (id++) + '" value="' + xmlEsc(s.text) + '" style="text;html=1;align=left;verticalAlign=top;fontSize=' + (s.size || 16) + ';fontColor=' + (s.fill || stroke) + ';" vertex="1" parent="1">'
          + '<mxGeometry x="' + s.x + '" y="' + (s.y - (s.size || 16)) + '" width="' + Math.max(40, String(s.text).length * (s.size || 16)) + '" height="' + ((s.size || 16) + 8) + '" as="geometry"/></mxCell>';
      }
    }
    return mxfileWithCells(cells);
  }

  /** 外部 SVG（无模型）→ 作为图片单元导入，可继续在其上绘制。 */
  function imageSvgToMxfile(content, root) {
    let w = 960, h = 600;
    const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) { w = vb[2]; h = vb[3]; }
    else { const pw = parseFloat(root.getAttribute('width')), ph = parseFloat(root.getAttribute('height')); if (pw > 0 && ph > 0) { w = pw; h = ph; } }
    const b64 = btoa(unescape(encodeURIComponent(content)));
    const cell = '<mxCell id="2" value="" style="shape=image;html=1;image=data:image/svg+xml,' + b64 + ';" vertex="1" parent="1">'
      + '<mxGeometry x="40" y="40" width="' + w + '" height="' + h + '" as="geometry"/></mxCell>';
    return mxfileWithCells(cell);
  }

  function svgToMxfile(content) {
    const direct = mxfileFromSvg(content);
    if (direct) return direct;
    const s = String(content || '').trim();
    if (!s) return emptyMxfile();
    try {
      const doc = new DOMParser().parseFromString(s, 'image/svg+xml');
      if (doc.querySelector('parsererror')) return emptyMxfile();
      const root = doc.documentElement;
      if (!root || root.tagName.toLowerCase() !== 'svg') return emptyMxfile();
      const md = root.querySelector('metadata#studio-draw');
      if (md) { try { const j = JSON.parse(md.textContent); if (Array.isArray(j.shapes)) return shapesToMxfile(j.shapes); } catch { /* fallthrough */ } }
      return imageSvgToMxfile(s, root);
    } catch { return emptyMxfile(); }
  }

  /** 首次打开标签加载完成后 Ctrl+Shift+H 适应窗口。 */
  function fitWindow() {
    try {
      const f = frame();
      const doc = f && f.contentDocument;
      const target = doc && doc.querySelector('.geDiagramContainer');
      if (target) target.dispatchEvent(new KeyboardEvent('keydown', { key: 'H', code: 'KeyH', keyCode: 72, which: 72, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    } catch { /* ignore */ }
  }

  function markDirty(t) {
    const dirty = t.content !== t.original;
    if (dirty !== t.dirty) { t.dirty = dirty; ctx.host.rerenderTabs(); }
    statusRow(t);
  }

  function statusRow(t) {
    const el = ensurePanel().querySelector('#sb-status');
    el.textContent = t && t.ext
      ? 'draw.io 画板 · ' + (t.dirty ? '有未保存修改' : '已保存') + ' · 左侧图形库拖入画布绘制 · Ctrl+S 保存为 SVG'
      : '';
  }

  function render(t) {
    st.activePath = t.path;
    ensurePanel().querySelector('#sb-title').textContent = t.name;
    ensureFrame();
    if (st.ready) { t.ext.loading = true; post({ action: 'load', xml: t.content, autosave: 1 }); }
    else st.pendingXml = t.content;
    statusRow(t);
  }

  async function unsavedCache(path, abs, want) {
    // 未保存内容缓存与清除直接走宿主 API（与核心编辑器同一存储）
    if (!want) {
      await ctx.api('unsaved-cache', { method: 'POST', body: JSON.stringify({ action: 'clear', path, ...(abs ? { abs: 1 } : {}) }) }).catch(() => {});
      return null;
    }
    try {
      return await ctx.api('unsaved-cache?path=' + encodeURIComponent(path) + (abs ? '&abs=1' : ''));
    } catch { return { exists: false }; }
  }

  async function open(payload) {
    const path = String(payload.path || '').replace(/\\/g, '/');
    const abs = !!payload.abs;
    const existing = ctx.tabs.find(path);
    if (existing) {
      if (!existing.ext && !existing.slice && !existing.image) {
        const xml = svgToMxfile(existing.content || '');
        existing.content = xml; existing.original = xml; existing.dirty = false;
        existing.ext = makeView();
      }
      return existing;
    }
    const data = await ctx.api('read?path=' + encodeURIComponent(path) + (abs ? '&abs=1' : ''));
    if (data.mode !== 'full') return null; // 异常态：交回核心
    const xml = svgToMxfile(data.content || '');
    const t = {
      path, name: path.split('/').pop(), dirty: false, content: xml, original: xml,
      mtime: data.mtime || '', ext: makeView(),
    };
    if (abs) t.abs = true;
    const cache = await unsavedCache(path, abs, true);
    if (cache && cache.exists) { t.content = cache.content; t.dirty = t.content !== t.original; }
    ctx.ui.log('打开矢量图 ' + path + '（draw.io 画板）');
    return t;
  }

  function makeView() { return { id: 'svg-board', kind: 'draw', loading: false, ready: false }; }

  /** 文件菜单「新建矢量图…」。 */
  async function create() {
    const sel = ctx.host.activeDirForCreate();
    let name = window.prompt('在 ' + (sel || 'workspace 根目录') + ' 下新建矢量图：输入名称', '绘图.svg');
    if (!name) return;
    name = name.trim().replace(/^[\\/]+|[\\/]+$/g, '');
    if (!name) return;
    if (!/\.svg$/i.test(name)) name += '.svg';
    const full = (sel ? sel + '/' : '') + name;
    try {
      await ctx.api('create', { method: 'POST', body: JSON.stringify({ path: full, kind: 'file' }) });
      await ctx.host.refreshTree(true);
      const t = await ctx.host.openClaim({ type: 'svg-file', path: full });
      if (t && t.ext) t.ext.saveOnLoad = true;
      ctx.ui.toast('已创建矢量图：' + name);
      ctx.ui.log('新建矢量图 ' + full);
    } catch (e) {
      ctx.ui.toast(e.message);
      ctx.ui.log('新建矢量图失败 ' + full + '：' + e.message, true);
    }
  }

  function exportAs(format) {
    return new Promise((resolve) => {
      st.exportResolve = resolve;
      post({ action: 'export', format });
      clearTimeout(st.exportTimer);
      st.exportTimer = setTimeout(() => { if (st.exportResolve) { st.exportResolve = null; resolve(null); } }, 15000);
    });
  }

  function dataUrlToText(dataUrl) {
    const i = dataUrl.indexOf(',');
    if (i < 0) return dataUrl;
    const meta = dataUrl.slice(0, i), data = dataUrl.slice(i + 1);
    if (/;base64/i.test(meta)) { try { return decodeURIComponent(escape(atob(data))); } catch { return atob(data); } }
    try { return decodeURIComponent(data); } catch { return data; }
  }

  /** 保存：导出 SVG 写盘，mxfile 基线同步。 */
  async function save(t) {
    if (!t || !t.ext) return;
    if (!st.ready || st.activePath !== t.path) { ctx.ui.toast('画板尚未就绪，请稍候再保存'); return; }
    const msg = await exportAs('xmlsvg');
    if (!msg || !msg.data) { ctx.ui.toast('导出 SVG 失败，请重试'); return; }
    const svg = dataUrlToText(msg.data);
    if (msg.xml) t.content = msg.xml;
    try {
      const resp = await ctx.api('save', { method: 'POST', body: JSON.stringify({ path: t.path, content: svg, ...(t.abs ? { abs: 1 } : {}) }) });
      t.original = t.content;
      t.dirty = false;
      t.mtime = (resp && resp.mtime) || t.mtime;
      t.extChanged = false; t.extDeleted = false;
      await unsavedCache(t.path, t.abs, false);
      ctx.host.rerenderTabs();
      statusRow(t);
      ctx.ui.log('保存矢量图 ' + t.path);
      ctx.ui.toast('已保存 ' + t.name);
      ctx.host.refreshGit();
    } catch (e) {
      ctx.ui.toast('保存失败：' + e.message);
      ctx.ui.log('保存矢量图失败 ' + t.path + '：' + e.message, true);
    }
  }

  /** 外部改动刷新：重读磁盘 → 转模型 → 画板重载。 */
  async function reload(t) {
    const data = await ctx.api('read?path=' + encodeURIComponent(t.path) + (t.abs ? '&abs=1' : ''));
    if (data.mode !== 'full') return;
    const xml = svgToMxfile(data.content || '');
    t.content = xml; t.original = xml; t.dirty = false; t.mtime = data.mtime || t.mtime;
    t.extChanged = false; t.extDeleted = false;
    if (ctx.tabs.active() === t && st.ready) { t.ext.loading = true; post({ action: 'load', xml, autosave: 1 }); }
  }

  function status(t) { return t && t.ext ? (t.name + ' · ' + (t.dirty ? '未保存' : '已保存')) : ''; }

  /* ---- draw.io postMessage 桥 ---- */
  window.addEventListener('message', (ev) => {
    const f = frame();
    if (!f || ev.source !== f.contentWindow) return;
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.event === 'init') {
      st.ready = true;
      const xml = st.pendingXml != null ? st.pendingXml : emptyMxfile();
      st.pendingXml = null;
      post({ action: 'load', xml, autosave: 1 });
    } else if (msg.event === 'load') {
      const t = ctx.tabs.find(st.activePath);
      if (t && t.ext) {
        const first = !t.ext.ready;
        t.ext.loading = false; t.ext.ready = true;
        if (t.ext.saveOnLoad) { delete t.ext.saveOnLoad; save(t); }
        else if (first) setTimeout(fitWindow, 400);
      }
      if (!st.shapesExpanded) { st.shapesExpanded = true; setTimeout(() => expandShapes(4), 300); }
      statusRow(t);
    } else if (msg.event === 'autosave') {
      const t = ctx.tabs.find(st.activePath);
      if (t && t.ext && !t.ext.loading && msg.xml) { t.content = msg.xml; markDirty(t); }
    } else if (msg.event === 'export') {
      if (st.exportResolve) { const r = st.exportResolve; st.exportResolve = null; clearTimeout(st.exportTimer); r(msg); }
    } else if (msg.event === 'save') {
      const t = ctx.tabs.find(st.activePath);
      if (t && t.ext) save(t);
    }
  });

  /* ---- 注册：查看器 + 菜单命令 + 右键菜单 ---- */
  ctx.host.registerViewer({
    kind: 'draw',
    label: '矢量画板 · SVG',
    canOpen: (p) => p.type === 'svg-file' || p.type === 'drawio-file',
    open,
    render,
    save,
    reload,
    status,
  });

  ctx.host.registerCommand('svg.new', create);

  ctx.host.registerCtxFile((item) => {
    if (item.dir) {
      return [{ label: '新建矢量图…', fn: () => { ctx.host.setActiveDir(item.path); create(); } }];
    }
    if (!/\.svg$/i.test(item.name)) return [];
    const out = [{ label: '在矢量画板中打开', fn: () => ctx.host.openClaim({ type: 'svg-file', path: item.path, abs: item.abs }) }];
    out.push({
      label: '以文本方式打开',
      fn: async () => {
        const tt = ctx.tabs.find(item.path);
        if (tt && tt.ext) {
          const msg = await exportAs('xmlsvg');
          if (msg && msg.data) { tt.content = dataUrlToText(msg.data); tt.original = tt.content; tt.dirty = false; }
          delete tt.ext;
          ctx.host.afterExtRelease(tt);
        } else {
          ctx.host.openClaimText(item.path, item.abs);
        }
      },
    });
    return out;
  });
}
