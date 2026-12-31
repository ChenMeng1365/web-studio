# web-studio

VS Code 风格的本地代码工作台：
零依赖的 Node.js 单文件服务 + 原生单页前端（无框架、无构建），在浏览器里完成文件管理、代码编辑、运行调试、终端、文档渲染与 LLM 分支对话；
把一份 `manifest.json`（`kind: training-demo`）放进课程文件夹并设为工作区，还会自动切换成「讲义 + 代码 + 沙盒」三联布局的
培训工作台。

## 功能总览

| 模块 | 能力 |
| ---- | ---- |
| 界面布局 | 活动栏 / 左侧栏 / 编辑器 / 右侧栏 / 底部面板 / 状态栏；分隔条可拖拽（双击还原），页面可用 ⋯ 菜单在各区域间搬迁，另有两套布局预设（查看菜单） |
| 文件与工作区 | 文件树懒加载（先加载根目录，展开再逐层拉取，超大项目不一次性载入）、新建 / 重命名 / 删除（进 Windows 回收站）、拖拽移动；多工作区切换，任意本机文件夹均可设为工作区；「打开文件…」（Ctrl+O）可直接打开单个文件——工作区外的文件以独立标签打开，保存直接写回原文件；从资源管理器拖文件进窗口直接打开（工作区内核对后打开原文件，工作区外经浏览器文件句柄保存写回；二进制 / 未知文件交 hex-viewer 扩展按 HEX 分页展示（未装扩展时占位提示），大文本本地流式分页，均只读）；打开的标签与浏览位置按工作区各自记忆（localStorage） |
| 编辑器 | 多标签、行号、未保存圆点；按文件类型语法高亮（JS / TS / Python / Ruby / Rust / Go / Java / C / C++ / Erlang / Lua / Markdown / HTML / CSS / JSON / YAML / TOML / INI / Shell / SQL 等）；Ctrl+S 保存、Ctrl+K S 全部保存、Ctrl+W 关闭；超大文本流式只读分页（每页 4096 字符，页码 / 偏移跳转）；二进制 / 未知文件在未装 hex-viewer 扩展时以占位卡片提示（装扩展后按 HEX 分页，见「扩展系统」） |
| 扩展系统 | 0.2.0 起按需功能从主程序剥离到 `extensions/`：左栏活动栏「扩展」页查看与启停（发现 / 已启用·待触发 / 已激活三层状态徽标，「帮助 → 扩展管理…」跳同一页）；目录即安装（删目录即卸载）、`config/extensions.yml` 持久化启停；Node 版与 studio.exe 扫同目录、读同清单，用户视角两版一致；扩展前端代码懒加载（打开对应文件 / 命中菜单时才 import），未启用/缺位时核心回落（SVG 按纯文本编辑、二进制显示占位卡片），主程序功能不受影响；除「文件认领型」外还支持「工具型扩展」：`contributes.views` 声明一个可停靠页面（同源 iframe 直载完整小应用，默认在主渲染区，可用页头 ⋯ 移到左/右/底部并拖分隔条调大小），其状态经 `/api/ext-data` 落盘 `config/ext-data/<id>.json`，跨端口 / 跨浏览器 / 跨工作区不丢 |
| 内置扩展 | `svg-board`：打开 .svg / .drawio 进入 draw.io 画板编辑（/ext/svg-board/webapp/ 静态托管，离线可用；保存为标准 SVG，内嵌模型可再编辑；附带「新建矢量图」菜单与右键项）；`hex-viewer`：二进制 / 未知文件 HEX 只读分页（每页 4096 字节，行号区显示字节地址，支持 0x 寻址跳转；拖放本地二进制同样处理）；`solfachord`：音服和弦音乐工作台（播放与频谱 / 波形切片 / 17 键钢琴 / 钢琴卷帘编排 / 唱名和弦速查）；`elfnote`：精灵记帧视频记忆切片器（按「文件名+大小」续播、A-B 切片循环）——后两者为工具型扩展，单文件应用原样内嵌于 `app/`，「查看」菜单或扩展页「打开」即可用 |
| 搜索 | 按文件名搜索当前工作区（服务端全工作区检索）；Ctrl+F 查找 / Ctrl+H 替换当前文件（左栏搜索面板，逐个定位 / 替换 / 全部替换，再按快捷键返回原面板） |
| 源代码管理（Git） | 自动识别工作区 Git 仓库（分支 / 远程 / 提交者 / HEAD；工作区为仓库子目录时自动换算路径）；左栏「源代码管理」列出变更（新增绿 / 修改黄 / 删除红）与提交历史（懒加载，点击提交展开变更文件）；目录树按 Git 记录着色，删除文件红色 + 删除线；编辑器行号旁标记行级差异（＋增绿 / ~改黄 / −删红），点击弹「原版本 / 新版本」对比（双按钮切换）；删除文件可打开 HEAD 基线只读视图。均为只读，依赖本机 git 命令 |
| 截图 | Ctrl+F1 全局热键（服务在线期间，start.cmd 启动即可用）：Snipaste 式冻结全屏 → 拖框选区 → 确认态工具面板「方框 / 圆角框 / 圆框 / 直线 / 虚线 / 波浪线 / 单向·双向箭头 / 打码 / 文本 / 符号」（撤销 / 清空，Ctrl+Z 撤销），颜色 / 线宽 / 打码块大小 / 字号可调，文本支持中文输入法与任意 Unicode 字符 → 操作条「另存为… / 复制到剪贴板 / 取消」（Enter=复制，S=另存）；标注随截图一并保存，缓存位图始终写 `.temp/screencut/last.bmp`，行为可按 `config/screencut.yml` 调整；exe 内置，node 版自动拉起 `studio.exe --snip` 截图助手 |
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
字段规范与三步创建流程见 **[document/TRAINING.md](document/TRAINING.md)**。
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

### 桌面版 studio.exe（Rust 单文件）

`studio-rs/` 是本项目的 Rust 版：`cargo build --release` 产出单文件 `studio.exe`（约 2.9 MB，无需 Node），
前端资源在编译时直接内嵌自 `public/`，无需另行同步。exe 不进 git 仓库，随 Release 附件分发；
下载后放到 web-studio 根目录即可与 node 版共用同一份 `workspace/` 与 `config/`
（node 版的 Ctrl+F1 截图同样依赖根目录下的 `studio.exe` 作为截图助手）。

- 双击启动：检测 14999 已有服务则直接开窗复用，否则自起内嵌服务；窗口默认最大化全屏
- **单实例 + 双击文件打开**：已开 studio 窗口时再次双击文件，不再弹新窗口——文件送入当前窗口
  直接打开并置前原窗口；没有活跃窗口时才开新窗。系统里把文件「打开方式 → studio.exe」后，
  双击任意该类文件即可在 studio 中打开——无论是否在当前工作区下（工作区内 → 与文件树联动；
  工作区外 → 独立单文件标签，Ctrl+S 直接写回原文件；文本按 UTF-8 / UTF-16 / GBK / Latin-1
  自动识别，二进制由 hex-viewer 扩展按 HEX 只读展示（未启用时为占位提示）
- 窗口支持直接拖入文件打开（见功能总览「文件与工作区」）
- 命令行：`studio.exe [文件…] [--port N] [--no-window] [--stop] [--snip]`（`--snip` 为截图助手模式，node 版自动拉起）
- 实现机制：exe 与界面通过 `/api/heartbeat`（5s 心跳判定窗口在线）+ `/api/open-queue`
  （待打开文件队列）协作，node 版与 Rust 版服务均支持

## 配置（config/）

| 文件 | 用途 | 来源 |
| ---- | ---- | ---- |
| `runtime.yml` | 本机运行环境清单 | 服务启动时按 PATH 扫描生成；缺失时自动生成（模板：`runtime.template.yml`） |
| `workspace.yml` | 工作区列表与当前工作区 | 前端工作区栏切换 / 增删时写入；缺失时自动生成（模板：`workspace.template.yml`） |
| `llm.yml` | LLM 端点 / 模型 / 密钥 | 「会话」视图 ⚙ 弹窗保存；缺失时自动生成（模板：`llm.template.yml`） |
| `screencut.yml` | 截图开关 / 热键 / 缓存路径等 | 缺失时自动生成，手改即时生效（模板：`screencut.template.yml`） |
| `extensions.yml` | 扩展启停清单 | 「帮助 → 扩展管理」读写；缺失条目默认启用（模板：`extensions.template.yml`） |
| `keyshortcut.yml` | 快捷键列表（帮助菜单展示，可改描述） | 服务首次启动时生成；速查参考见随仓库追踪的 `keyshortcut.template.yml` |
| `gbk-table.json` | 终端 Unicode→GBK 码表（向 cmd / powershell 写入中文命令） | 随仓库提供 |
| `sessions/` | LLM 会话数据与终端会话恢复 | 运行时生成 |
| `ext-data/` | 工具型扩展的持久化状态（每扩展一份 JSON） | 扩展页面经 `/api/ext-data` 读写；可直接备份 / 拷走 |

本机配置（`runtime.yml` / `workspace.yml` / `llm.yml` / `screencut.yml` / `extensions.yml` / `keyshortcut.yml` / `sessions/` / `ext-data/` / `studio.log`）
均已在 `.gitignore` 中忽略，不随仓库提交；仓库只跟踪对应的 `*.template.yml` 模板，
因此 `llm.yml` 中填入的真实 API Key 不会被提交。

## 本地素材包（卡图等，不随仓库与发布包分发）

工具型扩展可用「本地自备素材」渲染装饰图，素材不进仓库、不进发布包：

- 位置：`config/ext-art/<扩展id>/<键名>.jpg`（也支持 png / webp / gif / svg / bmp / ico），整个目录已 gitignore；
- 访问：应用页面内用 `/ext-art/<扩展id>/<键名>.jpg`（Node 版与 studio.exe 同一目录、同一口径）；
- 缺图兜底：素材未安装时接口返回 404，应用侧换成自绘占位图并在 title 标注「卡图包未安装」，功能不受影响；
- 单独双击应用 html（`file://`）打开时，改读同目录 `art/<键名>.jpg`，同样缺图兜底。

`solfachord` 键名：`do re mi fa sol la si doo boss`；`elfnote` 键名：`JunePride PowerPatron Lucina Strelitzia Regina Tinia Fortuna`。

素材版权自行负责：两个应用的主题卡图取自 Konami《游戏王》官方卡片切图，只适合本机个人欣赏使用。
Konami 现行《遊戯王カードゲーム 動画投稿ガイドライン》仅开放游玩视频/截图与指定 logo，未开放卡图素材再分发，
因此本仓库不含任何卡图文件，公开发布时也不要把 `config/ext-art/` 打进包里。
权益依据、私自补图步骤与自查命令见 [config/ext-art/README.md](config/ext-art/README.md)
（该说明随仓库追踪，图片子目录不追踪）。

## 安全边界

- 服务只监听 `127.0.0.1`，不对外网暴露；
- 文件树、新建 / 重命名 / 删除等操作限定在当前工作区内，路径越界一律拒绝；
- 「打开文件…」（Ctrl+O）选中的工作区外文件，仅允许读取 / 保存该文件自身（请求附带 abs 标志），不能借此新建、重命名或删除外部文件；双击文件打开（studio.exe 命令行）走同样的通道与约束；
- `/api` 请求必须携带 `X-Studio: 1` 头，跨站请求无法伪造；
- `/ext/` 与 `/ext-art/` 静态托管拒隐藏段与路径越界，`/ext-art/` 另只放行图片扩展名；
- 保存与新建限制文本类扩展名，禁止直接写二进制；
- 删除走 Windows 回收站（`Microsoft.VisualBasic SendToRecycleBin`），不直接抹盘。

## 目录结构

```
web-studio/
├─ server.mjs             # 零依赖 Node 服务：静态托管 + 文件 / 终端 / 运行 / LLM API + 扩展加载
├─ public/                # 原生单页前端（HTML / CSS / JS，无框架、无构建；Rust 版编译时内嵌）
├─ extensions/            # 扩展目录（0.2.0 起，目录即安装 / 增删即装卸；随 git 追踪，发布包可按需裁剪）
│  ├─ _template/          # 扩展开发模板（manifest 字段 / 宿主契约，见其 README.md）
│  ├─ svg-board/          # 矢量画板扩展：main.js 入口 + style.css + webapp/（原 drawio/ 整体迁入）
│  ├─ hex-viewer/         # 二进制 HEX 只读分页扩展
│  ├─ solfachord/         # 工具型扩展：音服和弦音乐工作台（app/ 单文件应用 + 存储桥）
│  └─ elfnote/            # 工具型扩展：精灵记帧视频记忆切片器（同上）
├─ studio-rs/             # Rust 版 studio.exe 源码（cargo build --release；target/ 已 gitignore）
├─ workspace/             # 默认工作区（示例代码与欢迎页）
├─ config/                # 配置与运行时数据（见上表；仓库只跟踪 *.template.yml 模板）
├─ document/TRAINING.md   # 培训演示项目 manifest.json 规范
├─ start.cmd / stop.cmd   # 启停脚本
├─ LICENSE                # AGPL-3.0（本仓库自身代码）
└─ THIRD-PARTY-NOTICES.md # 第三方组件许可声明（draw.io 及子组件、字体、Rust 依赖）
```

## 许可证与第三方声明

- **本仓库自身代码**：AGPL-3.0-or-later，全文见 [LICENSE](LICENSE)。
- **内置 draw.io 画板**（现位于 `extensions/svg-board/webapp/`，0.1.x 时代为根目录 `drawio/`）：
  GPL-3.0，原样分发未修改，组件清单与义务见
  [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)，提取来源与对应源码途径见
  [extensions/svg-board/webapp/PROVENANCE.md](extensions/svg-board/webapp/PROVENANCE.md)。
- `studio.exe` 的 Rust 依赖（axum / tokio 等，Cargo.lock 锁定）：MIT 或 Apache-2.0，见第三方声明。

再分发（源码、目录副本或 `studio.exe`）最低限度：随附根 LICENSE 与 THIRD-PARTY-NOTICES.md、
保持 `extensions/svg-board/webapp/` 内五份 LICENSE 原样（不随包删除 drawio 内容时；若发布包裁剪掉
svg-board 扩展则无此义务）、提供对应源码途径（指向本仓库即可）、不新增下游限制；
图形库图标及其衍生不得用于 Atlassian 产品或其市场生态（详见第三方声明 2.3）；
用户用画板导出的图表成果不受任何授权约束。
