import { CHARACTERS, DEFAULT_CHARACTER, type Character } from '../../shared/characters';

/** 用户说的话、她要说的话的文字判断：纯函数，测试里直接用 */

/** 让她回到待命的说法 */
export const DISMISS = /^(没事了?|没事儿了?|退下吧?|再见|拜拜|好了?[，,]?没事了?|不用了|先这样吧?|你先休息吧?)[。！!.~～]*$/;

/** 只有招呼/名字（“你好，艾薇”）：用户多半还要接着说，等一等再应 */
const greeting = (c: Character) => new RegExp(`^(你好呀?|您好|嗨|嘿|哈喽|哈啰|喂|hi|hello|hey)?[，,、\\s]*${c.callPattern}?[，,。！!？?~～\\s]*$`, 'i');
export const isGreeting = (t: string, c: Character = CHARACTERS[DEFAULT_CHARACTER]) => !!t.trim() && greeting(c).test(t.trim());

/** 把累积文本切出可以送去合成的一段：优先在标点处断，没有标点但够长也送 */
export function takeFlushable(buf: string): number {
  const m = /^[\s\S]*[。！？!?；;\n]/.exec(buf) ?? /^[\s\S]*[，,、：:]/.exec(buf);
  if (m && m[0].length >= 4) return m[0].length;
  return buf.length >= 16 ? buf.length : 0;
}

/** 识别“可以/好的”还是“不要/取消”，听不出来返回 undefined */
export function classifyReply(text: string): 'yes' | 'no' | undefined {
  const t = text.replace(/[\s，。！？、,.!?~～]/g, '').toLowerCase();
  if (!t || t.length > 12) return undefined;
  if (/(不|别|取消|算了|停|拒绝|否|没必要)/.test(t)) return 'no';
  if (/^(好|行|可以|确认|确定|同意|没问题|对|是|嗯|ok|okay|执行|开始|去吧|做吧|整理吧|来吧|批准|删吧|删掉)/.test(t)) return 'yes';
  return undefined;
}

/**
 * 听到的这句是不是她自己刚说的话（扬声器漏进麦克风的回声）：去掉标签和标点后，整句出现在她刚说的话里，
 * 或者（4 个字以上时）七成以上的两字片段都出现在里面，就算回声。陪伴模式一直开着麦，靠它防止她把自己的话当成用户说的、打断自己
 */
export function isEchoOf(heard: string, said: string): boolean {
  const n = (x: string) => x.replace(/〔[^〕]*〕/g, '').replace(/[\s，。！？、,.!?~～…：:；;“”"'‘’（）()]/g, '');
  const h = n(heard), s = n(said);
  if (h.length < 2 || !s) return false;
  if (s.includes(h)) return true;
  if (h.length < 4) return false;
  let hit = 0;
  for (let i = 0; i < h.length - 1; i++) if (s.includes(h.slice(i, i + 2))) hit++;
  return hit / (h.length - 1) >= 0.7;
}

/** 用户说要走了（去睡、拜拜、先下了……） */
export const isLeaving = (text: string) => /(去睡|睡了|睡觉了|拜拜|再见|先走|先下|下线|先忙|回头聊|明天聊|改天聊|晚安|撤了|溜了|886)/.test(text);
/** 她的回答是在道别（晚安、快去睡吧、明天见……） */
export const isFarewell = (reply: string) => /(晚安|拜拜|再见|快去睡|去睡吧|早点睡|好好睡|明天见|回头见|下次见|做个好梦|路上小心|快去吧)/.test(reply.replace(/〔[^〕]*〕/g, ''));
