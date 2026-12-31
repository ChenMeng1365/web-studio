# 本地素材包说明 · 卡图权益与私自部署指引

> 本目录（`config/ext-art/`）存放**本机自备**的装饰素材。仓库与发布包**不含任何卡图文件**，
> 你拿到的包里这里应该是空的（只有本说明）。本文解释为什么不上图，以及如果你要在自己机器上
> 补图自用，应该怎么做、边界在哪里。
>
> 本文是一般性信息整理，**不构成法律意见**。条款以官方最新版本为准；涉及商业化或大规模分发，
> 请咨询知识产权律师或直接联系权利方授权窗口。

---

## 一、为什么发布包里没有卡图

`solfachord`（音服和弦）与 `elfnote`（精灵记帧）两个工具扩展的界面主题，取自 Konami《游戏王》
官方卡片插画（卡图）。这些图**不是本项目原创，也未获得任何授权**，因此：

- 卡图不进 git 仓库、不进 Release 附件、不进任何压缩包；
- 应用代码里不再内嵌 base64 图片，改为按路径加载本地素材；
- 素材缺失时应用自动换成自绘占位图（音符 / 符号），**全部功能照常可用**；
- 本目录整体被 `.gitignore` 忽略（仅本说明文件随仓库追踪）。

一句话：**工具本身可以分发，卡图不行。** 两者已经彻底解耦。

---

## 二、权利归属与依据

### 2.1 卡图版权归 Konami 体系

卡图属于**美术作品**。YGOPRODeck（社区卡查 / 卡图 API 站点）页脚的版权声明原文：

> The literal and graphical information presented on this site about Yu-Gi-Oh!, **including card
> images**, the attribute, level/rank and type symbols, and card text, is **copyright 4K Media Inc,
> a subsidiary of Konami Digital Entertainment, Inc.** This website is not produced by, endorsed by,
> supported by, or affiliated with 4k Media or Konami Digital Entertainment.

两个要点：

1. 卡图版权归 Konami 体系（4K Media 为其子公司）；
2. YGOPRODeck 自己声明**非官方、无关联**，所以它**没有资格把卡图授权给你**。
   从它那里拿到图，不等于拿到许可。

### 2.2 Konami 官方指南开放了什么、没开放什么

现行《遊戯王カードゲーム 動画投稿ガイドライン》（2026-01-26 制定，2026-02-05、2026-07-01 改訂）
是**视频投稿**指南，不是素材授权：

- **覆盖范围**：游戏游玩视频 / 截图，以及实物商品拍摄视频 / 截图（开盒、收藏介绍）。
- **对象**：个人，且**仅限居住在日本国内**的用户；法人或团体需另行提交利用申请。
- **可用素材**：只有官方指定的几个 **logo**（用于缩略图），并要求保持纵横比、完整显示、
  「プレー動画等以外には使用しないでください」（不得用于游玩视频等以外的用途）。
- **明文禁止抽取素材**（编辑加工条件之一）：

  > BGMやキャラクターの画像など、本ゲームに含まれる**一部の要素のみを抜き出さないこと**。
  > （禁止只抽取 BGM、角色图像等作品中的部分要素单独使用。）

- **其他禁止事项**：营利目的投稿（平台自身收益化除外）、用于其他商品 / 服务 / 企业的广告宣传、
  诽谤中伤与反社会活动、宗教政治目的、违反公序良俗、包含未公开的改造解析结果、
  让人误认存在委托或合作关系、无许可转载第三方素材。
- 违反时 Konami 可要求立即删除，并设有著作权侵害信息举报窗口。

**结论**：把卡图嵌进软件随包分发，既不在该指南允许的形态内，也正好撞上「禁止单独抽取角色图像」
那一条。日本以外的用户更谈不上适用该指南。**没有任何官方渠道开放卡图素材的再分发。**

### 2.3 站点条款 ≠ 版权许可

YGOPRODeck API 指南要求：

> **NOTE ON IMAGES: Do not continually hotlink images directly from this site. Please download and
> re-host the images yourself.** Failure to do so will result in an IP blacklist.

> Please only pull an image **once** and then store it locally.

限速为 **20 请求 / 秒**，超限封禁 1 小时。其卡组列表条款还有一句很关键：

> Providing attribution, linking back to YGOPRODeck or reducing request frequency
> **does not constitute permission**.

这些是**站点运营层面的技术要求与容忍边界**（防热链接、防抓取），**不是版权授权**。
「下载后自托管」被允许，指的是不要压它的服务器，不代表你可以把图再分发出去。
署名、回链、降低频率，都不构成许可。

### 2.4 中国法下的定位

- 卡图是《著作权法》第三条的**美术作品**，经《伯尔尼公约》在中国同样受保护。
- 把图转成 base64 写进代码、或复制成文件，属**复制**；放进公开仓库 / Release 供人下载，
  属**信息网络传播**；描改重绘可能触及**改编权**（第十条）。
- 第二十四条的**合理使用是封闭列举**。其中「为个人学习、研究或者欣赏，使用他人已经发表的作品」
  可以覆盖**本机自己装饰着用**；公开发布不属于任何一项。
- **非商业、免费、署名、写一句"仅作本地个人装饰使用，不作再分发"，都不能替代授权。**
  自我声明没有法律效力，一旦随包分发就与事实矛盾。

### 2.5 「只用一部分图」为什么不免责

两种理解都不成立：

| 理解 | 为什么不免责 |
| --- | --- |
| 只用十几张（数量少） | 侵权判断看是否使用了受保护的独创性表达，法律没有「低于 N 张就安全」的阈值；数量少通常只影响赔偿额，不影响定性 |
| 每张只抠局部（裁切角色） | 卡图的独创性核心就是角色形象与构图，抠出角色等于取了**最实质的部分**；裁切 / 缩放 / 改色属复制＋可能的改编，不产生新权利 |

美国 fair use 四要素中「使用的数量与实质性」也只是其中一项，还要看用途性质与对潜在授权市场的影响
——权利方本身就在经营卡图授权（周边、游戏、卡牌），免费复制照样挤占这个市场。

### 2.6 商标与不正当竞争

卡名、系列名、logo 另受**商标权**保护。纯文字说明主题来源（例如介绍「耀圣 / Elfnote」系列）
属描述性使用，风险较低；但把官方 logo 用作界面装饰、或让人误认与官方存在关联，风险明显上升
（Konami 指南也明文禁止「误认有委托或提携关系」）。

---

## 三、本机自用部署（私自补图）

> 适用前提：**仅在你自己的机器上、为个人欣赏而使用，不向任何第三方提供、不进入任何分发包。**
> 这是合理使用可能覆盖的范围；超出这个范围就需要权利方授权。

### 3.1 目录与命名

```
config/ext-art/
├─ README.md            ← 本说明（随仓库追踪）
├─ solfachord/          ← 音服和弦（9 张）
│  ├─ do.jpg  re.jpg  mi.jpg  fa.jpg  sol.jpg  la.jpg  si.jpg
│  ├─ doo.jpg           ← 品牌吉祥物（Cutia）
│  └─ boss.jpg          ← 关于页主视觉（GranSolfachord Musecia）
└─ elfnote/             ← 精灵记帧（7 张）
   ├─ Strelitzia.jpg    ← 品牌吉祥物
   ├─ Fortuna.jpg       ← 播放器（位置记忆）
   ├─ JunePride.jpg     ← 切片循环
   ├─ Regina.jpg        ← 播放列表
   ├─ PowerPatron.jpg   ← 记忆库
   ├─ Lucina.jpg        ← 说明卷首
   └─ Tinia.jpg         ← 说明页主视觉
```

- **文件名必须与键名完全一致**（区分大小写，`elfnote` 的键是大驼峰）。
- 支持扩展名：`jpg / jpeg / png / webp / gif / svg / bmp / ico`（服务端只放行图片类型）。
- 建议尺寸：卡图 200×255 左右、主视觉 260×260 左右；界面按固定宽高显示，过大会被缩放。
- 放好后**刷新页面**或点工具页头 `↻` 即生效，不需要改代码、不需要重编 exe。

### 3.2 加载路径与兜底

| 打开方式 | 图片从哪里读 | 缺图时 |
| --- | --- | --- |
| studio 内（Node 版 / studio.exe） | `/ext-art/<扩展id>/<键名>.jpg` → 磁盘 `config/ext-art/<扩展id>/` | 404 → 自绘占位图，title 标注「卡图包未安装」 |
| 直接双击应用 html（`file://`） | 应用同目录 `art/<键名>.jpg` | 同上 |

两套引擎读同一目录、同一口径；路由拒隐藏段、拒路径越界、只放行图片扩展名。
**素材缺失不影响任何功能**：播放、波形切片、17 键钢琴、卷帘编排、视频续播与 A-B 循环全部照常。

### 3.3 素材从哪里来（以及风险边界）

社区常用来源是 YGOPRODeck 的卡查 API 与图片服务器：

- 卡查：`https://db.ygoprodeck.com/api/v7/cardinfo.php?name=<卡名>`，
  响应 `card_images` 数组给出 `image_url`（整卡）、`image_url_small`（小图）、
  `image_url_cropped`（**裁切卡图**，即界面装饰用的那部分）。
- 图片：`https://images.ygoprodeck.com/images/cards_cropped/<passcode>.jpg`。

操作时请遵守站点技术要求：**每张只拉一次、下载后本地保存、不要持续热链接、不要超过 20 请求/秒**。

但务必清楚：

- 这只是**获取途径**，不是授权。拉下来的图仍归 Konami 体系所有。
- **可以**：放在本机 `config/ext-art/` 里，自己看着用。
- **不可以**：提交进 git（含任何分支 / 历史）、打进 Release 或压缩包、上传公开图床 / CDN、
  随产品或源码分发、放进宣传物料、用于任何商业或收费场景。
- 想要更稳妥：用**原创角色插画**或 **CC0 / 明确可商用授权**的素材覆盖同名文件即可，应用无感。
  注意——照着卡图描改同一角色，仍可能构成对角色美术形象的**改编**，要画成原创形象才算干净。

### 3.4 部署后自查（PowerShell）

```powershell
# 1) 确认图片被 git 忽略（应输出 .gitignore 的命中行）
git check-ignore -v config/ext-art/solfachord/do.jpg

# 2) 确认工作区没有待提交的图片（不应出现 config/ext-art/ 下的 jpg）
git status --short

# 3) 确认仓库追踪面里没有任何卡图
git ls-files | Select-String 'ext-art'
#    预期只命中 config/ext-art/README.md

# 4) 确认应用代码里没有内嵌图片
Select-String -Path extensions\solfachord\app\index.html,extensions\elfnote\app\index.html `
  -Pattern 'data:image/(jpeg|png);base64'
#    预期无输出
```

打包发布时：**按 git 追踪面打包**（`git archive` 或按 `git ls-files` 清单复制）天然不含卡图；
若手动压缩整个工作目录，**必须显式排除 `config/ext-art/` 下的图片子目录**（同时也该排除
`config/ext-data/`、`config/*.yml` 等本机数据，避免连带泄露 API Key）。

---

## 四、责任与免责

- 本目录内的素材由**放置者自行负责**其来源合法性与使用范围；本项目不提供、不传输、不分发任何卡图。
- 本文整理的条款与法律要点为一般性信息，可能随官方更新而变化，**不构成法律意见**。
- 若收到权利方或其代理的通知（下架要求、律师函等），应立即停止使用并删除相关素材。

## 五、参考链接

- Konami《遊戯王カードゲーム 動画投稿ガイドライン》：https://www.konami.com/yugioh/guide/movieguideline
- Konami 客服「著作物の利用について」：https://ja-support1.konami.com/hc/ja/articles/900004804586
- Konami 著作权侵害信息举报窗口：https://ja-support1.konami.com/hc/ja/requests/new?ticket_form_id=900001142643
- Konami 法务 / 条款站点：https://legal.konami.com/
- YGOPRODeck API 指南（图片与限速条款）：https://ygoprodeck.com/api-guide/
