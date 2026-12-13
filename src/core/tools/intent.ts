/**
 * 会改变电脑状态的操作，执行前核对“用户这句话里有没有提到相关的事”。
 *
 * 为什么需要：模型（实测豆包约 9%）对一句纯确认、闲聊的话，偶尔会自作主张调一个不相关的工具——
 * 有一次用户只说了“OK，这两个确实是有的”，她就把系统音量从 30% 调到了 10%。这种手滑靠提示词压不住
 * （加了“只在明确叫你做事时才调用”，手滑率没变，只是换了花样），所以在代码里兜底：没提到相关的内容就拦下。
 *
 * 判断得宽：这里只是拦住“完全没提到”的手滑，不是替用户理解意图；宁可放过，不要误拦（误拦会让用户觉得她不听话）。
 */

const VOLUME = /(音量|声音|声儿|大声|小声|大点声|小点声|轻点|轻一点|静音|吵|响|听不|听得|太大|太小|大点|小点|高点|低点|大一点|小一点|调小|调大|调高|调低|调到|调整|百分之|%|[0-9０-９]|消音|闭嘴|安静)/;
const SYSTEM = /(屏幕|屏|亮度|亮|暗|深色|浅色|暗色|外观|主题|模式|休眠|睡眠|睡|唤醒|熄|点亮|电量|电池|充电|勿扰|专注|电脑|别让|保持|防|关了|关掉|关闭|打开|开启)/;
const MEDIA = /(暂停|继续|播放|放|下一首|上一首|切歌|换一首|换首|停|别放|关掉|音乐|歌|曲|声音|歌名|什么歌|在听|听|播)/;
const CHARACTER = /(换|切换|切到|让.{1,4}(来|出来|陪)|叫.{1,4}来|想(跟|和|找).{0,4}(聊|说)|出来|来陪|艾薇|澈|南瓜|角色)/;
const SWITCH = /(别|不要|不用|不想|打开|关掉|关闭|开启|启用|停用|以后|取消|恢复|主动|简报|提醒|表情|联网|上网|搜索|压低|让路|避让|打扰|功能|开关|设置)/;
const SELF_MODE = /(模式|全屏|小助手|工作台|窗口|免打扰|勿扰|打扰|安静|别主动|不要主动|缩小|变大|悬浮|退出)/;
const READ = /(读|念|朗读|听书|书|文档|继续|停|不读|接着|下一页|翻)/;
const AGENDA = /(提醒|待办|日程|安排|任务|记一下|记下|记个|加个|添加|完成|做完|标记|推迟|延后|改到|改成|取消|删|会议|开会|点钟|分钟)/;
/** 看屏幕不改状态，但是隐私：只在用户的话指着眼前的东西时看 */
const SCREEN = /(这个|这段|这句|这里|这儿|这张|这篇|这页|这一|这些|这块|这行|那个|那段|那句|屏|窗口|画面|界面|看看|看一下|看下|瞧|瞅|选中|选的|圈的|复制|剪贴板|粘贴|报错|错误|弹窗|提示框|页面|网页|文章|代码|表格|上面|下面|写的|啥意思|什么意思|翻译|在干嘛|在干什么|在做什么|在看|在用|眼前|访达|文件|能看到|看得到|看得见|能看见|看到我)/;
/** 一起看：开始、结束都要用户提到看、陪着、不用了这类 */
const WATCH = /(看|瞧|瞅|盯|陪|一起|帮我|不用|别|停|好了|就这样|结束|关|算了|够了|行了|屏)/;

/** 每个会改状态的工具对应的“相关说法”；只查这些，其余工具（查询、读取）不拦 */
const GUARDS: Record<string, { re: RegExp; what: string; skipActions?: string[] }> = {
  set_volume: { re: VOLUME, what: '音量' },
  system_control: { re: SYSTEM, what: '屏幕、休眠、亮度、外观这类系统设置', skipActions: ['battery'] },
  media_control: { re: MEDIA, what: '播放控制' },
  play_music: { re: MEDIA, what: '放音乐' },
  switch_character: { re: CHARACTER, what: '换角色' },
  set_switch: { re: SWITCH, what: '开关你的某项能力' },
  set_self_mode: { re: SELF_MODE, what: '窗口模式、全屏、免打扰' },
  read_aloud: { re: READ, what: '朗读' },
  add_reminder: { re: AGENDA, what: '提醒、日程' },
  update_reminder: { re: AGENDA, what: '提醒、日程' },
  add_event: { re: AGENDA, what: '提醒、日程' },
  look_at_screen: { re: SCREEN, what: '屏幕上的东西' },
  watch_screen: { re: WATCH, what: '一起看屏幕' },
};

/** 没被要求却想执行：返回给模型的说明（没执行）；没问题返回 undefined。text 是用户这一句加上前一句（澄清、追问时意图常在上一句） */
export function unrequested(tool: string, args: any, text: string): string | undefined {
  const g = GUARDS[tool];
  if (!g || (g.skipActions && g.skipActions.includes(String(args?.action ?? '')))) return undefined;
  if (g.re.test(text)) return undefined;
  return `没有执行：用户这句话里没有提到${g.what}，他多半只是在回应你。请直接用话回答他，不要调用这个工具；如果你觉得他其实想做这件事，先问一句再做。`;
}

/** 受这道检查管着的工具（测试用） */
export const GUARDED_TOOLS = Object.keys(GUARDS);
