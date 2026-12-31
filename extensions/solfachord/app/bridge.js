/* web-studio · 扩展页面存储桥（工具型扩展通用）
 *
 * 作用：把应用原本写在浏览器 localStorage 里的状态，接管到磁盘文件
 *       config/ext-data/<扩展id>.json（由 /api/ext-data 读写，node 版与 studio.exe 同一份）。
 *       这样换端口、换浏览器、清站点数据、切工作区都不会丢；文件可直接备份 / 拷走。
 *
 * 生效范围：仅在 studio 内以 /ext/<id>/… 打开时接管；
 *           直接双击 html（file://）或放到别处单独跑时完全不干预，应用照常使用浏览器 localStorage。
 *
 * 应用侧零改动：本文件在应用脚本之前同步执行，预载磁盘数据后替换 window.localStorage。
 */
(function () {
  const m = /^\/ext\/([A-Za-z0-9_-]+)\//.exec(location.pathname);
  if (!m) return;                       // 不在 studio 内：保持应用原样
  const id = m[1];
  const HEAD = { 'X-Studio': '1', 'content-type': 'application/json' };

  /* 1) 同步预载：应用脚本是同步执行的，必须在它们跑之前把磁盘数据准备好 */
  let disk = null;
  try {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/ext-data?id=' + encodeURIComponent(id), false);
    xhr.setRequestHeader('X-Studio', '1');
    xhr.send();
    if (xhr.status !== 200) return;     // 服务不支持该接口：退回浏览器 localStorage
    const r = JSON.parse(xhr.responseText);
    disk = r && r.data && typeof r.data === 'object' ? r.data : {};
  } catch (e) { return; }

  const native = window.localStorage;   // 原生引用（仅用于一次性迁移）
  const map = new Map();
  for (const k of Object.keys(disk)) map.set(k, String(disk[k]));

  /* 2) 写回：防抖 400ms；页面隐藏 / 关闭时用 keepalive 补一次，避免最后一下丢失 */
  let timer = 0, pending = false;
  function snapshot() { const o = {}; for (const [k, v] of map) o[k] = v; return o; }
  function flush() {
    if (!pending) return;
    pending = false;
    clearTimeout(timer);
    try {
      fetch('/api/ext-data', {
        method: 'POST', headers: HEAD, keepalive: true,
        body: JSON.stringify({ id, data: snapshot() }),
      }).catch(() => { pending = true; });
    } catch (e) { pending = true; }
  }
  function schedule() { pending = true; clearTimeout(timer); timer = setTimeout(flush, 400); }
  addEventListener('pagehide', flush);
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

  /* 3) 首次接管：把浏览器里已有的同前缀数据搬到磁盘（一次性；不删除原键，独立打开仍可用） */
  const ns = new URLSearchParams(location.search).get('ns') || '';
  if (!Object.keys(disk).length && ns) {
    try {
      for (let i = 0; i < native.length; i++) {
        const k = native.key(i);
        if (k && k.indexOf(ns) === 0) map.set(k, native.getItem(k));
      }
      if (map.size) { pending = true; flush(); }
    } catch (e) { /* 隐私模式等取不到原生存储：忽略 */ }
  }

  /* 4) Storage 形态的代理（应用只用到 getItem / setItem，其余补齐以防万一） */
  const store = {
    getItem(k) { k = String(k); return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); schedule(); },
    removeItem(k) { if (map.delete(String(k))) schedule(); },
    clear() { if (map.size) { map.clear(); schedule(); } },
    key(i) { const a = Array.from(map.keys()); return i >= 0 && i < a.length ? a[i] : null; },
    get length() { return map.size; },
  };

  let ok = false;
  try {
    Object.defineProperty(window, 'localStorage', { value: store, configurable: true });
    ok = window.localStorage === store;
  } catch (e) { /* 某些内核不允许遮蔽实例属性：走原型退路 */ }

  if (!ok) {
    const P = Storage.prototype;
    const desc = Object.getOwnPropertyDescriptor(P, 'length');
    const gi = P.getItem, si = P.setItem, ri = P.removeItem, cl = P.clear, ky = P.key;
    const mine = (t) => t === native;
    P.getItem = function (k) { return mine(this) ? store.getItem(k) : gi.call(this, k); };
    P.setItem = function (k, v) { return mine(this) ? store.setItem(k, v) : si.call(this, k, v); };
    P.removeItem = function (k) { return mine(this) ? store.removeItem(k) : ri.call(this, k); };
    P.clear = function () { return mine(this) ? store.clear() : cl.call(this); };
    P.key = function (i) { return mine(this) ? store.key(i) : ky.call(this, i); };
    if (desc && desc.get) {
      Object.defineProperty(P, 'length', {
        configurable: true,
        get() { return mine(this) ? store.length : desc.get.call(this); },
      });
    }
  }
})();