# 第三方组件许可声明（Third-Party Notices）

本文件汇总 web-studio 及其分发物（含 `studio.exe`）中所有第三方成分的许可与声明义务，
依据各组件许可证要求随包分发。修改本仓库或再分发时请保持本文件及所列各 LICENSE 随附。

## 1. 本仓库自身代码

- `server.mjs`、`public/`、`studio-rs/`、`start.cmd` / `stop.cmd`、`workspace/` 示例内容
- 许可证：**AGPL-3.0-or-later**，全文见仓库根 [LICENSE](LICENSE)。
- 前端为原生单页实现（无框架、无构建），未内嵌任何第三方前端库；
  CSS 中的 `Cascadia Code` / `Consolas` 等为系统字体名引用（按系统回退），不随包分发字体文件。

## 2. draw.io 画板（extensions/svg-board/webapp/ 目录；0.1.x 时代曾位于根目录 drawio/）

- 来源：draw.io Desktop（Windows）33.0.9 安装包内 `resources/app.asar` 中的 `src/main/webapp`，
  原样提取、**未做任何修改**。溯源信息见 [extensions/svg-board/webapp/PROVENANCE.md](extensions/svg-board/webapp/PROVENANCE.md)。
- 版权：© 2005–2025 JGraph Ltd（draw.io）。
- 许可证：**GPL-3.0**，全文随附于 [extensions/svg-board/webapp/LICENSE](extensions/svg-board/webapp/LICENSE)，原样分发。
- 对应源码：上游仓库 https://github.com/jgraph/drawio （`dev` 分支 `src/main/webapp`）与
  https://github.com/jgraph/drawio-desktop ；本仓库 `extensions/svg-board/webapp/` 目录即该版本未修改副本（JS 即源码形态）。

### 2.1 libavoid-js（extensions/svg-board/webapp/js/libavoid-js/）

- 许可证：**LGPL-2.1**，全文随附于 [extensions/svg-board/webapp/js/libavoid-js/LICENSE](extensions/svg-board/webapp/js/libavoid-js/LICENSE)，原样分发。

### 2.2 图表模板（extensions/svg-board/webapp/templates/）

- 许可证：**CC-BY-4.0**，全文随附于 [extensions/svg-board/webapp/templates/LICENSE](extensions/svg-board/webapp/templates/LICENSE)。
- 署名：模板内容 © draw.io / JGraph，依据 CC-BY 4.0 分发时须保留署名与许可链接。

### 2.3 图形库图标与贴图（extensions/svg-board/webapp/stencils/ 、extensions/svg-board/webapp/img/）

随附许可除 GPL-3.0 外，附加以下限制条款（原文照录，来自
[extensions/svg-board/webapp/stencils/LICENSE](extensions/svg-board/webapp/stencils/LICENSE) 与 [extensions/svg-board/webapp/img/LICENSE](extensions/svg-board/webapp/img/LICENSE)）：

> The icon sets and stencil libraries included in this software, and any derivatives thereof
> (including conversions to other formats, traced reproductions, substantially similar visual
> representations, or AI-generated images created using these icons as reference or training
> input), may not be used as software assets in, distributed for use with, or incorporated into
> Atlassian products or products distributed through the Atlassian marketplace or plugin
> ecosystem, without explicit written permission.
>
> This restriction does not apply to end-user diagram output (such as exported images or
> documents) created using this software.

即：图形库图标及其衍生（含格式转换、描摹、AI 训练产物）**不得作为软件资产用于 Atlassian
产品或 Atlassian 市场生态**；用户用画板导出的图表成果不受此限制。

### 2.4 内嵌字体（extensions/svg-board/webapp/styles/fonts/ArchitectsDaughter-Regular.ttf）

- 字体：Architects Daughter，by Impallari Type / The Coders Foundry（draw.io 上游为离线运行而内嵌）。
- 许可证：**SIL Open Font License 1.1**，许可证全文：
  https://scripts.sil.org/OFL （OFL 条款 1 允许以 URI 随附，本声明即满足）。
- Reserved Font Name："Architects Daughter"。再分发保持ORIGINAL NAME，不得以 Reserved Font Name 单独售卖。

## 3. studio-rs / studio.exe 的 Rust 依赖

`studio.exe` 由本仓库源码构建（`studio-rs/`，版本由 `Cargo.lock` 锁定），静态链接以下
crates.io 组件（双授权者任选其一遵循，全文见各 crate 在 crates.io 的 License 页）：

| crate | 许可证（以 crates.io 登记为准） |
| ----- | ----- |
| axum | MIT |
| tokio | MIT |
| serde / serde_json | MIT 或 Apache-2.0 |
| encoding_rs | Apache-2.0 或 MIT |
| reqwest | MIT 或 Apache-2.0 |
| png | MIT 或 Apache-2.0 |
| windows-sys | MIT 或 Apache-2.0 |
| winres（构建依赖） | MIT |

各组件对应源码均可在 https://crates.io 按上述名称及 `Cargo.lock` 锁定版本获取；
再分发 `studio.exe` 时，本仓库即为"对应源码"的完整提供方式（含构建说明）。

## 4. 再分发核对清单

再分发本软件（源码、目录副本或 `studio.exe`）时，最低限度需满足：

1. 随附根 [LICENSE](LICENSE)（AGPL-3.0）与 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；
2. 保持 `extensions/svg-board/webapp/` 内五份 LICENSE 文件原样随附，不得移除上游版权与署名；
3. 提供对应源码的获取途径（指向本仓库或逐出上游仓库均可，GPL §6 / LGPL §4）；
4. 不得对下游接收者附加 GPL / AGPL / LGPL / OFL / CC-BY 授权范围之外的限制；
5. 注意 2.3 节 Atlassian 限制条款：`extensions/svg-board/webapp/stencils/` 、`extensions/svg-board/webapp/img/` 图标及其衍生
   不得用于 Atlassian 产品或其市场生态；
6. 用户使用本软件产出的文件（图表、导出图、代码等）不属于软件衍生品，不受上述授权约束。
