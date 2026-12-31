/* _template · web-studio 扩展最小骨架（复制本目录为 extensions/<你的扩展 id>/） */

export function activate(ctx) {
  /* ctx 结构（完整契约见 extensions/_template/README.md）：
   *   ctx.id / ctx.manifest
   *   ctx.api(route, opts?)           —— 与宿主前端同一 HTTP 通道（自动带 X-Studio 头）
   *   ctx.ui.{toast,log,prompt,confirm}
   *   ctx.tabs.{find,active,openFolder}
   *   ctx.host.panel()                —— 本扩展专属面板容器（插入主区，宿主管显隐）
   *   ctx.host.registerViewer({ kind, label, canOpen, open, render, save?, reload?, status? })
   *   ctx.host.registerCommand(name, fn)
   *   ctx.host.registerCtxFile(fn)
   */

  ctx.host.registerViewer({
    kind: 'demo',
    label: '示例视图',
    canOpen: (payload) => false,          // 声明认领的打开类型（payload.type，见 README）
    open: async (payload) => null,        // 返回标签对象，或 null 交回核心
    render: (tab) => {},                 // tab.ext.id === ctx.id 时由宿主调用
  });

  ctx.host.registerCommand('demo.hello', () => ctx.ui.toast('来自扩展 ' + ctx.id + ' 的问候'));
  ctx.host.registerCtxFile(() => []);
}
