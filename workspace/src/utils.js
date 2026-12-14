// 工具函数：被 main.js 复制的普通脚本（保持零依赖、可直接 node 运行）

function greet(name) {
  return `你好，${name}！来自 web-studio 工作区。`;
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

console.log(greet('开发者'));
console.log('1024 字节 =', formatBytes(1024));
