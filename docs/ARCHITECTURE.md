# 架构设计（草案）

产品定位和范围以 [PRODUCT.md](../PRODUCT.md) 为准。本文件包含演进目标与早期接口设想，不是已实现接口清单；提醒已实现；桌面感知已有按需看屏幕和“在干嘛”的轻量时间线，情境主动仍在建设。

## 产品约束对架构的要求

- 语音会话是主控制入口，工具与上下文服务都应被对话链路调用，不依赖聊天表单或文件拖拽才能使用。
- 后续桌面情境模块需独立管理用户授权、可见范围、获取时机和暂停状态；仅在需要时提供当前上下文，不默认持续录屏或全量上传。
- 后续提醒模块需有独立、可恢复的时间与任务状态，支持查询、修改和取消；不能仅依赖模型聊天记忆或随机主动开口。
- 主动策略区分约定提醒、任务事件与情境推测，并结合勿扰和频率控制决定是否开口。任务执行与主动通知不能阻塞语音响应。
- 形象只订阅状态和音频能量，不拥有播放链路；视觉效果不应增加语音延迟。工作台、记录和文字输入是可选辅助界面。

## 数据流

```
麦克风 → 回声消除 → VAD ─┬→ 流式 ASR → 对话管理 → LLM(流式, 带记忆与工具) → 断句 → 流式 TTS → 播放器
                        │                    ↑  ↓
                        │               记忆系统  工具层
                        └→ 打断信号 → 取消 LLM / TTS / 清空播放队列
音频能量(输入/输出) ──────────────────────────→ 星尘形象状态机
```

## 模块与接口

每个外部能力都定义接口，具体厂商只是实现，便于替换和对比延迟。

- `AudioInput`：采集 16k PCM，带 AEC（回声消除）。
- `VAD`：本地模型（如 Silero），输出 speechStart / speechEnd。
- `ASRProvider`：`stream(audio) → AsyncIterable<{text, isFinal}>`。
- `LLMProvider`：`chat(messages, tools, signal) → AsyncIterable<delta>`，支持取消。
- `TTSProvider`：`synthesize(textStream, signal) → AsyncIterable<audioChunk>`。
- `AudioOutput`：队列播放，可瞬时清空，暴露输出音量用于动画。
- `MemoryStore`：见下。
- `Tool`：`{name, schema, risk: 'safe'|'confirm'|'danger', run()}`。

## 对话状态机

`idle → listening → thinking → speaking → idle`，任意状态下检测到用户开口：`speaking → listening`（取消下游）。形象订阅同一状态机。

## 低延迟策略

1. 全程流式；LLM 输出按标点断句，句子一出就送 TTS。
2. VAD 提前判停（目标静音 300–500 ms 即触发），ASR 中间结果可预热 LLM。
3. 对话用快模型；复杂任务交给强模型或后台任务，先口头回应。
4. 工具调用前先说一句过渡语。
5. TTS 连接预热、复用长连接；音频块小粒度缓冲。
6. 全链路埋点：每轮记录 vad_end / asr_final / llm_first_token / tts_first_audio / play_start。

## 打断与回声

macOS 使用系统级语音处理（VoiceProcessingIO / WebRTC AEC）做回声消除；打断判定 = VAD 触发且持续 > N ms。阶段 0 必须验证。

## 记忆系统

- **工作记忆**：当前会话最近 N 轮原文。
- **情景记忆**：会话结束或超长时生成摘要，带时间戳。
- **语义记忆**：用户事实与偏好（结构化条目），向量 + 关键词混合检索。
- 当前存储：本地 JSON 与词法召回，见 [COMPANION.md](COMPANION.md)。SQLite、向量扩展和嵌入模型是后续可评估方案，不是当前运行前提。
- 读：每轮按当前话题检索 top-k 注入提示词。写：模型可调用 `remember` 工具，另有后台任务抽取与去重、遗忘。

## 会话的结构（2026-11-02）

`src/core/pipeline/`：

- `session.ts`：对话主干——状态机、识别事件、一轮对话（大模型流式回复、工具调用与审批、表情标签）、播报、确认、打断、换角色。对主进程和测试的接口不变。
- `host.ts`：能力模块能用的主干接口 `SessionHost`（说话、开关对话、发起内部一轮、看状态、存数据）和模块接口 `SessionModule`（工具、自身状态、背景、打断 / 说完 / 重置时机、接管用户的话）。
- `modules/`：读书（朗读循环、进度、翻页）、日程（到点提醒、每日简报）、声纹注册与清除、主动开口、她自己（换角色、显示模式、开关）、媒体避让（对话时压低 / 暂停音乐和视频）、系统控制（屏幕、休眠、亮度、外观、电量；亮度经原生小工具 `bin/ivy-system`）、桌面感知（`awareness.ts`：开关开着时定时看最前面的窗口，时间线在 `../awareness/activity.ts`，只在内存里，用户这句话提到电脑上的事时才放进背景；`look_at_screen` 按需看选中的文字、窗口文字和截图，看图在 `../awareness/vision.ts`）。新能力优先做成模块，不往 session.ts 里加。
- `tasks.ts`：任务管理器——正在做和被打断后还在做的操作，同类操作排队，结果写进下一轮背景；跨角色保留。以后多步任务的进度、语音取消也挂在这里。
- `switches.ts`：能力开关（免打扰、主动搭话、每日简报、到点出声提醒、表情、联网查询），属于用户、跨角色，存在数据目录的 `switches.json`；配置文件给默认值，用户用语音改过的优先。表情、联网改了要重启大脑（人设或工具变了），这一轮说完后自动重启，持久会话接着上次的记录。
- `persona.ts`（人设拼装）、`utterance.ts`（招呼、确认回答、断句等文字判断）：纯函数。
- `../llm/history.ts`：豆包当大脑时的对话历史（带往轮的工具调用和结果，滤掉“说了没做”的回合），原因见 DECISIONS.md。

## 工具层与安全

- 当前内置工具包括时间、文件读写搜索、打开应用／网址、整理移动和默认关闭的 Shell；具体清单见 `src/core/tools/builtin.ts`。另有系统音量、应用感知、音乐播放与控制，以及艾薇自带的浏览器窗口（`src/main/browser.ts` 实现，`src/core/tools/browser.ts` 定义给模型的工具：页面摘要带编号元素，按编号真实点击 / 输入，视频播放与全屏以用户手势执行并读回核实）。待办与日程经原生小应用 `bin/IvyCalendar.app`（`native/IvyCalendar.swift`，EventKit）读写系统「提醒事项」「日历」：它有独立的权限身份，由 `open -W -g --stdout` 调用，`src/core/calendar/` 负责调用、到点提醒与每日简报的判断。读书在 `src/core/reading/`：文档文字提取（PDFKit、textutil、EPUB、GBK 文本）、朗读用的分句与分页、读物来源（文件 / 浏览器）；画在 canvas 上的正文（微信读书）用 `bin/ivy-ocr`（`native/IvyOCR.swift`，macOS Vision，本机离线）识别眼前这一屏。屏幕与界面读取、联网搜索按路线图另行建设，目标是通用电脑操作而非逐个场景的专用功能。
- 风险分级：safe 直接执行；confirm 弹窗 / 语音确认；danger（删除、外发、系统设置）强制确认并记录。
- 会改状态的工具（音量、系统设置、播放、换角色、开关……）执行前，`tools/intent.ts` 核对用户这句话里提没提相关的事，没提就拦下（防模型手滑，原因见 DECISIONS.md）。
- 两类工具，同一套关卡：艾薇自己的工具以“代理工具”注册进 DSH，调用转回艾薇的 `execTool` 执行；DSH 自己执行的工具（自带的 `read_image`、`working_directory`，以后的 MCP 工具 `mcp__<服务器>__<工具>`）执行前由 ivy-bridge 在 `tools/pre-execute` 拦下，问艾薇（`src/core/tools/external.ts`）：按 `tools.external` 规则放行 / 口头确认 / 拒绝，没配置的 MCP 工具默认先确认；`read_image` 和读文件一样受可读目录与敏感目录限制。艾薇没连上或没回答就拒绝。两类调用都进工具记录。
- 联网查询：补丁里加载 `dsh-web` + `dsh-web-deepseek-api`（Search / Fetch API）+ `dsh-tool-web`，见 `src/core/dsh/bridge.ts` 的 `WEB_PATCH`；`tools.web: false` 不加载。
- 目标是所有调用可审计（完整审计日志待做）；Shell 与文件工具限定可访问目录白名单。

### 平台层（2026-11-07）

“动这台电脑”的部分都经 `src/core/platform/`：接口在 `types.ts`（打开、终端解释器、文件索引搜索、音量、应用、播放器、系统控制、读 PDF / 富文本、文字识别、日程、桌面情境），`platform()` 按 `process.platform` 选实现，主进程启动时用 `initPlatform({ binDir, opener })` 告诉它原生小工具在哪、打开文件用 Electron 的 `shell`。

- `darwin/`：现有的 osascript、Spotlight、lsappinfo、pmset、caffeinate、PDFKit、textutil，以及 `native/` 的 Swift 小工具（`ivy-system` 亮度、`ivy-ocr`、`ivy-context` 桌面情境、`IvyCalendar.app`）。
- `generic.ts`：还没适配的系统（Windows、Linux）只有打开和终端命令。
- 每项能力都可以没有：没有的能力，对应工具不注册（`tools/builtin.ts` 的 `builtinTools`、`SystemModule.tools()`），媒体避让模块不启用，模型看不到；`system_control` 里个别动作没有时如实说“不支持”。
- 判断、读回核实、怎么说给用户听留在工具和模块里，各平台共用：音量规划、播放后的读回（`platform/media.ts` 的 `settle`）、按名字找应用（`platform/apps.ts`）、网易云搜索与挑选、系统勿扰“没说系统就不动”的硬规则。缺权限、没装小工具这类要原样告诉模型的情况，平台抛 `Notice`。
- 日程：`CalendarHelper` 只管命令协议（命令名 + JSON 参数，输出最后一行 `{ok, data | error, code}`），怎么启动助手由平台给（macOS 是 `open -W` 启动 `.app`）。别的平台的日程助手照这个协议实现即可。
- 加一个平台：写 `platform/<系统>/`，在 `index.ts` 的 `create` 里接上。Windows 版的完整待办见 [WINDOWS-HANDOFF.md](WINDOWS-HANDOFF.md)。已知要补的：EPUB 现在用 `unzip` 命令；工具说明里有 macOS 的说法（Spotlight、Dock、废纸篓、菜单栏的月亮），换平台时要按平台给说明；文件权限的默认目录和敏感目录（`tools/paths.ts`）是按 macOS 写的；⌥Space 快捷键在 Windows 上和窗口菜单冲突。

## 形象

形象层是可替换接口（`src/renderer/avatar/types.ts`）。默认是角色形象：每个角色一张表情图，叠加眨眼、呼吸和随播放音量变化的嘴型（角色定义见 `src/shared/characters.ts`）；原生 WebGL 星尘／神经网络形象保留为可选。透明无边框窗口，可置顶、拖动或缩为悬浮球。后续可评估 Live2D 等更精细的表现，以常驻性能为前提；重型数字人和真人视频不在当前路线。

## 早期候选服务（历史背景）

以下为最初的候选列表，不表示当前仍未选型。选型与接入记录见 [SELECTION.md](SELECTION.md)、[COMPANION.md](COMPANION.md)，运行配置以项目配置文件和代码为准。

- ASR：阿里 Paraformer / 火山引擎 / 讯飞
- LLM：DeepSeek / 通义千问 / 豆包 / Kimi（对比首 token 延迟与工具调用能力）
- TTS：火山引擎 / MiniMax / 阿里 CosyVoice
