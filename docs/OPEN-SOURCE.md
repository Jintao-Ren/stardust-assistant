# 开源计划

目标：把艾薇做成开发者能直接跑起来、愿意一起改进的开源项目，持续迭代、收集反馈。

已定的决定：

| 项 | 决定 |
| --- | --- |
| 代码许可 | MIT |
| 素材许可 | 角色形象（AI 生成）随仓库开放，但单独声明（`LICENSE-ASSETS.md`）：CC BY-NC 4.0，非商业使用，商用请联系作者；“艾薇 / 澈 / 南瓜”的名字与形象保留。人设提示词和设定文档属于代码和文档，随 MIT |
| LLM | 做成 OpenAI 兼容（`baseUrl + apiKey + model`），DeepSeek Harness 变成可选的增强 |
| 语音 | 目前只支持火山（豆包）的 ASR 和 TTS；不做本机兜底 |
| 分发 | 暂时只开放源码，不发布 `.dmg` |
| 目标用户 | 开发者（`npm run dev` 即可） |
| 首发仓库 | 新建公开仓库，只放一个初始提交（`scripts/export-public.sh` 从私有仓库导出），不带开发历史 |
| 首发范围 | 不含陪伴模式（真人数字人）：入口只在配置了 `digitalHuman` 时出现，数字人服务端、真人素材和设计文档不进公开仓库 |

## 待办

### P0 发布前必须完成

- [x] `LICENSE`（MIT，署名暂用 `renjintao`，要换成真名或组织名就改这一行）；`package.json` 的 `license` 改为 `MIT`（保留 `private: true`，防止误发到 npm）；第三方许可见 `docs/THIRD-PARTY.md`（3D-Speaker 的许可还需对着上游发布页确认一次）
- [x] `LICENSE-ASSETS.md`（CC BY-NC 4.0 + 角色名字与形象保留）与 README 的许可证章节。生成工具（ChatGPT 网页版）和 OpenAI 条款已写明
- [x] 全历史密钥与隐私扫描（结果见“清查记录”）。公开仓库不带历史，作者邮箱不随之公开（见下）
- [x] README 重写：系统要求、快速开始、配置、安全与隐私（长文已挪进 `docs/USAGE.md`）。常见问题、许可证章节、演示 GIF 都已补（GIF 用演示模式录，`src/main/demo.ts`）
- [x] 删除过期的 `config/config.example.json`（`5576ace`，现在用 `minimal.example.json` / `volc.example.json`）

### P1 开箱即用

- [x] LLM 做成 OpenAI 兼容（见下）
- [x] ~~ASR / TTS 的零账号兜底~~ 评估后放弃（见“语音层”）
- [ ] 首次启动向导 / 设置页配置服务商，key 用 `safeStorage` 加密，存到 `userData`
- [ ] 声纹模型首次启动下载并显示进度
- [ ] ASR / TTS 的 provider 接口：等接第二家服务（在线服务商或自托管的 Breeze TTS 2）时再抽，不提前设计

### P2 社区

- [x] `CONTRIBUTING.md`、`SECURITY.md`（2026-12-09）
- [ ] `CODE_OF_CONDUCT.md`、issue / PR 模板、`CHANGELOG`
- [x] CI：`.github/workflows/test.yml`，push / PR 上在 macOS 跑 `npm test`、构建和原生小工具（2026-12-09）
- [ ] 决定 `DECISIONS.md` / `ROADMAP.md` / `GOALS.md` 是否公开或精简
- [x] README 写明权限模型与云服务计费（价格只指向各家控制台，没写具体数字）
- [ ] 英文 README（为 Hacker News / Reddit 准备）

## LLM 层：OpenAI 兼容

配置 `llm`：

```json
"llm": {
  "name": "通义千问",
  "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1",
  "apiKey": "sk-...",
  "model": "qwen-plus",
  "extraBody": {}
}
```

- 任何支持 `/chat/completions` 流式输出和 `tools` 的服务都能接：DeepSeek、通义、智谱、Kimi、OpenAI、Ollama 等。
- 只配 `llm`、不配 `dsh`：`llm` 就是唯一的大脑，只能用艾薇自己的工具（没有 DSH 自带的联网查询和 MCP 工具）。
- 两个都配：`dsh` 当主力，`llm` 当备用；也可以在设置里切换主力。
- `extraBody` 会原样并入请求体，用来传各家的非标准参数（比如关闭深度思考：`{"thinking": {"type": "disabled"}}`）。语音场景下深度思考会让首字慢到 10 秒以上，使用推理模型的话务必关掉。火山方舟（`volces.com`）默认带上这一项。
- 整理记忆这类后台任务：有 `dsh` 时用 DeepSeek，否则用 `llm`。

## 语音层：只支持火山

决定：识别和合成目前只支持火山（豆包），开源版需要用户自己开通火山语音。

为什么不做本机兜底：角色的声音是人设的一部分（每个角色有专属音色和语速），本机方案做不到一致、平滑的音色，机器人感会毁掉角色感，不如不支持。2026-11 评估并实测过：

- 本机识别（sherpa-onnx 流式 zipformer）可行：真流式，准确率够用，但断句比云端慢约 0.3 秒，且只能用 fp32（int8 版会丢掉大半句话）。
- 本机合成（macOS `say`）不可行：只能整句合成，只能按性别挑通用音色，没有角色个性。sherpa-onnx 自带的 TTS 模型同样是通用音色。
- 实现已回滚（提交 `8ec4d13`、`ab90654` 及其回滚），需要时可从历史里找回。

后续方向（等有结论再做）：

- 其他在线语音服务（音色质量好、能流式的）。
- 在有显卡的机器上自托管 Breeze TTS 2，评估音色和延迟。
- 第二个服务接入时，再把 `AsrClient` / `TtsClient` 抽成引擎接口。

README 里要写清楚：运行需要火山的语音密钥（识别 + 合成），并给出开通步骤和大致费用。

## 清查记录（2026-11-05，2026-12-09 复查）

2026-12-09 复查：本地配置里 4 个真实密钥在全部 88 个提交里 0 命中；干净克隆后 `npm ci`、`npm test`、`npm run build`、`npm run setup:native` 都通过。

以下是 2026-11-05 的记录。


范围：全部 67 个提交（含 `feat/phase1-voice-mvp`、`spike/phase0-selection-and-avatar` 等所有分支）和当前工作区。机器上没有 gitleaks / trufflehog，用的是 `git grep` 加自写的模式。

**结果：没有密钥进过 git。**

- 把 `config/volc.local.json` 里的真实密钥值（大模型、火山 asr / tts、DeepSeek）拿去在每个历史版本里反查：0 命中，只出现在被 gitignore 的本地配置里。所以**不需要轮换密钥**。
- 通用密钥模式（`sk-…`、`AKIA…`、`ghp_…`、私钥块、`apiKey: "…"` 这类赋值）：历史和工作区都是 0 命中。
- 历史里没出现过 `.env`、`.pem`、数据库、录音（wav / pcm）、日志、缓存之类的文件；所有文件类型只有 ts / md / mjs / json / html / png / swift / sh 等。最大的 blob 是几张角色图。
- 代码没有把密钥写进日志；DeepSeek 的密钥通过环境变量传给 DSH 子进程。
- `.gitignore` 实测覆盖：本地配置、`.env`、`data/`、`logs/`、`.cache/`、`models/`、`bin/`、`dist/`。另外补了 `.env.*`、`*.pem`、`*.key`、`*.p12`、`.claude` 的本地设置。

**个人信息：**

- 文件内容里没有本机绝对路径、邮箱、内网主机名、IP；`qq.com` 只出现在微信读书的网址里。
- 已处理：声纹实验文档里写了三位真人的名字（实际是 sherpa-onnx 自带的公开测试录音），改成了“sherpa-onnx 自带的公开测试录音”。
- **提交作者邮箱**：私有仓库历史里的提交都带作者的个人邮箱。公开仓库不带历史（见上面“首发仓库”），所以不影响；公开仓库的提交用 GitHub 的 noreply 邮箱。

**复查方法（给以后用）：** 公开前、每次大改后都应重跑一遍。要点：在 bash 里对 `$(git rev-list --all)` 跑 `git grep`（zsh 下要小心变量不会按行拆分）；模式要忽略大小写；先用一个历史里肯定存在的字符串做对照，确认扫描本身有效。
