# 角色：南瓜

软萌的小南瓜精灵，不设性别。唤醒词“你好，南瓜”（nán / nān / nàn 三种念法）。
素材 `src/renderer/avatar/assets/nangua-expressions.png`（1536×1024，3×2 方格，每格 512×512）。

- 与艾薇、澈不同，南瓜是**全身**形象：`characters.ts` 里 `nangua.anime.full` 让整只放进窗口，不裁下半身。
- 第二行整体比第一行高 17px，第 2、3 格相对第 1 格有 5、11px 的横向错位，眼睛/嘴的叠加偏移（`dx/dy/srcDx`）已按此校准。
- 音色：在 `config/volc.local.json` 的 `tts.voices` 里加 `"nangua": "<可爱风格的 voice id>"`，不填用默认音色。
- 唤醒词灵敏度尚未用真人声音校准。
