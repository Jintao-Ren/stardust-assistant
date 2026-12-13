import { CHARACTERS, findCharacter, type CharacterId } from '../../../shared/characters';
import type { WindowMode } from '../../../shared/types';
import type { Tool } from '../../tools';
import { NEEDS_RESTART, SWITCHES, SWITCH_KEYS, switchKeyOf } from '../switches';
import type { SessionHost, SessionModule } from '../host';

/** 主干提供给“她自己”的几件事：现在是谁、自身状态、换角色（这一轮说完再换） */
export interface SelfControl {
  characterId(): CharacterId;
  selfStatus(): string;
  requestSwitch(id: CharacterId): void;
}

/** 她自己：换角色、切换显示模式 / 全屏 / 免打扰、用语音开关各项能力 */
export class SelfModule implements SessionModule {
  constructor(private host: SessionHost, private self: SelfControl) {}

  tools(): Tool[] { return [this.switchCharacterTool(), this.selfModeTool(), this.switchesTool()]; }

  /** 让模型能换角色。真正的切换在这一轮道别的话播完之后 */
  private switchCharacterTool(): Tool {
    const names = Object.values(CHARACTERS).map((c) => c.name).join('、');
    return {
      name: 'switch_character',
      description: `换一个角色来陪用户（可选：${names}）。用户说“换X来”“让X出来”“我想跟X聊”时使用。换上的角色有自己的声音、性格和记忆，会自己打招呼。`,
      parameters: { type: 'object', properties: { character: { type: 'string', description: `角色名字：${names}` } }, required: ['character'] },
      risk: 'safe',
      title: (a) => `换成${a.character ?? ''}`,
      run: async (a) => {
        const c = findCharacter(String(a.character ?? ''));
        if (!c) return `没有叫“${a.character}”的角色，现在可以选：${names}。`;
        if (c.id === this.self.characterId()) return `你现在就是${c.name}，不用换。`;
        this.self.requestSwitch(c.id);
        return `好，这句话说完就换成${c.name}，${c.name}会自己打招呼。现在只用一句很短的话交接，比如“好，让${c.name}来陪你”，别的都不要说，也不要再调用工具。`;
      },
    };
  }

  private selfModeTool(): Tool {
    return {
      name: 'set_self_mode',
      description: '切换你自己的显示与打扰方式。mode：compact=小助手模式（桌面角落的悬浮小窗），bench=工作台模式（大窗口）；fullscreen：工作台全屏 / 退出全屏（小助手模式下要全屏会先切到工作台）；dnd：你自己的免打扰（开启后你不再主动开口，被叫到照常回应；**不影响电脑系统的勿扰 / 专注模式**，那个用 system_control 的 focus_on / focus_off）。只传要改的项。结果里是切换后读回的真实状态。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['compact', 'bench'], description: 'compact 小助手 / bench 工作台' },
          fullscreen: { type: 'boolean', description: 'true 全屏，false 退出全屏' },
          dnd: { type: 'boolean', description: '你自己的免打扰：true 开启（不主动开口），false 关闭' },
        },
      },
      risk: 'safe',
      title: (a) => [a.mode === 'compact' ? '切到小助手' : a.mode === 'bench' ? '切到工作台' : '', a.fullscreen === true ? '全屏' : a.fullscreen === false ? '退出全屏' : '', a.dnd === true ? '开启她的免打扰' : a.dnd === false ? '关闭她的免打扰' : ''].filter(Boolean).join('，') || '查看自身状态',
      run: async (a: { mode?: WindowMode; fullscreen?: boolean; dnd?: boolean }) => {
        if (typeof a.dnd === 'boolean') this.host.switches.set('dnd', a.dnd);
        if (a.mode !== undefined || a.fullscreen !== undefined) {
          const app = this.host.opts.app;
          if (!app) throw new Error('当前环境没有窗口，不能切换显示模式');
          if (a.mode === 'compact' || a.mode === 'bench') await app.setMode(a.mode);
          if (typeof a.fullscreen === 'boolean') await app.setFullscreen(a.fullscreen);
        }
        return `现在：${this.self.selfStatus()}。`;
      },
    };
  }

  /** 用语音开关能力（“以后别主动跟我说话”“开启每日简报”“别做表情了”），记住设置 */
  private switchesTool(): Tool {
    const sw = this.host.switches;
    const list = SWITCH_KEYS.map((k) => `${k}=${SWITCHES[k].label}（${SWITCHES[k].hint}）`).join('；');
    return {
      name: 'set_switch',
      description: `打开或关闭你的某项能力，设置会一直记住。用户说“以后别主动找我聊天”“开启每日简报”“别做表情了”“不用联网”这类话时用。可选：${list}。只在用户明确要求时改。`,
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', enum: SWITCH_KEYS, description: '开关名' }, on: { type: 'boolean', description: 'true 打开，false 关闭' } },
        required: ['name', 'on'],
      },
      risk: 'safe',
      title: (a) => { const k = switchKeyOf(String(a.name ?? '')); return `${a.on ? '打开' : '关闭'}${k ? SWITCHES[k].label : a.name ?? ''}`; },
      run: async (a) => {
        const key = switchKeyOf(String(a.name ?? ''));
        if (!key) return `没有叫“${a.name}”的开关。可选：${SWITCH_KEYS.map((k) => SWITCHES[k].label).join('、')}。`;
        const label = SWITCHES[key].label;
        if (!sw.set(key, !!a.on)) return `${label}本来就是${a.on ? '开' : '关'}着的。`;
        return `已${a.on ? '打开' : '关闭'}${label}，会一直记住。${NEEDS_RESTART.has(key) ? '这句话说完后生效。' : ''}现在的开关：${sw.describe()}。`;
      },
    };
  }
}
