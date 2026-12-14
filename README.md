# web-studio

VS Code 风格的本地代码工作台：
零依赖的 Node.js 单文件服务 + 原生单页前端（无框架、无构建），在浏览器里完成文件管理、代码编辑、运行调试、终端、文档渲染与 LLM 分支对话；
把一份 `manifest.json`（`kind: training-demo`）放进课程文件夹并设为工作区，还会自动切换成「讲义 + 代码 + 沙盒」三联布局的
培训工作台。

## 功能总览

| 模块 | 能力 |
| ---- | ---- |
| 界面布局 | 活动栏 / 左侧栏 / 编辑器 / 右侧栏 / 底部面板 / 状态栏；分隔条可拖拽（双击还原），页面可用 ⋯ 菜单在各区域间搬迁，另有两套布局预设（查看菜单） |
| 文件与工作区 | 文件树、新建 / 重命名 / 删除（进 Windows 回收站）、拖拽移动；多工作区切换，任意本机文件夹均可设为工作区；打开的标签与浏览位置按工作区各自记忆（localStorage） |
| 编辑器 | 多标签、行号、未保存圆点；Ctrl+S 保存、Ctrl+K S 全部保存、Ctrl+W 关闭；超大文本只读分页浏览（页码 / 偏移跳转，支持十六进制） |
| 搜索 | 按文件名搜索当前工作区 |
| 运行和调试 | 服务启动时按 PATH 自动扫描本机运行环境（持久化于 `config/runtime.yml`，可随时重扫）；Ctrl+F5 运行当前文件，调试控制台回显 stdout / stderr / 退出码 / 耗时 |
| 终端 | cmd / powershell 持久会话，刷新页面自动找回；GBK / UTF-8 智能解码，中文命令与中文输出均正常显示；会话上限 6 个 |
| 渲染视图 | `.md` / `.html` 文件按浏览器页面效果渲染（iframe 沙箱） |
| LLM 分支对话 | OpenAI 兼容端点（默认本机 Ollama，可换云端 / 中转并填 Key）；会话树纵向画出全部分支，任意节点可分叉（⑂）；右侧对话视图按 Markdown 完整渲染回答 |
| 培训演示项目 | 详见下节 |

## 培训演示项目（training-demo）

自带「网页讲义 + 示例代码库 + 沙盒运行环境」的课程，只要在工作区根目录放一份
规范的 `manifest.json`（`kind: "training-demo"`，登记章节、代码库与沙盒配置），
web-studio 载入该工作区时即自动进入培训模式：

- **左栏**：课程章节列表 + 代码库目录树
- **主区**：章节关联代码（可直接编辑，Ctrl+S 保存后可运行）
- **右栏**：讲义 `.html` / `.md` 按浏览器效果渲染，页内链接可点击跳转，并与左栏章节高亮联动
- **底部**：沙盒目录树 + 沙盒执行 shell；一键「启动沙盒运行环境」、一键「运行本章代码」

课程内容独立成项目，不随本仓库分发；manifest 规范对任意同类课程通用，
后续新增课程无需改动 web-studio 本身。
字段规范与三步创建流程见 **[TRAINING.md](TRAINING.md)**。
非培训工作区（无 manifest 或 kind 不符）不受任何影响。

## 快速开始

要求：Node.js（无 npm 依赖，无需安装任何包）。

```bat
start.cmd    :: 双击启动：拉起服务并自动打开浏览器
stop.cmd     :: 停止本地服务
```

或手动运行 `node server.mjs`。

- 默认地址：http://127.0.0.1:14999/
- 端口可用环境变量 `STUDIO_PORT` 修改

## 配置（config/）

| 文件 | 用途 | 来源 |
| ---- | ---- | ---- |
| `runtime.yml` | 本机运行环境清单 | 服务启动时按 PATH 扫描生成（模板：`runtime.yml.template`；已 gitignore） |
| `workspace.yml` | 工作区列表与当前工作区 | 前端工作区栏切换 / 增删时写入（模板：`workspace.yml.template`；已 gitignore） |
| `keyshortcut.yml` | 快捷键列表（帮助菜单展示，可改描述） | 服务首次启动时生成，兼作速查文档 |
| `llm.yml` | LLM 端点 / 模型 / 密钥 | 「会话」视图 ⚙ 弹窗保存 |
| `gbk-table.json` | 终端 Unicode→GBK 码表（向 cmd / powershell 写入中文命令） | 随仓库提供 |
| `sessions/` | LLM 会话数据与终端会话恢复 | 运行时生成 |

注意：`sessions/` 为运行时数据，建议加入 `.gitignore`；
`llm.yml` 若填入真实 API Key，同样不应提交。

## 安全边界

- 服务只监听 `127.0.0.1`，不对外网暴露；
- 所有文件操作限定在当前工作区内，路径越界一律拒绝；
- `/api` 请求必须携带 `X-Studio: 1` 头，跨站请求无法伪造；
- 保存与新建限制文本类扩展名，禁止直接写二进制；
- 删除走 Windows 回收站（`Microsoft.VisualBasic SendToRecycleBin`），不直接抹盘。

## 目录结构

```
web-studio/
├─ server.mjs             # 零依赖 Node 服务：静态托管 + 文件 / 终端 / 运行 / LLM API
├─ public/                # 原生单页前端（HTML / CSS / JS，无框架、无构建）
├─ workspace/             # 默认工作区（示例代码与欢迎页）
├─ config/                # 配置与运行时数据（见上表）
├─ start.cmd / stop.cmd   # 启停脚本
├─ TRAINING.md            # 培训演示项目 manifest.json 规范
└─ LICENSE                # AGPL-3.0
```

## 许可证

GNU Affero General Public License v3.0（AGPL-3.0），详见 [LICENSE](LICENSE)。

> AI生成
