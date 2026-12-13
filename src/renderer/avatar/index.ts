import { AnimeAvatar } from './anime';
import { ParticleAvatar } from './avatar';
import { DigitalAvatar } from './digital';
import { NeuralAvatar } from './neural';
import type { AvatarKind, AvatarOptions, AvatarRenderer } from './types';

export type { AvatarKind, AvatarOptions, AvatarRenderer } from './types';
export { DigitalAvatar } from './digital';

/** 创建形象。新增形象类型时在这里注册（例如 'vrm'） */
export function createAvatar(kind: AvatarKind, canvas: HTMLCanvasElement, opts: AvatarOptions = {}): AvatarRenderer {
  switch (kind) {
    case 'digital': {
      const poster = opts.character?.portrait ? `./avatar/assets/${opts.character.portrait}` : undefined;
      return new DigitalAvatar(canvas, opts.digital?.url, opts.digital?.audio ?? { play: () => {}, aheadMs: () => 0 }, opts.onMissing, poster, opts.onReady);
    }
    case 'anime':
      return new AnimeAvatar(canvas, opts.glow, opts.character, opts.onMissing);
    case 'particles':
      return new ParticleAvatar(canvas, opts.glow, !!opts.compact);
    case 'neural':
    default:
      return new NeuralAvatar(canvas, opts.glow, !!opts.compact);
  }
}
