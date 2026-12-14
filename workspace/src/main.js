// web-studio 示例：一个可以直接运行的 Node 脚本
// 打开后点「运行和调试」→ ▶ 运行文件（Ctrl+F5），输出进底部调试控制台。

function sum(nums) {
  return nums.reduce((a, b) => a + b, 0);
}

function fib(n) {
  if (n <= 1) return n;
  let a = 0, b = 1;
  for (let i = 2; i <= n; i++) [a, b] = [b, a + b];
  return b;
}

console.log('sum([1..10]) =', sum([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
console.log('fib(20) =', fib(20));
console.log('运行环境清单见 config/runtime.yml');
