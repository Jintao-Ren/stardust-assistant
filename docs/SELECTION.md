# 阶段 0：选型对比（初版）

> 数据来自第三方文章与社区实测，条件不统一，**只用来缩小候选范围**。最终以 `bench/` 里用同一音频、同一网络的实测为准（待建）。

## ASR（流式识别）

| 候选 | 已知信息 | 备注 |
|---|---|---|
| 火山引擎流式 ASR | 某第三方对比：首包约 180 ms，WER 约 3.8%，¥0.4/小时 | 与 TTS 同厂，便于统一账号 |
| 阿里 Paraformer realtime（百炼） | 第三方：首包约 200 ms，中文 WER 约 3.5%；官方另推 qwen-audio-asr-flash 系列做低延迟短语音 | 开源版 FunASR 的 paraformer-zh-streaming 可本地跑，延迟取决于 chunk 大小 |
| 讯飞 | 本次搜索无可用数据 | 需单独查官方文档 |

倾向：火山 vs 阿里 Paraformer 二选一，实测定。FunASR 本地版作为离线兜底的备选。

## LLM（对话 + 工具调用）

公开资料只有主观评分，没有统一条件的首 token 数据：Qwen 系列被认为工具调用最成熟（兼容 OpenAI function calling 格式），豆包被认为响应快，DeepSeek 被认为延迟偏大。

倾向：对话主模型从 **豆包（火山方舟）/ 通义千问（百炼）** 里选；复杂任务可再配 DeepSeek/Kimi 做“强模型”。全部走 OpenAI 兼容接口，换起来成本低。

## TTS（流式合成）

| 候选 | 已知信息 | 备注 |
|---|---|---|
| 火山 / 豆包语音 | 多篇实测首包约 0.3 s；支持双向流式（文本边来边合成） | 双流对“LLM 一边出字一边说”最合适 |
| 阿里 CosyVoice（云） | 云 API 首包约 0.4–0.5 s；论文口径更低；约 ¥2/万字符 | 开源，可本地部署，但本地实测约 1.3 s 且需 GPU |
| MiniMax | 本次无延迟数据；只支持单流 | 音色表现好，但需自测延迟 |

倾向：**火山双向流式 TTS 为首选**，CosyVoice 云 API 为备选。

## 暂定组合（待实测推翻或确认）

- ASR：火山 或 Paraformer realtime
- LLM：豆包 或 通义千问，OpenAI 兼容接口
- TTS：火山双向流式
- 好处：火山一家覆盖三项时，鉴权和网络路径最简单。

## 下一步：基准脚本（bench/）

用同一段中文录音和同一批提示词测：
1. ASR：首字延迟、终稿延迟、错字率
2. LLM：首 token、每秒 token、工具调用正确率
3. TTS：首包延迟、句间间隙、主观自然度
4. 端到端：vad_end → 首个音频

需要你提供各家的 API Key（放 `config/*.local.json`，已被 gitignore）。

## 来源

- [2026年国内主流云TTS服务横向对比（火山开发者社区）](https://developer.volcengine.com/articles/7671228661858615359)
- [STT 模型对比：Whisper/Azure/OpenAI/Alexa/SenseVoice](https://guijiagi.com/posts/stt-model-comparison/)
- [FunASR 流式 paraformer-zh-streaming（CSDN）](https://blog.csdn.net/qq_45056135/article/details/159824633)
- [阿里云百炼：语音识别](https://help.aliyun.com/zh/model-studio/asr-model)
- [小智AI接入火山引擎音色克隆：流式输出+延时实测](https://developer.volcengine.com/articles/7535310985108652058)
- [语音合成大模型现状：八大厂商 TTS 产品能力（知乎）](https://zhuanlan.zhihu.com/p/1962257903693038400)
- [2026年大模型API横评（ClawBrain）](https://www.clawbrain.dev/blog/damo-api-duibi-2026)

## 实测结果（火山套餐，macOS，家用网络，2026-10-24）

脚本在 `bench/`：`llm.mjs`、`tts.mjs`、`asr.mjs`（共用协议代码 `volc.mjs`）。

| 环节 | 配置 | 结果 |
|---|---|---|
| LLM | doubao-seed-2.1-lite，**关闭深度思考** | 首 token 中位约 1.15 s（0.97–1.82 s）；开启思考 9–27 s，不可用 |
| TTS | 2.0 音色 zh_female_vv_uranus_bigtts，双向流式，PCM 24k | 首包中位约 310 ms（整句）/ 约 420 ms（模拟 LLM 每 4 字送一次）；StartSession 约 90 ms；连接建立约 380 ms（可预热） |
| ASR | seedasr 双向流式优化版，200 ms 分包 | 首个文字约 610–650 ms（自开始送音频起）；说完到确定句约 130–190 ms（end_window_size=400） |

注意：ASR 用 TTS 合成音频测试，没有真人口音和环境噪声；说完→确定句的数值包含合成音频结尾自带的静音，只能当参考。

### 对延迟目标的含义

用户说完到听到第一个字 ≈ ASR 判停（约 0.15–0.4 s）+ LLM 首 token（约 1.15 s）+ 断句等待 + TTS 首包（约 0.3–0.4 s）≈ **1.7–2 s**，超出 GOALS.md 的 1.2 s 目标，瓶颈是 LLM。
可做的优化：换更快的模型或精简提示词、第一句用固定过渡语掩盖、ASR 中间结果提前预热 LLM、LLM 的第一个标点就送 TTS。
