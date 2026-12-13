import { RATE, type Enroller, type SpeakerId, type Who } from '../../speaker';
import type { SessionHost, SessionModule } from '../host';
import { classifyReply } from '../utterance';
import type { VoiceprintView } from '../../../shared/types';

/** 注册 / 清除声纹的口头指令 */
const ENROLL_CMD = /(注册|录入|录一下|录一遍|重新录|重录|更新|认识).{0,4}(声纹|我的声音)|记住我的声音/;
const CLEAR_CMD = /(清除|删除|删掉|清空|忘掉).{0,4}(声纹|我的声音)/;
const NAME_IN_CMD = /叫([一-龥A-Za-z]{1,6}?)(?:[，。！,.!\s]|$|来|的声|声纹)/;
const ENROLL_FOLLOWUP_MS = 45_000;
const MAX_ENROLL_FAILS = 5;
/** 念一句长句时 ASR 常在停顿处切成两半：先攒着，凑够了或等不到下半句再判 */
const FRAGMENT_WAIT_MS = 2000;
const MATCH_NOW = 0.85;

const concat = (parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

/**
 * 声纹注册与清除：她念一句、用户跟着念，共 5 句，最后随便说一句验证；“删除声纹”要口头确认。
 * 识别谁在说话由对话主干做（每句话都要判），这里只管注册流程。
 */
export class VoiceprintModule implements SessionModule {
  private enroll?: { enroller: Enroller; name: string; id: string; stage: 'prompts' | 'verify'; fails: number; heard?: string; hint?: string; buf?: { text: string; wins: Float32Array[] }; timer?: ReturnType<typeof setTimeout> };
  private result?: { ok: boolean; text: string };
  private awaitingClear = false;
  private clearId?: string;

  /** onVerified：注册验证通过（或清除）后告诉主干“刚才确认是这个人 / 不再有人” */
  constructor(private host: SessionHost, private speaker: SpeakerId | undefined, private onVerified: (ok: boolean, id?: string) => void) {}

  get enrolling() { return !!this.enroll; }

  /** 设置页显示用：有没有声纹、注册到哪一句了 */
  view(): VoiceprintView {
    const en = this.enroll;
    return {
      available: !!this.speaker,
      enrolled: !!this.speaker?.enrolled,
      people: (this.speaker?.store.profiles ?? []).map((p) => ({ id: p.id, name: p.name, samples: p.embeddings.length })),
      enrolling: en ? { name: en.name, stage: en.stage, index: en.enroller.index, total: en.enroller.prompts.length, prompt: en.stage === 'prompts' ? en.enroller.current : '', heard: en.heard, hint: en.hint } : undefined,
      result: this.result,
    };
  }

  private push() { this.host.link.emit('voiceprint', this.view()); }

  onReset() {
    const was = !!this.enroll;
    if (this.enroll) clearTimeout(this.enroll.timer);
    this.enroll = undefined;
    this.awaitingClear = false;
    if (was) { this.result = { ok: false, text: '注册被中断了，可以重新开始。' }; this.push(); }
  }

  cancel() {
    if (!this.enroll) return;
    this.end();
    this.result = { ok: false, text: '已取消，没有保存。' };
    this.push();
  }

  /** 删掉一个人的声纹；不给 id 就删所有人 */
  clear(id?: string) {
    if (id) this.speaker?.store.remove(id); else this.speaker?.clear();
    this.result = undefined;
    this.push();
  }

  rename(id: string, name: string) {
    const n = name.trim().slice(0, 12);
    if (n) { this.speaker?.store.rename(id, n); this.push(); }
  }

  onUtterance(text: string, who: Who | undefined, window: () => Float32Array, speakerId?: string): boolean {
    if (this.enroll) { this.hear(text, window()); return true; }
    if (who === undefined) return false; // 还没识别说话人：等主干判完再来
    if (this.awaitingClear) {
      this.awaitingClear = false;
      if (who !== 'other' && classifyReply(text) === 'yes') {
        const people = this.speaker?.store.profiles ?? [];
        const id = this.clearId ?? (people.length === 1 ? people[0].id : undefined);
        if (!id) this.host.narrate('我没分清是谁要删，请在设置里点对应的人删除吧。');
        else { this.clear(id); this.onVerified(!!this.speaker?.enrolled); this.host.narrate('好，已经删掉了。想再认识我的话，随时说“注册声纹”。'); }
      }
      else this.host.narrate('好，那我先留着。');
      return true;
    }
    if (ENROLL_CMD.test(text)) {
      void this.begin(NAME_IN_CMD.exec(text)?.[1] ?? `成员${(this.speaker?.store.profiles.length ?? 0) + 1}`); // 谁都可以让她记住自己的声音
      return true;
    }
    if (CLEAR_CMD.test(text) && this.speaker) {
      if (who === 'other') this.host.narrate('你的声音我还没记住，没有可删的。要删别人的，在设置的声纹里点删除就行。'); // 只删自己的：别人的声音在设置里删
      else { this.awaitingClear = true; this.clearId = speakerId; this.host.narrate('确定要删掉我记住的你的声音吗？说“确定”就删掉。'); }
      return true;
    }
    return false;
  }

  /** 开始声纹注册：她念一句，用户跟着念，共 5 句，最后让用户随便说一句验证。cancel 先结束当前这一轮 */
  async begin(name = `成员${(this.speaker?.store.profiles.length ?? 0) + 1}`, cancel?: () => void) {
    const host = this.host;
    if (!this.speaker) { if (!host.isActive) await host.start(); host.narrate('声纹功能还没有开启，需要先安装声纹模型。'); return; }
    if (!host.isActive) await host.start();
    cancel?.();
    this.result = undefined;
    // 同名就是同一个人重录：替换他原来的声纹；否则是新增一个人
    const same = this.speaker.store.profiles.find((p) => p.name === name);
    this.enroll = { enroller: this.speaker.newEnroller(), name, id: same?.id ?? `p${Date.now().toString(36)}`, stage: 'prompts', fails: 0 };
    this.push();
    host.setFollowup(ENROLL_FOLLOWUP_MS);
    host.armFollowup();
    const e = this.enroll.enroller;
    host.narrate(`好呀，我想认识一下你的声音，这样别人说话时我就不会搞混了。只在这台电脑上处理，不会上传。我念一句，你跟着念，一共五句。第一句：${e.current}`);
  }

  private end() {
    if (this.enroll) clearTimeout(this.enroll.timer);
    this.enroll = undefined;
    this.host.setFollowup(undefined);
    this.host.armFollowup();
  }

  private hear(text: string, window: Float32Array) {
    const en = this.enroll, host = this.host;
    if (!en || !this.speaker) return;
    host.armFollowup();
    if (/^(算了|取消|不录了|不用了|先不录)/.test(text.trim())) { this.cancel(); host.narrate('好，那先不录了。想录的时候跟我说“注册声纹”。'); return; }
    if (en.stage === 'verify') return this.verify(window);
    // 一句话可能被切成几段送来：攒起来，对得上就立刻判，否则等一会儿看还有没有下半句
    const buf = en.buf ?? (en.buf = { text: '', wins: [] });
    buf.text += text;
    buf.wins.push(window);
    en.heard = buf.text;
    this.push();
    clearTimeout(en.timer);
    if (this.overlap(buf.text) >= MATCH_NOW) this.judge();
    else en.timer = setTimeout(() => this.judge(), FRAGMENT_WAIT_MS);
  }

  private overlap(text: string): number {
    const en = this.enroll;
    if (!en) return 0;
    const strip = (t: string) => t.replace(/[\s，。！？、,.!?~～“”"']/g, '');
    const bigrams = (t: string) => new Set(Array.from({ length: Math.max(0, t.length - 1) }, (_, i) => t.slice(i, i + 2)));
    const w = bigrams(strip(en.enroller.current)), g = bigrams(strip(text));
    return [...w].filter((x) => g.has(x)).length / Math.max(1, w.size);
  }

  private verify(window: Float32Array) {
    const host = this.host;
    if (!this.speaker) return;
    const { verdict, profile } = this.speaker.identify(window);
    const name = this.enroll?.name ?? '你', id = this.enroll?.id;
    const ok = verdict.who === 'owner' && profile?.id === id;
    console.log(`[speaker] 注册验证：${verdict.who} ${verdict.score.toFixed(2)}${profile ? ` → ${profile.name}` : ''}`);
    this.end();
    this.onVerified(ok, id);
    if (ok) {
      this.result = { ok: true, text: `注册成功：认出你了，${name}（相似度 ${verdict.score.toFixed(2)}）。` };
      host.narrate(/^成员\d+$|^主人$/.test(name) ? `我认出你啦！想让我叫你什么，可以在设置的声纹里给自己改个名字。` : `我认出你啦，${name}！`);
    } else {
      this.result = { ok: true, text: `已保存，但验证那句没认出来（相似度 ${verdict.score.toFixed(2)}），可能环境有点吵，安静时可以重录。` };
      host.narrate('嗯……好像没太认出来，可能是这里有点吵。安静一点的时候，可以再跟我说“注册声纹”重录一次。');
    }
    this.push();
  }

  /** 判断攒下的这一句：念对了没、音频质量够不够，合格就入库 */
  private judge() {
    const en = this.enroll, host = this.host;
    if (!en || !this.speaker || !en.buf) return;
    const { text, wins } = en.buf;
    en.buf = undefined;
    const window = concat(wins);
    const fail = (hint: string) => {
      en.fails++;
      en.hint = hint;
      if (en.fails >= MAX_ENROLL_FAILS) { this.end(); this.result = { ok: false, text: '试了几次都没成功，换个安静的时间再来吧。' }; this.push(); host.narrate('看来现在不太方便，我们换个时间再录吧。'); return; }
      this.push();
      host.narrate(`${hint}再来一次：${en.enroller.current}`);
    };
    const overlap = this.overlap(text);
    if (overlap < 0.5) { fail('我没太听清。'); return; }
    const r = en.enroller.check(window);
    if (process.env.E2E_TRACE) console.log(`  [enroll] 窗口 ${(window.length / RATE).toFixed(2)}s 文字=${text} overlap=${overlap.toFixed(2)} → ${r.ok ? 'ok' : r.hint}`);
    if (!r.ok) { fail(r.hint); return; }
    en.enroller.accept(r.emb);
    en.fails = 0;
    en.hint = undefined;
    en.heard = undefined;
    if (!en.enroller.done) { this.push(); host.narrate(`好，第${en.enroller.index + 1}句：${en.enroller.current}`); return; }

    const { profile, looMean, noisy } = en.enroller.finish(en.name, en.id);
    this.speaker.saveProfile(profile);
    console.log(`[speaker] 已注册（${profile.embeddings.length} 个样本，留一验证 ${looMean.toFixed(2)}${noisy ? '，偏低' : ''}）`);
    en.stage = 'verify';
    this.push();
    host.narrate(`${noisy ? '录好了，不过周围好像有点吵，我可能认得不太准，安静的时候可以再录一次。' : '录好啦。'}现在你随便说一句话，我来试试能不能认出你。`);
  }
}
