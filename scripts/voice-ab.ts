// 小雯的声音试听（会真实调用火山 TTS）：几个候选音色，同样的话各说三遍——
// ① 现在这样（〔平静〕不带语音指令）② 带上她的基础语气 ③ 担心的一句（带语气）。存到 out/voice-ab/<音色>.wav。
// 用法：npm run e2e voice-ab（VOICES=a,b 换候选；STYLE=... 换基础语气）
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadConfig } from '../src/core/config';
import { TtsClient } from '../src/core/volc/tts';
import { COMPANION_VOICE_STYLE } from '../src/shared/characters';

const cfg = loadConfig('config/volc.local.json');
const VOICES = (process.env.VOICES ?? [
  'zh_female_tuanzi_uranus_bigtts', 'zh_female_linjianvhai_uranus_bigtts', 'zh_female_vv_uranus_bigtts', 'zh_female_sophie_uranus_bigtts',
  'zh_female_xiaohe_uranus_bigtts', 'zh_female_wenroushunv_uranus_bigtts',
].join(',')).split(',');
const STYLE = process.env.STYLE ?? COMPANION_VOICE_STYLE;
const LINE = '你回来啦，今天怎么这么晚呀？我还以为你把我忘了呢。';
const WORRY = { text: '又熬到这么晚了……我有点心疼你，早点睡好不好？', tone: '担心的情绪，语气放软、慢一点' };

function say(client: TtsClient, text: string, instruction?: string) {
  return new Promise<Buffer>((resolve, reject) => {
    const parts: Uint8Array[] = [];
    const s = client.newSession({ instruction });
    s.onAudio = (p) => parts.push(Buffer.from(p));
    s.onEnd = () => resolve(Buffer.concat(parts));
    s.onError = reject;
    s.sendText(text);
    s.finish();
  });
}

function wav(pcm: Buffer) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

mkdirSync('out/voice-ab', { recursive: true });
const gap = Buffer.alloc(24000 * 2 * 0.8);
console.log(`基础语气：${STYLE}\n`);
for (const voice of VOICES) {
  const client = new TtsClient({ ...cfg.tts, voice });
  try {
    const a = await say(client, LINE);
    const b = await say(client, LINE, STYLE);
    const c = await say(client, WORRY.text, `${STYLE}；${WORRY.tone}`);
    writeFileSync(`out/voice-ab/${voice}.wav`, wav(Buffer.concat([a, gap, b, gap, c])));
    console.log(`✓ ${voice}：① ${(a.length / 48000).toFixed(1)}s ② ${(b.length / 48000).toFixed(1)}s ③ ${(c.length / 48000).toFixed(1)}s`);
  } catch (e) {
    console.log(`✗ ${voice}：${(e as Error).message.slice(0, 80)}`);
  } finally {
    client.close();
  }
}
process.exit(0);
