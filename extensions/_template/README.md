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

## 其他宿主能力（ctx）

- `ctx.host.panel()` —— 本扩展专属面板（`<div data-ext-panel="<id>" hidden>`，插入主区 `#editor-body`；宿主在标签切换时管显隐，扩展只负责填内容）。
- `ctx.host.rerenderTabs()` / `ctx.host.refreshTree(b)` / `ctx.host.refreshGit()` —— 触发宿主刷新。
- `ctx.host.openClaim(payload)` —— 让宿主走一遍扩展认领链（新建文件后直接进对应视图用）。
- `ctx.host.setActiveDir(path)` / `ctx.activeDirForCreate()` —— 新建文件的落点目录。
- `ctx.api(route, opts)` —— 与核心同一 HTTP API（带 X-Studio 头），二进制读写/保存/缓存走它。

## 约定

- 样式全部加扩展前缀（`.demo-xxx`），不得污染全局类名；
- 面板内容放 `ctx.host.panel()` 内，不要自建 `position:absolute` 的游离节点；
- 不引第三方构建链：原生 ES Module 直出，改文件刷新页面即生效（宿主 build 指纹只覆盖核心三件套）。
