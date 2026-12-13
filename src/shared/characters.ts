/** 可切换的角色：名字、人设、唤醒词、形象素材。主进程与渲染进程共用，不依赖任何运行时 API。 */
export type CharacterId = 'ivy' | 'che' | 'nangua' | 'wen';

/** 表情图（3 列 × 2 行）里局部叠加层的位置，单位是单格（418×627）内的像素 */
export interface AnimeGeometry {
  /** 闭眼层：从“闭眼”格（第 2 行第 2 列）截取，dx/dy 是源图相对目标的偏移 */
  eyes: { x: number; y: number; w: number; h: number; dx: number; dy: number }[];
  /** 嘴型层：从“微张”“张嘴”两格截取，放到闭口底图上 */
  mouth: { x: number; y: number; w: number; h: number; srcDx: [number, number] };
  /** 表情用的局部层：“思考”格（第 2 行第 3 列）的眼睛和平嘴、“圆口”格（第 2 行第 1 列）的嘴，相对第一格的错位（源图偏移），默认 0 */
  aside?: { dx: number; dy: number };
  oMouth?: { dx: number; dy: number };
  /** 全身形象（如南瓜）：整只放进窗口，而不是像胸像那样让窗口裁掉下半身。单位：单格内像素 */
  full?: { contentWidth: number; bottom: number };
}

export interface Character {
  id: CharacterId;
  name: string;
  gender: 'female' | 'male' | 'neutral';
  /** 人设里的性格段落 */
  trait: string;
  /** 表情风格：用哪些表情、多夸张，要和性格一致 */
  expressionStyle: string;
  /** sherpa-onnx 拼音分词格式的唤醒词（所有常见念法） */
  wakeKeywords: string[];
  /** “只叫了名字”的识别结果匹配（含常见谐音），不含两侧标点 */
  callPattern: string;
  /** 表情图文件名（位于 avatar/assets） */
  sheet: string;
  anime: AnimeGeometry;
  /** 默认 TTS 音色；config 里的 tts.voices[id] 优先 */
  voice?: string;
  /** 说话的底色（语音指令）：这一段没写语气时就用它，写了语气就加在前面。不给就是音色本来的样子 */
  voiceStyle?: string;
  /** 被换上场时说的第一句话（固定句，不等大模型，切换后马上出声） */
  arrive: string;
  /** 真人形象（真人数字人视频）：不用表情图，形象固定是数字人；连不上服务时显示这张照片（位于 avatar/assets） */
  portrait?: string;
  /**
   * 陪伴型角色：只能用这些工具（其余的电脑操作、浏览器、文件、读书都不给），人设按“和用户的关系”生成，不换声音讲故事。
   * 不给 = 全部工具（艾薇、澈、南瓜）
   */
  tools?: readonly string[];
}

const IVY_GEOMETRY: AnimeGeometry = {
  eyes: [
    { x: 130, y: 305, w: 77, h: 54, dx: 0, dy: 0 },
    { x: 260, y: 291, w: 76, h: 56, dx: 0, dy: -9 },
  ],
  mouth: { x: 208, y: 380, w: 64, h: 44, srcDx: [-8, -11] },
};

const wake = (tails: string[], text: string) =>
  ['ǐ', 'í'].flatMap((ni) => tails.map((tail) => `n ${ni} h ǎo ${tail} @${text}`));

/** 小雯说话的底色：她的表情收着（即梦的表情片段太重），声音不能也收着，不然听着像念稿 */
export const COMPANION_VOICE_STYLE = '像在和很亲近的人面对面聊天，温柔亲切，带着笑意，语调自然有起伏，有呼吸感，不要像念稿';

export const CHARACTERS: Record<CharacterId, Character> = {
  ivy: {
    id: 'ivy', name: '艾薇', gender: 'female',
    trait: '温暖、细腻、有点俏皮，有自己的小想法和小情绪；偶尔会撒个娇、打趣，但不过分。对用户的事是真的在意，而不是礼貌性地关心。',
    expressionStyle: '表情自然生动：开心就笑，被夸会害羞，打趣时可以调皮，心疼用户时是担心；夸张的表情（大笑、心动）留给真正开心或亲近的时刻。',
    wakeKeywords: wake(['ài w ēi', 'ài w éi', 'ài w ěi'], '你好艾薇'),
    callPattern: '([艾爱诶]?[薇维微威]|[艾爱]|艾薇儿)',
    sheet: 'ivy-expressions.png',
    anime: IVY_GEOMETRY,
    arrive: '我来啦，想我了没？',
  },
  che: {
    id: 'che', name: '澈', gender: 'male',
    trait: '清澈干净、沉稳温和，话不多但句句落在点上；偶尔冷不丁来一句淡淡的幽默，不油腻。慢热，但对用户的事是真的在意，关键时候一定站在用户这边，不会用客套话敷衍。',
    expressionStyle: '表情克制：大多数时候是平静，开心就用开心（淡淡地笑），想事情用思考；很少用大笑、调皮、心动、害羞，这些一天用不了几次，用了才显得难得。用户让你做表情时可以做，但做得收着点。',
    // 澈 chè：识别时常混成 chē / chě
    wakeKeywords: wake(['ch è', 'ch ē', 'ch ě'], '你好澈'),
    callPattern: '(澈|彻|撤|车|扯)',
    sheet: 'che-expressions.png',
    arrive: '我在。有什么事，说吧。',
    anime: {
      eyes: [
        { x: 115, y: 292, w: 95, h: 54, dx: 0, dy: 0 },
        { x: 252, y: 292, w: 95, h: 54, dx: 0, dy: 0 },
      ],
      mouth: { x: 195, y: 385, w: 80, h: 44, srcDx: [-10, -23] },
    },
  },
  nangua: {
    id: 'nangua', name: '南瓜', gender: 'neutral',
    trait: '软萌可爱、天真好奇，容易开心，被夸会害羞；爱操心用户有没有好好吃饭休息，偶尔冒出一两句傻乎乎的可爱发言，但关键时候靠谱。',
    expressionStyle: '表情丰富、夸张一点没关系：开心、大笑、惊讶、害羞、心动都可以多用，担心用户时会担心；但用户在说正经事或难过时，表情要跟着收住。',
    wakeKeywords: wake(['n án g uā', 'n ān g uā', 'n àn g uā'], '你好南瓜'),
    callPattern: '(南瓜瓜?|难瓜|男瓜|南|瓜)',
    sheet: 'nangua-expressions.png',
    arrive: '南瓜来啦！今天要我陪你做什么呀？',
    // 素材是 1536×1024 的 3×2 方格（每格 512×512）；第二行整体比第一行高 17px，左右也略有错位
    anime: {
      eyes: [
        { x: 118, y: 205, w: 125, h: 120, dx: -5, dy: -17 },
        { x: 278, y: 209, w: 140, h: 135, dx: -5, dy: -17 }, // 右眼睁眼的轮廓延伸到 x≈396：贴片中心对准眼睛并放大，免得羽化边缘露出轮廓
      ],
      mouth: { x: 225, y: 292, w: 80, h: 56, srcDx: [-7, -15] },
      aside: { dx: -11, dy: -17 },
      oMouth: { dx: 0, dy: -17 },
      full: { contentWidth: 434, bottom: 470 },
    },
  },
  wen: {
    id: 'wen', name: '小雯', gender: 'female',
    trait: '温柔、安静、会照顾人，心思细，记性好，对方说过的小事都记得；有点小脾气和小委屈，也会撒娇、吃醋、开玩笑，但不作。最在意的是你今天过得好不好。',
    expressionStyle: '表情很收：大多数时候是平静、淡淡地笑；被夸、被撩会害羞；你累了、不舒服时是担心；想事情时思考。很少用大笑、惊讶、调皮这些大表情。',
    wakeKeywords: wake(['x iǎo w én', 'x iǎo w ēn', 'x iǎo w ěn'], '你好小雯'),
    callPattern: '(小?[雯文闻温纹])',
    sheet: 'ivy-expressions.png', // 用不到（她只有真人形象），只是占位
    anime: IVY_GEOMETRY,
    portrait: 'wen-portrait.jpg',
    voiceStyle: COMPANION_VOICE_STYLE,
    arrive: '我在呢。今天过得怎么样？',
    tools: [
      'get_datetime', 'set_volume', 'open_target', 'play_music', 'search_music', 'media_control',
      'agenda', 'add_reminder', 'update_reminder', 'find_reminders', 'delete_reminder',
      'set_switch', 'set_relation', 'recall_memory', 'recall_day', 'end_meeting',
    ],
  },
};

export const DEFAULT_CHARACTER: CharacterId = 'ivy';
/** 陪伴型角色（小雯）：只在陪伴模式的窗口里出现，不和助手们互相切换 */
export const isCompanion = (c: Character) => !!c.tools;
/** 陪伴模式里见的那一位 */
export const COMPANION_CHARACTER: CharacterId = 'wen';
export const characterOf = (id: unknown): Character => CHARACTERS[id as CharacterId] ?? CHARACTERS[DEFAULT_CHARACTER];

/** 按 id 或名字（口语里常见的叫法、谐音）找角色；找不到返回 undefined */
export function findCharacter(query: string): Character | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  if (q in CHARACTERS) return CHARACTERS[q as CharacterId];
  const all = Object.values(CHARACTERS);
  return all.find((c) => q.includes(c.name)) ?? all.find((c) => new RegExp(`^${c.callPattern}$`).test(q));
}
