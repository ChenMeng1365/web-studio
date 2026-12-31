# web-studio 扩展开发模板

复制本目录为 `extensions/<你的扩展id>/`（目录名 = manifest.json 的 `id`），改完即被宿主发现。
`extensions.yml` 里把启停关掉（enabled: false）等同「未安装」，主程序核心功能不受影响。

## manifest.json 字段

| 字段 | 说明 |
| --- | --- |
| `id` | 必须与目录名一致；宿主用它生成静态地址 `/ext/<id>/` 与懒加载 import 地址 |
| `name` / `version` / `description` | 展示用 |
| `engine` | 形如 `>=0.2`：低于该版本的主程序（node 版或 stugio.exe）会拒绝启用并写日志 |
| `entry.client` / `entry.style` | 前端入口（ES Module）与样式文件，宿主首次需要时才 import / 注入 |
| `entry.server` | 可选；服务端入口，仅 Node 版加载（Rust 版会标注「需要 node 版服务」） |
| `claims` | 打开类型的声明式认领表：合法值 `svg-file`、`drawio-file`、`hex-file`、`bin-local`；宿主按它挑选候选扩展 |
| `contributes.menus` | 顶部菜单贡献：`{menu, after, label, command}`；点击时先加载扩展再执行命令 |
| `contributes.views` | 工具页面贡献：`{id, title, native, url}`；详见下节「工具型扩展」 |

## 打开类型（payload.type，宿主 → 扩展）

| type | 触发场景 | 附带字段 |
| --- | --- | --- |
| `svg-file` | 打开 .svg（无 forceText） | `path`、`abs` |
| `drawio-file` | 打开 .drawio | `path`、`abs` |
| `hex-file` | 宿主 /api/read 判定为二进制 | `path`、`abs` |
| `bin-local` | 拖入窗口的二进制文件 | `file`（File 对象）、`dropPath`、`name` |

## 前端模块契约

```js
export function activate(ctx) {
  ctx.host.registerViewer({
    kind: 'draw', // tab 上显示的类型；决定标签图标等
    label: '矢量画板 · SVG', // 状态栏语言位
    canOpen: (payload) => payload.type === 'svg-file',
    open: async (payload) => tabObjectOrPromise,  // 返回标签对象；null = 交回核心兜底
    render: (tab) => {},            // 激活/重绘本扩展的标签
    save: (tab) => {},              // 可选；Ctrl+S 走这里
    reload: (tab) => {},            // 可选；文件外部被改、无本地修改时的刷新
    status: (tab) => '',            // 可选；状态栏光标位
  });
  ctx.host.registerCommand('my.do', (arg) => {});
  ctx.host.registerCtxFile((item) => [{ label: '菜单项', fn: () => {} }]); // item.dir 区分文件/目录
}
```

## 工具型扩展（可停靠页面，不占编辑器标签）

适合「本身就是一个完整小应用」的扩展（播放器、工作台、记帧器…）。在 manifest 里声明：

```json
"contributes": {
  "views": [{ "id": "main", "title": "我的工具", "native": "right", "url": "app/index.html" }]
}
```

- `native`：默认停靠区域，`main` / `left` / `right` / `bottom`（缺省 `right`）；用户可用页头 ⋯ 移到任意区域、拖分隔条调大小，位置记在本机。
- `url`：相对本扩展目录的页面地址，宿主以 `/ext/<id>/<url>` 同源直载（**不加 sandbox**，localStorage / Web Audio / 文件选择等能力完整）。
- 懒加载：节点随清单建好，iframe **首次显示才设 src**；页头 ↻ 可重载。
- 打开入口：左栏「扩展」页该行的「打开」按钮；或菜单命令里调 `ctx.host.openView('main')`。
- 停用扩展即摘除页面；删除扩展目录 = 卸载。

## 扩展数据持久化（工具型扩展必备）

浏览器 localStorage 绑 origin（端口 / 浏览器 / 清站点数据都会丢）。核心提供通用落盘接口：

| 接口 | 说明 |
| --- | --- |
| `GET /api/ext-data?id=<id>` | 返回 `{exists, data}`；data 为键值对象（值均为字符串，与 localStorage 同形） |
| `POST /api/ext-data` | body `{id, data}`，写入 `config/ext-data/<id>.json`（上限 4MB） |

落盘位置与工作区无关，node 版与 studio.exe 共用同一份；`config/ext-data/` 已 gitignore。

应用侧零改动的接法：把 `solfachord/app/bridge.js` 拷进自己的页面目录，在应用脚本**之前**引入
（`<script src="bridge.js"></script>` 放在 head）。它在 studio 内同步预载磁盘数据并接管 `window.localStorage`，
写回防抖 400ms、页面隐藏/关闭时 keepalive 补发；页面 URL 带 `?ns=<键前缀>` 时，首次会把浏览器里同前缀的旧数据迁移过来。
直接双击 html（`file://`）单独运行时，桥不生效，应用照常用浏览器 localStorage。

## 本地素材包（可选，不进仓库 / 不进发布包）

装饰图、卡图这类「本机自备、不宜再分发」的素材，放 `config/ext-art/<扩展id>/<键名>.jpg`
（也支持 png / webp / gif / svg / bmp / ico；整个目录已 gitignore）。

- 页面内用 `/ext-art/<扩展id>/<键名>.jpg` 加载（Node 版与 studio.exe 同一目录）；只放行图片扩展名，拒隐藏段与越界。
- 素材未安装时返回 404，应用侧应自行兜底（例如 `img.onerror` 换自绘占位图），保证功能不受影响。
- 参考实现：`solfachord/app/index.html` 的 `ART_BASE` / `artFallback`（单独双击打开时改读同目录 `art/`）。

## 其他宿主能力（ctx）

- `ctx.host.panel()` —— 本扩展专属面板（`<div data-ext-panel="<id>" hidden>`，插入主区 `#editor-body`；宿主在标签切换时管显隐，扩展只负责填内容）。
- `ctx.host.rerenderTabs()` / `ctx.host.refreshTree(b)` / `ctx.host.refreshGit()` —— 触发宿主刷新。
- `ctx.host.openClaim(payload)` —— 让宿主走一遍扩展认领链（新建文件后直接进对应视图用）。
- `ctx.host.openView(viewId)` —— 打开本扩展 `contributes.views` 声明的工具页面（缺省 `'main'`）。
- `ctx.host.setActiveDir(path)` / `ctx.activeDirForCreate()` —— 新建文件的落点目录。
- `ctx.api(route, opts)` —— 与核心同一 HTTP API（带 X-Studio 头），二进制读写/保存/缓存走它。

## 约定

- 样式全部加扩展前缀（`.demo-xxx`），不得污染全局类名；
- 面板内容放 `ctx.host.panel()` 内，不要自建 `position:absolute` 的游离节点；
- 不引第三方构建链：原生 ES Module 直出，改文件刷新页面即生效（宿主 build 指纹只覆盖核心三件套）。
