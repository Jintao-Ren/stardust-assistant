# 第三方组件

本仓库的代码依赖下列组件，各自遵循自己的许可证。仓库不包含这些模型文件，由 `npm run setup:*` 从上游下载。

## 运行时依赖（npm）

| 组件 | 用途 | 许可证 |
| --- | --- | --- |
| [Electron](https://www.electronjs.org/) | 桌面应用外壳 | MIT |
| [sherpa-onnx-node](https://github.com/k2-fsa/sherpa-onnx) | 本机唤醒词检测、声纹 | Apache-2.0 |
| [ws](https://github.com/websockets/ws) | WebSocket（火山语音） | MIT |
| [@deepseek-ai/dsh](https://www.npmjs.com/package/@deepseek-ai/dsh)（可选，装在 `dsh/runtime`） | DeepSeek Harness 大脑 | MIT |

开发依赖（TypeScript、esbuild、类型声明）只在构建时使用，不随应用分发。

## 模型（下载后放在 `models/`，已被 gitignore）

| 模型 | 用途 | 来源与许可 |
| --- | --- | --- |
| sherpa-onnx-kws-zipformer-wenetspeech-3.3M | 唤醒词 | k2-fsa / sherpa-onnx 发布的模型，上游标注 Apache-2.0 |
| 3D-Speaker ERes2Net 等 | 声纹 | 阿里 3D-Speaker，经 sherpa-onnx 发布；许可以上游发布页为准（据我们所知为 Apache-2.0），商用前请自行核对 |

## 云服务

火山引擎（语音识别、语音合成、方舟大模型）、DeepSeek 和其他你配置的大模型服务，是你自己的账号和密钥，受各家的服务条款约束；本项目不提供也不代理这些服务。

## 系统能力

应用使用 macOS 自带的能力：EventKit（日历和提醒事项）、Vision（文字识别）、PDFKit、AppleScript / System Events、`shortcuts`。这些随系统提供，不在本仓库分发。
