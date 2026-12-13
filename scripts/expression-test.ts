// 表情标签与心情底色（离线）：npm run e2e expression-test
import { ExpressionTags, forSpeech, stripMarkup, moodExpression, toExpression, expressionGuide, EXPRESSION_IDS, EXPRESSIONS, EXPRESSION_TONES, toneOf, type TagPart } from '../src/shared/expressions';
import { asrContextString } from '../src/core/volc/asr';
import { CHARACTERS } from '../src/shared/characters';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };
const run = (chunks: string[]) => {
  const f = new ExpressionTags();
  let text = '';
  const tags: string[] = [];
  for (const c of chunks) { const r = f.push(c); text += r.text; tags.push(...r.tags); }
  text += f.flush();
  return { text, tags: tags.join(',') };
};

let r = run(['〔开心〕太好了！']);
check('开头的标签摘掉、交给形象', r.text === '太好了！' && r.tags === '开心', JSON.stringify(r));
r = run(['〔', '开', '心〕', '太好', '了']);
check('标签被拆成几段流式到达也能摘掉', r.text === '太好了' && r.tags === '开心', JSON.stringify(r));
r = run(['好呀〔调皮〕给你做个鬼脸']);
check('句中的标签也摘掉', r.text === '好呀给你做个鬼脸' && r.tags === '调皮', JSON.stringify(r));
r = run(['〔鬼脸〕嘿嘿']);
check('别名换成规定的表情', r.tags === '调皮', JSON.stringify(r));
r = run(['〔不存在的表情〕嗯']);
check('不认识的标签也不念出来', r.text === '嗯' && r.tags === '', JSON.stringify(r));
r = run(['这是〔一段认不出的括号里的文字〕吧']);
check('30 字以内认不出的〔〕当成动作神态，不念', r.text === '这是吧', JSON.stringify(r));
r = run(['说完了〔开']);
check('结尾残留的半个标签当普通文字放出', r.text === '说完了〔开', JSON.stringify(r));
r = run(['[沉默]']);
check('“[沉默]”不受影响（主动开口靠它判断）', r.text === '[沉默]');

// 语气和停顿：按顺序拆成文字和标签（语音要知道在哪两句之间换语气）
const parts = (chunks: string[]) => { const f = new ExpressionTags(); const out: TagPart[] = []; for (const c of chunks) out.push(...f.pushParts(c)); const rest = f.flush(); if (rest) out.push({ text: rest }); return out; };
const show = (ps: TagPart[]) => ps.map((p) => ('text' in p ? p.text : `[${p.tag.id ?? ''}|${p.tag.tone ?? ''}|${p.tag.pauseMs ?? ''}]`)).join('');
let ps = parts(['〔害羞｜小声，有点不好意思〕其实吧……〔停顿〕我也有点想你。']);
check('〔表情｜语气〕拆出表情和语气', show(ps) === '[害羞|小声，有点不好意思|]其实吧……[||700]我也有点想你。', show(ps));
ps = parts(['好呀〔开', '心：笑着说〕', '那就这么定了']);
check('带语气的标签被拆开流式到达、用冒号分隔也认', show(ps) === '好呀[开心|笑着说|]那就这么定了', show(ps));
ps = parts(['〔小声｜悄悄地说〕别告诉别人']);
check('只有语气、前面不是表情也认语气', show(ps) === '[|悄悄地说|]别告诉别人', show(ps));
ps = parts(['〔系统标注，不是用户说的：现在是11月5日晚上 21:00，距上次说话过了大约 3 小时〕你好']);
check('很长的系统标注不当成语气', show(ps).startsWith('〔系统标注'), show(ps));
const voices = (ps: TagPart[]) => ps.map((p) => ('text' in p ? p.text : p.tag.voice !== undefined ? `<${p.tag.voice}>` : '[]')).join('');
ps = parts(['好呀，给你讲个故事。〔声音:老爷爷〕很久很久以前', '啊……〔声音：艾', '薇〕讲完啦']);
check('〔声音:名字〕拆成换声音的标签（流式、全角冒号也认），不念', voices(ps) === '好呀，给你讲个故事。<老爷爷>很久很久以前啊……<艾薇>讲完啦', voices(ps));
ps = parts(['〔音色｜小女孩〕爷爷！〔声音〕嗯']);
check('音色也认；只写“声音”没写名字不算换声音', voices(ps) === '<小女孩>爷爷！[]嗯' || voices(ps) === '<小女孩>爷爷！嗯', voices(ps));
// 模型写错了收尾的括号（实际出现过：“好，那就去吧。\n\n〔平静］明天睡饱了再来找我”）：照样当标签，不念、不进字幕
{
  const p = parts(['好，那就去吧。\n\n〔平静］明天睡饱了', '再来找我。']);
  const text = p.map((x) => ('text' in x ? x.text : '')).join('');
  check('〔平静］（收尾括号写错）也当标签', !text.includes('平静') && p.some((x) => 'tag' in x && x.tag.id === '平静'), JSON.stringify(p));
  const q = parts(['〔开心', '｜轻快]', '好呀']);
  check('〔开心｜轻快]（分两段到、收尾写成半角）也当标签', q.length === 2 && 'tag' in q[0] && q[0].tag.id === '开心' && 'text' in q[1] && q[1].text === '好呀', JSON.stringify(q));
  const r = parts(['［害羞］嗯']);
  check('全角方括号［害羞］也当标签', r.length === 2 && 'tag' in r[0] && r[0].tag.id === '害羞', JSON.stringify(r));
  const t = parts(['他说[这个链接]打不开']);
  check('普通文字里的方括号照常保留', t.length === 1 && 'text' in t[0] && t[0].text === '他说[这个链接]打不开', JSON.stringify(t));
}

const vparts = (chunks: string[]) => { const f = new ExpressionTags(['老爷爷', '小女孩', '艾薇']); const out: TagPart[] = []; for (const c of chunks) out.push(...f.pushParts(c)); const rest = f.flush(); if (rest) out.push({ text: rest }); return out; };
ps = vparts(['网拉上来了。〔老爷爷｜慢悠悠〕你走吧。〔艾薇〕他回家了。']);
check('〔声音名〕〔声音名｜说明〕也当换声音', voices(ps) === '网拉上来了。<老爷爷>你走吧。<艾薇>他回家了。', voices(ps));
ps = vparts(['小金鱼说：（小女', '孩｜细细软软）放了我吧！（笑）真好（不过）']);
check('圆括号里开头是声音名才当换声音（流式也认），别的圆括号原样留着', voices(ps) === '小金鱼说：<小女孩>放了我吧！（笑）真好（不过）', voices(ps));
ps = parts(['（老爷爷）你好']);
check('没配声音时圆括号一律不动', voices(ps) === '（老爷爷）你好', voices(ps));
ps = parts(['〔声音:反派｜傲慢，拖长了音〕哼。']);
check('〔声音:名字｜说明〕声音只取名字', ps.some((p) => 'tag' in p && p.tag.voice === '反派' && p.tag.tone === '傲慢，拖长了音'), JSON.stringify(ps));
r = run(['[开心]你是肥肥呀！[停顿]你在广州工作。']);
check('方括号的表情、停顿也摘掉、不念（南瓜常写成 [开心]）', r.text === '你是肥肥呀！你在广州工作。' && r.tags === '开心', JSON.stringify(r));
r = run(['好呀[开', '心]那就这么定了【难过】唉']);
check('方括号标签拆开流式到达、全角【】也认', r.text === '好呀那就这么定了唉' && r.tags === '开心,难过', JSON.stringify(r));
r = run(['[注意]这个文件[1]很重要，见[链接](http://x)']);
check('不是表情的方括号原样留着', r.text === '[注意]这个文件[1]很重要，见[链接](http://x)', JSON.stringify(r));
r = run(['〔担心｜轻轻地、慢一点〕早点睡吧']);
check('旧接口 push 照常给出表情、摘掉语气', r.text === '早点睡吧' && r.tags === '担心', JSON.stringify(r));
check('写了语气时带上表情的情绪', toneOf({ id: '担心', tone: '轻轻地' }) === '担心的情绪，轻轻地' && toneOf({ id: '平静', tone: '慢一点' }) === '慢一点' && toneOf({ tone: '悄悄地' }) === '悄悄地');
check('只写表情用默认语气，平静和停顿没有指令', toneOf({ id: '难过' }) === EXPRESSION_TONES.难过 && toneOf({ id: '平静' }) === undefined && toneOf({ pauseMs: 700 }) === undefined);
check('除了平静，每个表情都有默认语气', EXPRESSION_IDS.filter((id) => id !== '平静').every((id) => !!EXPRESSION_TONES[id]) && !EXPRESSION_TONES.平静);
check('只开语气时说明里不提做鬼脸', !expressionGuide('', { expressions: false, tone: true }).includes('鬼脸') && expressionGuide('', { expressions: false, tone: true }).includes('〔停顿〕'));
check('只开表情时说明里不教语气', !expressionGuide('', { expressions: true, tone: false }).includes('〔停顿〕'));
check('都关时没有说明', expressionGuide('', { expressions: false, tone: false }) === '');

// 识别上下文
const ctx = JSON.parse(asrContextString({ hotwords: ['澈', '南瓜', '澈', ' '], dialog: ['南瓜：要继续讲吗？', '用户：好'] }));
check('识别上下文：热词去重、去空', JSON.stringify(ctx.hotwords) === JSON.stringify([{ word: '澈' }, { word: '南瓜' }]), JSON.stringify(ctx));
check('识别上下文：对话按给的顺序（新的在前）', ctx.context_type === 'dialog_ctx' && ctx.context_data[0].text === '南瓜：要继续讲吗？');
const big = JSON.parse(asrContextString({ hotwords: Array.from({ length: 40 }, (_, i) => `词语${i}`), dialog: Array.from({ length: 40 }, (_, i) => `第${i}句`.repeat(10)) }));
check('识别上下文：热词和对话都截在限制以内', big.hotwords.length <= 20 && big.context_data.length <= 20 && JSON.stringify(big.context_data).length < 2000, `${big.hotwords.length} 个热词，${big.context_data.length} 句`);
check('识别上下文：都没有时是空对象', asrContextString({}) === '{}');

check('平常心情是平静', moodExpression({}, 70) === '平静');
check('开心多了是开心', moodExpression({ 开心: .5 }, 75) === '开心');
check('低落最强时是难过', moodExpression({ 开心: .4, 低落: .6 }, 60) === '难过');
check('心疼和担心都显示担心', moodExpression({ 心疼: .5 }, 70) === '担心' && moodExpression({ 担心: .5 }, 70) === '担心');
check('整体情绪很低也是难过', moodExpression({}, 40) === '难过');
check('每个表情都有完整定义', EXPRESSION_IDS.every((id) => toExpression(id) === id && EXPRESSIONS[id].marks));

check('每个角色都有自己的表情风格', Object.values(CHARACTERS).every((c) => c.expressionStyle.length > 10));
check('澈的风格是克制的', CHARACTERS.che.expressionStyle.includes('克制'));
check('表情说明里带上角色风格', expressionGuide(CHARACTERS.che.expressionStyle).endsWith(CHARACTERS.che.expressionStyle));

// 不该念出来的
{
  const r = run(['你这么晚还没睡，就是来找我的吗？〔轻轻', '蹭了你一下〕嘿嘿', '〔轻轻晃了晃圆滚滚的小身子〕']);
  check('认不出的〔动作〕不念、不进字幕', r.text === '你这么晚还没睡，就是来找我的吗？嘿嘿', r.text);
  const long = run(['〔系统标注，不是用户说的：现在是11月7日凌晨 02:01，距上次说话过了大约 3 小时〕好']);
  check('很长的方括号（系统标注这类）原样留着', long.text.startsWith('〔系统标注'), long.text);
  check('Markdown 星号、井号、emoji 去掉', stripMarkup('**重点**是这个🥺 #标题 `x` 👍🏻') === '重点是这个 标题 x ', JSON.stringify(stripMarkup('**重点**是这个🥺 #标题 `x` 👍🏻')));
  check('被拆开的 ** 也去掉', stripMarkup('*') + stripMarkup('*加粗*') + stripMarkup('*') === '加粗');
  check('列表符号去掉', stripMarkup('好的：\n- 第一条\n• 第二条') === '好的：\n第一条\n第二条');
  check('括号里的动作念的时候去掉', forSpeech('谢谢你呀（害羞地捂脸）真的') === '谢谢你呀真的' && forSpeech('好呀(笑)') === '好呀', forSpeech('谢谢你呀（害羞地捂脸）真的'));
  check('括号里的正常补充保留', forSpeech('提前半小时（1点半）提醒你') === '提前半小时（1点半）提醒你' && forSpeech('兰小欢（复旦的老师）写的') === '兰小欢（复旦的老师）写的');
  check('中文、标点、～ 不受影响', stripMarkup('好嘞～那咱接着唠！100%没问题。') === '好嘞～那咱接着唠！100%没问题。');
}

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
