// “没被要求就不执行”（离线）：拦住闲聊时的手滑，又不能误拦正常的叫法。npm run e2e intent-test
import { unrequested, GUARDED_TOOLS } from '../src/core/tools/intent';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };

// 一、该拦的：用户只是在回应、确认、闲聊（第一条是真实发生的：她因此把音量从 30% 调到了 10%）
const chat = ['OK，这两个确实是有的。', '嗯，好的。', '哦，原来是这样。', '知道了。', '对对对，就是这样。', '谢谢你啊。', '不是啊，你什么时候？', '等会。', '哈哈，真的吗', '我今天挺开心的'];
let blocked = 0, total = 0;
for (const tool of GUARDED_TOOLS) for (const t of chat) { total++; if (unrequested(tool, tool === 'system_control' ? { action: 'display_sleep' } : {}, t)) blocked++; else console.log(`  · 没拦住：${tool} ← 「${t}」`); }
check('闲聊、确认的话：所有会改状态的工具都拦住', blocked === total, `${blocked}/${total}`);
check('真实的那次：「OK，这两个确实是有的。」调音量被拦', !!unrequested('set_volume', { change: -20 }, 'OK，这两个确实是有的。 好的，你标记完成吧。'));
check('拦下时说清楚没执行、让模型直接回答', /没有执行/.test(unrequested('set_volume', {}, '嗯')!) && /直接用话回答/.test(unrequested('set_volume', {}, '嗯')!));

// 二、不该拦的：各种自然的叫法（误拦会让她显得不听话，这部分比上面更重要）
const ok: [string, any, string[]][] = [
  ['set_volume', { change: 10 }, ['大声点', '小声点', '声音太大了', '太吵了', '我听不清', '音量调到三十', '调到30%', '静音', '取消静音', '调小一点', '声音关小点', '小点声', '再大一点', '音量百分之五十']],
  ['system_control', { action: 'brightness', change: -15 }, ['亮度调低一点', '屏幕太亮了', '调暗一点', '亮一点', '把屏幕关了', '把屏幕点亮', '切到深色模式', '换成浅色', '我看个电影，别让电脑休眠', '可以休眠了', '打开系统的勿扰', '开专注模式']],
  ['media_control', { action: 'pause' }, ['暂停', '继续', '下一首', '上一首', '换一首', '别放了', '现在放的是什么歌', '把音乐关掉', '停一下', '这首歌叫什么']],
  ['play_music', {}, ['放点舒缓的音乐', '来首周杰伦的歌', '我想听晴天', '放首歌', '播放一下音乐']],
  ['switch_character', {}, ['换澈来陪我', '让南瓜出来', '我想跟艾薇聊聊', '换个角色', '叫澈过来']],
  ['set_switch', {}, ['以后别主动找我聊天', '开启每日简报', '到点别出声提醒了', '别做表情了', '不用联网', '对话时别压低音乐了', '关掉主动搭话']],
  ['set_self_mode', {}, ['切到工作台', '全屏', '退出全屏', '回到小助手', '开启免打扰', '你安静一会', '别打扰我了']],
  ['read_aloud', {}, ['把这本书读给我听', '继续读', '不读了', '念一下这个文档', '接着读']],
  ['add_reminder', {}, ['提醒我明天下午三点交周报', '记一下这周要把视频剪完', '加个待办', '半小时后提醒我拿快递']],
  ['update_reminder', {}, ['好的，你标记完成吧', '那个做完了', '推迟十分钟', '改到四点']],
  ['add_event', {}, ['下周三上午十点加个会', '约个会议', '明天下午有个安排']],
  ['look_at_screen', {}, ['这个是什么意思', '帮我看看这个报错', '屏幕上这段怎么翻译', '我选中的这段讲了啥', '你看看我现在在看的网页', '我复制的这句话对吗', '这篇文章讲了什么', '我在干嘛你知道吗', '上面写的是啥']],
];
let miss = 0, n = 0;
for (const [tool, args, said] of ok) for (const t of said) { n++; if (unrequested(tool, args, t)) { miss++; console.log(`  ✗ 误拦：${tool} ← 「${t}」`); } }
check('自然的叫法全部放行（没有误拦）', miss === 0, `${n - miss}/${n}`);

// 三、前一句里有意图（澄清、追问）时，当前这句简短回答也放行
check('她问“调到多少”，用户答“一半吧”：带上前一句就放行', !unrequested('set_volume', { level: 50 }, '一半吧 把音量调一下'));
check('读取类的工具不查（查电量、看亮度）', unrequested('system_control', { action: 'battery' }, '嗯') === undefined && unrequested('get_datetime', {}, '嗯') === undefined && unrequested('agenda', {}, '嗯') === undefined);
check('不在清单里的工具不拦（查询、浏览器等）', unrequested('browser_open', {}, '嗯') === undefined && unrequested('web_search', {}, '嗯') === undefined);

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
