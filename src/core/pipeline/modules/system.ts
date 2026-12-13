import { Notice, platform, type Battery, type KeepAwake, type SystemControl } from '../../platform';
import type { Tool } from '../../tools';
import type { SessionHost, SessionModule } from '../host';

/** 亮度“调高点 / 调低点”没说幅度时的步进（百分点） */
export const BRIGHTNESS_STEP = 15;
/** 防休眠没说多久时最多保持多久（免得忘了关一直亮着） */
export const KEEP_AWAKE_MAX_MIN = 8 * 60;

/** 用户确实说的是电脑系统的勿扰：提到系统、电脑、专注模式或“勿扰”（“免打扰”不算——没说系统的“免打扰”是她自己的） */
export const SAYS_SYSTEM_FOCUS = /(系统|电脑|专注|勿扰|macOS|Mac\b|苹果|菜单栏|月亮)/i;

/** 目标亮度（0..100）：level 优先于 change；结果夹在 5..100（0 会黑屏，用户多半不是这个意思） */
export function planBrightness(cur: number, a: { level?: number; change?: number }): number {
  let v = cur;
  if (typeof a.level === 'number' && Number.isFinite(a.level)) v = a.level;
  else if (typeof a.change === 'number' && Number.isFinite(a.change)) v = cur + a.change;
  return Math.max(5, Math.min(100, Math.round(v)));
}

export function describeBattery(b: Battery): string {
  if (!b.present) return b.onAC ? '这台电脑没有电池，一直插着电源。' : '读不到电池信息。';
  const [h, mm] = (b.remaining ?? '').split(':').map(Number);
  const left = b.remaining ? [h && `${h} 小时`, mm && `${mm} 分钟`].filter(Boolean).join(' ') : '';
  if (b.charging) return `电量 ${b.percent}%，正在充电${left ? `，大约 ${left}充满` : ''}。`;
  if (b.onAC) return `电量 ${b.percent}%，插着电源${b.percent! >= 100 ? '，已经充满' : '（没在充电）'}。`;
  return `电量 ${b.percent}%，用的是电池${left ? `，大约还能用 ${left}` : ''}。`;
}

/**
 * 系统控制：亮屏、关屏、防休眠（问得出还剩多久）、亮度、深色 / 浅色模式、电量、系统勿扰。
 * 怎么做由平台层给（platform/<系统>/system.ts）；这里管判断和怎么说。每次操作读回真实状态再报告。
 */
export class SystemModule implements SessionModule {
  private awake?: { handle: KeepAwake; until?: number };
  /** 开系统勿扰时顺带开了她自己的免打扰：关系统勿扰时再一起关（用户本来就开着的不动） */
  private dndByFocus = false;

  /** sys 能换成假的（测试用）；平台没有系统控制就不给工具 */
  constructor(private host: SessionHost, private sys: SystemControl | undefined = platform().system) {}

  tools(): Tool[] { return this.sys ? [this.tool(this.sys)] : []; }

  status() {
    const a = this.awake;
    if (!a) return undefined;
    return a.until ? `你正在让电脑保持唤醒（不休眠、不熄屏），还剩约 ${Math.max(1, Math.round((a.until - Date.now()) / 60_000))} 分钟（用户说“可以休眠了”用 system_control allow_sleep）` : '你正在让电脑保持唤醒（不休眠、不熄屏），没设时长';
  }

  dispose() { this.stopAwake(); }

  private stopAwake() {
    const a = this.awake;
    this.awake = undefined;
    a?.handle.stop();
    return !!a;
  }

  private keepAwake(sys: SystemControl, minutes?: number): string {
    this.stopAwake();
    const min = Math.max(1, Math.min(KEEP_AWAKE_MAX_MIN, Math.round(minutes ?? KEEP_AWAKE_MAX_MIN)));
    const entry = { handle: sys.keepAwake!(min), until: Date.now() + min * 60_000 };
    this.awake = entry;
    entry.handle.onEnd(() => { if (this.awake === entry) this.awake = undefined; });
    return minutes ? `好，接下来 ${min} 分钟电脑不会休眠、屏幕也不会熄灭。` : `好，电脑会一直保持唤醒（最长 ${min / 60} 小时，到时自动恢复），想恢复正常随时说。`;
  }

  private async brightness(b: NonNullable<SystemControl['brightness']>, a: { level?: number; change?: number }): Promise<string> {
    const before = await b.read();
    if (a.level === undefined && a.change === undefined) return `现在屏幕亮度是 ${before}%。`;
    const target = planBrightness(before, a);
    if (target === before) return `亮度已经是 ${before}%${target >= 100 ? '，最亮了' : target <= 5 ? '，再暗就看不见了' : ''}。`;
    const after = await b.set(target);
    return `屏幕亮度从 ${before}% 调到了 ${after}%。`;
  }

  /** 系统的勿扰 / 专注模式。用户没明确说系统就不动；开了顺带开她自己的免打扰 */
  private async focus(sys: SystemControl, on: boolean): Promise<string> {
    // 硬规则：“免打扰”有两种意思，模型有时会选错（实测豆包对没说“系统”的“开启免打扰”误选过）。用户没提系统，就不动系统
    if (!SAYS_SYSTEM_FOCUS.test(this.host.turnText)) {
      return '没有执行：用户这句话里没有说是电脑系统的勿扰（没提系统、电脑、专注模式、勿扰）。他说的“免打扰”是你自己的免打扰，请改用 set_self_mode 的 dnd 来开 / 关；只有他明确说系统的勿扰时才用这个。';
    }
    const done = await sys.focus!(on);
    const sw = this.host.switches;
    let also = '';
    if (on && !sw.get('dnd')) { sw.set('dnd', true); this.dndByFocus = true; also = '我自己的免打扰也一起开了（我不会主动打扰你），'; }
    if (!on && this.dndByFocus) { sw.set('dnd', false); this.dndByFocus = false; also = '我自己的免打扰也一起关了，'; }
    return `${done}${also}注意：系统读不到勿扰当前是开还是关，这是运行了快捷指令的结果。`;
  }

  private async appearance(ap: NonNullable<SystemControl['appearance']>, mode: 'dark' | 'light' | 'toggle'): Promise<string> {
    const before = await ap.isDark();
    const want = mode === 'toggle' ? !before : mode === 'dark';
    if (want === before) return `现在本来就是${before ? '深色' : '浅色'}模式。`;
    await ap.setDark(want);
    const after = await ap.isDark();
    return after === want ? `已切换到${after ? '深色' : '浅色'}模式。` : `发出了切换指令，但读回来还是${after ? '深色' : '浅色'}模式，可能没生效。`;
  }

  private tool(sys: SystemControl): Tool {
    return {
      name: 'system_control',
      description:
        '控制这台电脑：wake_display 点亮屏幕；display_sleep 关掉屏幕（设了密码就等于锁屏）；keep_awake 让电脑保持唤醒、不熄屏（minutes 可选，不给就一直保持到用户说可以休眠，最长 8 小时）；allow_sleep 恢复正常休眠；' +
        'brightness 屏幕亮度（level 0–100 设定；change 相对调整，“调高点”+15、“调低点”-15；都不给就是查看）；appearance 外观（mode：dark 深色、light 浅色、toggle 切换）；battery 查电量；' +
        'focus_on / focus_off 打开 / 关闭**电脑系统**的勿扰（专注）模式，就是菜单栏里的月亮图标——用户说“系统的免打扰 / 勿扰 / 专注模式”时用这个；这和你自己的免打扰（set_self_mode 的 dnd，只是你不主动开口）是两回事。结果是读回的真实状态。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['wake_display', 'display_sleep', 'keep_awake', 'allow_sleep', 'brightness', 'appearance', 'battery', 'focus_on', 'focus_off'] },
          minutes: { type: 'number', description: 'keep_awake 保持多少分钟' },
          level: { type: 'number', description: 'brightness 目标亮度 0–100' },
          change: { type: 'number', description: 'brightness 相对调整，正数调亮' },
          mode: { type: 'string', enum: ['dark', 'light', 'toggle'], description: 'appearance 外观' },
        },
        required: ['action'],
      },
      risk: 'safe',
      title: (a) => ({ wake_display: '点亮屏幕', display_sleep: '关掉屏幕', keep_awake: a.minutes ? `保持唤醒 ${a.minutes} 分钟` : '保持唤醒', allow_sleep: '恢复休眠', brightness: a.level !== undefined ? `亮度调到 ${a.level}%` : a.change ? `亮度${a.change > 0 ? '调高' : '调低'}` : '查看亮度', appearance: a.mode === 'dark' ? '深色模式' : a.mode === 'light' ? '浅色模式' : '切换外观', battery: '查看电量', focus_on: '打开系统勿扰', focus_off: '关闭系统勿扰' } as Record<string, string>)[a.action] ?? '系统控制',
      run: async (a) => {
        const no = `${platform().label} 上还不支持这个操作。`;
        try {
          switch (a.action) {
            case 'wake_display':
              if (!sys.wakeDisplay) return no;
              await sys.wakeDisplay();
              return '屏幕已经点亮。';
            case 'display_sleep':
              if (!sys.sleepDisplay) return no;
              await sys.sleepDisplay();
              return '屏幕已经关掉了（设置了密码的话，回来要先解锁）。';
            case 'keep_awake': return sys.keepAwake ? this.keepAwake(sys, typeof a.minutes === 'number' && a.minutes > 0 ? a.minutes : undefined) : no;
            case 'allow_sleep': return this.stopAwake() ? '好，电脑恢复正常休眠了。' : '本来就是正常休眠，没有在保持唤醒。';
            case 'brightness': return sys.brightness ? await this.brightness(sys.brightness, { level: a.level, change: a.change }) : no;
            case 'appearance': return sys.appearance ? await this.appearance(sys.appearance, a.mode === 'dark' || a.mode === 'light' ? a.mode : 'toggle') : no;
            case 'battery': return sys.battery ? describeBattery(await sys.battery()) : no;
            case 'focus_on': case 'focus_off':
              if (!sys.focus) return no;
              return await this.focus(sys, a.action === 'focus_on');
            default: return `不认识的操作：${a.action}`;
          }
        } catch (e) {
          if (e instanceof Notice) return e.message; // 缺权限、没装小工具：原样告诉模型
          throw e;
        }
      },
    };
  }
}
