/* elfnote · 精灵记帧视频记忆切片器（单文件应用原样内嵌，作为可停靠工具页面运行）
 *
 * 页面本体：app/index.html（来自 dfd/projects/elfnote，零构建、离线可用）
 * 存储：app/bridge.js 在应用脚本前接管 localStorage → config/ext-data/elfnote.json
 * 本入口只负责菜单命令；页面节点与停靠由宿主按 manifest.contributes.views 布置。 */

export function activate(ctx) {
  ctx.host.registerCommand('elfnote.open', () => ctx.host.openView('main'));
}