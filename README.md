# 艾薇 Stardust

常驻 macOS 桌面的**语音 AI 助手**。说一句话，她去操作电脑，做完用声音告诉你结果：放音乐、点亮屏幕、在 B 站找视频全屏播放、打开文件讲重点、查资料、记住约定并按时提醒。她是有名字、声音和性格的角色，可以用语音换：艾薇、澈、南瓜，每个角色有各自独立的记忆。

<p align="center"><img src="assets/demo.gif" width="560" alt="演示：问她是谁、查明天北京的天气、换澈来、让澈讲个冷笑话"></p>

<p align="center"><sub>真实录屏（GIF 没有声音）：自我介绍 → 联网查天气 → 用语音换成澈 → 讲个冷笑话</sub></p>

> **状态：早期，开发者向。** 目前仅支持 **macOS** 和**中文**，从源码运行（没有安装包）。语音识别 / 合成需要自己开通**火山引擎**（豆包）的语音服务。欢迎试用、提意见。

- 产品初衷与边界：[PRODUCT.md](PRODUCT.md)
- 日常用法与各项能力：[docs/USAGE.md](docs/USAGE.md)

## 她能做什么

| 你说 | 发生什么 |
| --- | --- |
| “放点舒缓的音乐” | 在网易云 / Apple Music / Spotify 里搜并播放，读回“正在播放”确认真的放起来了 |
| “打开 B 站搜个做菜的视频，全屏放” | 用她自己的浏览器窗口一步步打开、点选、播放、全屏，每步核实 |
| “打开桌面那份 PDF，讲讲重点” | 读 PDF / Word / EPUB / 网页 / TXT 并口头讲解；也能读微信读书，自动翻页 |
| “提醒我明天下午三点交周报” | 写进系统的「提醒事项」「日历」，到点出声提醒；每天第一次坐到电脑前给今日简报 |
| “把屏幕点亮”“亮度调一半”“切深色模式” | 真实改变系统状态并读回结果 |
| “换澈来陪我” | 形象、声音、性格、唤醒词一起即时切换 |

能随时打断她、改口；会改状态的操作先核对你确实提到了相关的事（防手滑），付款、发布这类按钮会先问你。完整清单见 [docs/USAGE.md](docs/USAGE.md)。

## 需要准备什么

| 项目 | 说明 |
| --- | --- |
| 系统 | macOS（开发和测试在较新的版本上，其他版本未验证）；需要麦克风 |
| 工具链 | Node.js 22+、Xcode 命令行工具（构建原生小工具用：`xcode-select --install`） |
| 大模型 | 任意 **OpenAI 兼容**服务的 key（DeepSeek、通义、智谱、Kimi、OpenAI、Ollama 等，要支持流式输出和 tools）。或者用 DeepSeek 的 key 启用 DSH 大脑（多了联网查询和 MCP 工具，见下） |
| 语音 | **火山引擎**（豆包）的流式语音识别和语音合成（控制台：<https://console.volcengine.com/speech/service>）。两项都要开通，拿到 API Key |

她用的云服务按量计费（大模型按 token、识别按时长、合成按字数），价格以各家控制台为准。工作台设置里有“计费”页，列出各家的计费方式和入口（DeepSeek 可直接查余额）。

## 快速开始

```bash
git clone <本仓库地址> && cd stardust-assistant
npm install
npm run setup:models    # 下载本机唤醒词模型（约 30MB，只需一次）
npm run setup:native    # 构建原生小工具：日程助手、文字识别、系统控制（需要 Xcode 命令行工具）
cp config/minimal.example.json config/volc.local.json
# 编辑 config/volc.local.json：填 llm.apiKey、asr.apiKey、tts.apiKey
npm run dev             # 构建并启动
```

点击屏幕上的她，或按 ⌥Space 开始 / 结束对话；话筒在“待命”时说“你好艾薇”也能唤醒（待命时只在本机听唤醒词，声音不离开电脑）。

第一次用到相应能力时，macOS 会请求权限：**麦克风**；**辅助功能**和**自动化（System Events）**（控制网易云等播放器、切深色模式，给运行艾薇的终端或 VS Code 授权）；**提醒事项 / 日历**（给“艾薇日程助手”授权）。缺权限时她会说明并帮你打开设置页。

可选：

```bash
npm run setup:speaker   # 下载声纹模型（约 40MB）：认出是谁在说话，按名字称呼
npm run setup:dsh       # 安装 DeepSeek Harness 运行时（需要 PATH 里有 node，配 dsh.apiKey 时用）
```

## 配置

配置文件是 `config/volc.local.json`（已被 gitignore，密钥不会入库）；也可以用环境变量 `STARDUST_CONFIG` 指定路径。[config/minimal.example.json](config/minimal.example.json) 是最小配置，[config/volc.example.json](config/volc.example.json) 列出全部选项和说明。

**大模型**有两种接法，至少配一个：

- `llm`：任意 OpenAI 兼容服务（`baseUrl`、`apiKey`、`model`）。只配它，它就是唯一的大脑，只能用艾薇自己的工具。语音场景必须关掉深度思考，否则首字要 10 秒以上：用推理模型时在 `extraBody` 里传各家的关闭参数（DeepSeek 是 `{"thinking": {"type": "disabled"}}`；火山方舟默认已关）。
- `dsh`：DeepSeek Harness，带联网查询和 MCP 工具，需要 `npm run setup:dsh` 和 DeepSeek 的 key。和 `llm` 一起配时 DeepSeek 当主力、`llm` 当备用（出错时这一句改由它回答），也可以在设置里切换。

**语音**：`asr`、`tts` 目前只支持火山，必填。每个角色有自己的音色（`tts.voices` 可覆盖），声音是角色的一部分，所以暂不提供本机兜底方案。

## 安全与隐私

她能操作你的电脑，所以权限是收紧的：

- **文件**：可读目录默认是主目录（`.ssh` 等敏感目录始终禁止），可修改目录默认只有桌面 / 文稿 / 下载；删除是移到废纸篓；整理、移动、删除前先向你口头确认。`tools.readRoots` / `tools.writeRoots` 可调整。
- **终端命令**默认关闭（`tools.allowShell`），开启后每条命令仍需确认。
- **声纹**（可选）：只用来认出是谁在说话，不拦人；执行命令这类高危操作不管谁说，都要在屏幕上点“允许”；移到废纸篓等口头确认就行。
- **哪些数据出门**：待命时只在本机听唤醒词，声音不上传；对话中，音频发给火山做识别，文字发给你配置的大模型服务，回复文字发给火山合成。你让她放歌、上网、查资料时，相应的搜索词会发给网易云、网站或 DeepSeek 的搜索接口（`tools.web: false` 可关掉联网查询）。聊天记录、记忆、声纹、日志都在本机的用户数据目录里；代码里没有任何遥测或统计上报。

## 开发

```bash
npm test               # 类型检查 + 离线测试（几秒，不连网、不花钱）；改完代码先跑这个
npm run e2e:changed    # 按改动的文件挑相关的 e2e 场景（真实调用云服务，会花钱）
npm run e2e -- 读书 角色  # 只跑名字或分组里含这些关键词的场景；--list 列出全部
npm run typecheck
```

重录上面的演示 GIF：`STARDUST_DEMO=scripts/demo/readme.json STARDUST_START_MODE=bench npm run dev`（用临时的空白用户数据、合成的“用户语音”驱动真实对话，应用自己录窗口），再用 `scripts/frames-to-gif.swift` 把 `out/demo-frames` 做成 GIF。说明见 `src/main/demo.ts`。

结构：Electron + TypeScript。`src/main` 是主进程（窗口、托盘、快捷键、IPC），`src/renderer` 是渲染进程（角色形象、界面），`src/core` 是对话核心（`pipeline/` 语音流水线、`llm/`、`tools/`、`memory/`、`companion/`、`speaker/`），`dsh/` 是 DeepSeek Harness 的接入插件，`native/` 是 Swift 原生小工具。设计文档在 [docs/](docs/)：[架构](docs/ARCHITECTURE.md)、[目标与指标](docs/GOALS.md)、[路线图](docs/ROADMAP.md)、[待定决策](docs/DECISIONS.md)；开源计划见 [docs/OPEN-SOURCE.md](docs/OPEN-SOURCE.md)。

## 常见问题

**启动后提示“读取配置失败”或“配置缺少……”**
还没建配置文件或少填了密钥。按“快速开始”复制 `config/minimal.example.json` 为 `config/volc.local.json`，填好 `llm.apiKey`、`asr.apiKey`、`tts.apiKey`。

**她回答前要等很久（5 秒以上）**
多半是大模型开着深度思考。在 `llm.extraBody` 里传关闭参数（DeepSeek：`{"thinking": {"type": "disabled"}}`），或换一个非推理模型。

**说“你好艾薇”没反应**
先确认跑过 `npm run setup:models`，话筒在“待命”（不是“关闭”）。环境吵或离麦克风远时可以把配置 `wake.threshold` 调小一点（默认 0.12）。点她或按 ⌥Space 总是能开始对话。

**放歌、切深色模式、调亮度失败**
到“系统设置 → 隐私与安全性”里，给运行艾薇的终端（或 VS Code）开“辅助功能”和“自动化 → System Events”；亮度需要 `npm run setup:native` 构建的 `bin/ivy-system`。

**提醒、日程用不了**
需要 `npm run setup:native` 构建日程助手，并在第一次用时允许“艾薇日程助手”访问提醒事项和日历。

**她说话时总把自己的声音当成我在说话**
外放音量大时回声消除压不住，戴耳机最稳；也可以调高配置 `audio.bargeThresholdDb`（默认 -26）。

**会花多少钱**
按量计费：大模型按 token、识别按时长、合成按字数。日常聊天用量很小，具体价格看各家控制台；工作台设置的“计费”页有入口。

## 反馈

用得不顺、想要什么能力、哪里说不准，都欢迎提 issue。

## 许可证

- **代码**：[MIT](LICENSE)。
- **角色素材和角色形象**（艾薇、澈、南瓜的图和名字，应用图标）：AI 生成，以 [CC BY-NC 4.0](LICENSE-ASSETS.md) 授权，**不可商用**。商用代码时请换成自己的形象。详见 [LICENSE-ASSETS.md](LICENSE-ASSETS.md)。
- 第三方组件和模型：见 [docs/THIRD-PARTY.md](docs/THIRD-PARTY.md)。
