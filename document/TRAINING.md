# web-studio · 培训演示项目（training-demo）

像《XXXX开发入门》这样自带「网页文库 + 演示代码库 + 沙盒运行环境」的课程，可以直接作为web-studio 的工作区打开：
只要工作区根目录放一个 `manifest.json` 且 `kind` 为`training-demo`，web-studio 载入该工作区时即自动进入培训模式，按讲义 + 代码 + 沙盒三联布局渲染。

## 培训模式布局

| 区域 | 内容 | 行为 |
| ---- | ---- | ---- |
| 左侧栏 | 课程章节视图 | 章节 + 代码库列表；点击章节 → 右栏渲染讲义、主区载入代码；章节行 ▶ 直接在沙盒运行本章代码 |
| 主区域 | 沙盒代码编辑视图 | 打开章节关联代码（或从代码库 / 沙盒目录树点击文件），Ctrl+S 保存后可直接运行 |
| 右侧栏 | 渲染视图 | 网页文库：章节讲义 `.html` / `.md` 按浏览器效果渲染；**页面内链接可点击跳转**（上一站/下一站/小节锚点），自动联动左栏章节高亮与浏览记忆，编辑器标签页不受打扰 |
| 底部面板 | 沙盒标签 | 左：沙盒目录树；右：沙盒执行 shell（工作目录 = `sandbox.dir`）；「▶ 启动沙盒运行环境」一键执行启动命令，「▶ 运行本章代码」一键跑当前章节 |

非培训工作区（无 manifest 或 kind 不符）不受影响，一切照旧；切换工作区时培训界面自动增减，
浏览位置（当前章节、打开文件、渲染页）按工作区各自记忆。

## manifest.json 字段规范

```jsonc
{
  "kind": "training-demo",        // 必填：标记为培训演示项目
  "name": "课程名",                // 左栏标题 + 活动栏提示
  "version": "1.0",
  "description": "一句话概要",      // 左栏课程名下方展示
  "entry": "index.html",           // （可选）课程首页
  "chapters": [                    // 章节列表（有序）
    {
      "id": "hash",                // 章节唯一 id（用于记忆浏览位置）
      "title": "第 1 站 · 哈希",     // 左栏显示名
      "page": "hash.html",         // 讲义页（渲染视图打开）；缺省则只打开代码
      "code": "bootcamp/node/hash.js", // 沙盒代码（主区编辑）；缺省则只打开讲义
      "runtime": "node",           // （可选）本章专用运行器，覆盖 sandbox.runtime
      "run": "node hash.js"        // （可选）本章自定义运行命令，覆盖自动推断
    }
  ],
  "library": ["bootcamp/node", "bootcamp/ruby"], // 代码库目录列表（左栏下半区渲染成树）
  "sandbox": {
    "label": "Node.js 实验沙盒",    // 沙盒面板状态栏显示
    "dir": "bootcamp/node",        // 沙盒目录：左树数据源 + 沙盒 shell 工作目录
    "runtime": "node",             // 章节运行命令的解释器（node/python/ruby/lua/perl/php/go）
    "shell": "cmd",                // 沙盒 shell 类型：cmd | powershell
    "start": "node tinychain.js demo", // 「启动沙盒运行环境」按钮执行的命令
    "entry": "tinychain.js"        // （可选）未定义 start 时的兜底入口：runtime + entry
  }
}
```

说明：
- 章节运行命令自动推断为 `runtime + 代码相对沙盒目录的路径`；代码不在 `sandbox.dir` 内或扩展名
  与运行器不匹配（如 node 遇 `.sol`）时不显示 ▶ 按钮，避免用错误解释器硬跑。
- `manifest.json` 限 256KB；解析失败或 kind 不符时按普通工作区处理，前端有日志提示。

## 创建一个新的培训演示项目（三步）

1. 建项目文件夹：网页讲义（`.html` / `.md`）与沙盒代码目录（如 `sandbox/`）放进去；
2. 写 `manifest.json`：登记 `chapters`（page ↔ code 一一对应）、`library`、`sandbox`；
3. 在 web-studio 左栏「＋ 工作区」把该文件夹设为工作区 —— 载入即进入培训模式。

## 实例

`XXX开发入门/manifest.json`：12 站讲义 + 4 门语言代码库（node/ruby/rust/solidity），
沙盒为 `bootcamp/node`，启动命令 `node tinychain.js demo`（微型链完整演示：发行 → 转账 →
挖矿 → 篡改检测）。载入该工作区即可体验完整培训模式。

## 服务端接口（config 同级，前端自动调用）

- `GET /api/manifest` —— 读当前工作区根 `manifest.json`，非培训项目返回 `manifest: null`
- `GET /api/tree?path=<子目录>` —— 只扫工作区内某子目录（沙盒树 / 代码库树用）
- `POST /api/term {action:"start", cwd:"<子目录>", origin:"sandbox"}` —— 在工作区子目录上启动持久 shell；
  `origin` 区分主终端（term）与培训沙盒（sandbox），刷新页面后前端按 origin + 工作目录找回复用、
  切换工作区时立即关闭旧沙盒会话（不留泄漏）；沙盒启动失败自动进入 15 秒退避，不刷屏重试。
  会话上限 6 个，沙盒与主终端共享。
