# drawio/ 目录溯源（Provenance & Source Offer）

本目录是 **draw.io webapp 的未修改副本**，用于 web-studio 内置矢量画板。
依据 GPL-3.0 分发，随附 [LICENSE](LICENSE)（GPL-3.0 全文）；再分发本目录时本文件与 LICENSE 必须随附。

## 来源

- 上游发行物：draw.io Desktop（Windows 安装版）**33.0.9**
- 提取路径：安装包 `resources/app.asar` → `drawio/src/main/webapp/`（共约 2900 文件）
- 提取方式：本地脚本解析 asar 归档逐文件原样解出，**无任何增删改**；
  未对 JS / CSS / HTML / 资源做压缩、注入或二次打包。

## 上游源码（对应源码获取途径）

- webapp：https://github.com/jgraph/drawio （`dev` 分支 `src/main/webapp/`）
- 桌面发行（本次提取的来源渠道）：https://github.com/jgraph/drawio-desktop
- 本目录中的 JS 文件即其源码形态（未修改副本）。

## 校验与重建

- 官方安装包：https://github.com/jgraph/drawio-desktop/releases （选 v33.0.9 Windows 版）
- 校验方式：将本目录与上游客体中 `src/main/webapp` 逐文件比对（字节一致即为未修改副本）。
- 若需更新版本：用新版安装包同路径整体替换本目录，并同步更新本文件中的版本号；
  任何对 drawio/ 之内的改动都会使"未修改声明"失效，届时需按 GPL-3.0 一并提供该修改的源码。

## 边界约束

- web-studio 通过 `/ext/svg-board/webapp/` 路由将本目录作为静态资源托管，画板经同源 iframe 与
  postMessage 协议桥接（`extensions/svg-board/main.js` 中 drawio 桥），桥接代码属于 web-studio 侧，
  不在本目录内；修改 web-studio 桥接层不构成对 draw.io 的修改。
