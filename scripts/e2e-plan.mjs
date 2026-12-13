// 改了哪些文件 → 该跑哪些测试。npm run e2e -- --changed 用它挑测试，不用每次把整套 e2e 跑完。
// offline：离线脚本（scripts/<名字>.ts，不花钱或只花很少）；cloud：e2e-main 里名字或组含这些关键词的场景（真实调用火山和 DeepSeek）；
// note：测试覆盖不到、需要人看的提醒。新加功能时在这里补一行。

/** session.ts 牵一发动全身：跑一组覆盖主干的冒烟场景 */
const SMOKE = ['一问一答', '打断', '联网：问明天的天气', '表情：开心的事', '工具：整理文件', '工具：删除', '工具：DSH 工具，规则要求确认，用户同意', '角色', '自身状态', '读书：读给我听'];

export const RULES = [
  { match: /\.md$|^docs\//, skip: true },
  { match: /^src\/renderer\/avatar\/digital\.ts$/, offline: ['frame-schedule-test'] },
  { match: /^src\/main\/dh-launcher\.ts$/, offline: ['dh-launcher-test'] },
  { match: /^src\/renderer\/avatar|^src\/renderer\/avatar-preview/, note: '形象改动：npm run build 后用表情预览页看（dist/renderer/avatar-preview.html，见 README）' },
  { match: /^src\/shared\/expressions\.ts$/, offline: ['expression-test'], cloud: ['表情', '语气'] },
  { match: /^src\/renderer\/|^src\/main\/(index|preload|compact-layout)\.ts$/, note: '界面和主进程窗口的改动 e2e 测不到：npm run dev 实机看一眼' },
  { match: /^src\/main\/browser|^src\/core\/tools\/(browser|weread)\.ts$/, note: '浏览器相关：npm run e2e:browser（会开一个静音窗口）' },
  { match: /^src\/core\/companion\//, offline: ['companion-test', 'silence-test'], cloud: ['陪伴'] },
  { match: /^src\/core\/pipeline\/modules\/silence\.ts$/, offline: ['silence-test'], cloud: ['陪伴'], note: '冷场的实际效果要实机看：打开小雯，聊两句后不说话，8 秒左右她接一句、20 秒换话题、一分钟问在不在忙' },
  { match: /^src\/core\/speaker\//, offline: ['speaker-test', 'calibrate-selftest'], cloud: ['声纹'] },
  { match: /^src\/core\/wake\//, cloud: ['唤醒'], note: '唤醒词灵敏度：npm run e2e kws-check' },
  { match: /^src\/core\/pipeline\/modules\/awareness\.ts$|^src\/core\/awareness\/|^src\/core\/platform\/darwin\/desktop\.ts$|^native\/IvyContext\.swift$/, offline: ['awareness-test', 'intent-test'], cloud: ['桌面感知'], note: '真实的窗口、权限和截图 e2e 测不到：npm run setup:native 后开着桌面感知实机问一句“这个是什么意思”' },
  { match: /^src\/core\/platform\//, offline: ['system-test', 'media-duck-test', 'companion-test'], cloud: ['系统', '工具：调音量', '工具：问现在放', '日程', '读书'], note: '平台层换实现后要在那个系统上真机跑一遍；真实放歌：E2E_MEDIA=1 npm run e2e -- 放' },
  { match: /^src\/core\/calendar\/|^src\/core\/tools\/agenda\.ts$|^native\/IvyCalendar/, cloud: ['日程'] },
  { match: /^src\/core\/reading\/|^src\/core\/tools\/reading\.ts$|^native\/IvyOCR/, cloud: ['读书'] },
  { match: /^src\/core\/tools\/intent\.ts$/, offline: ['intent-test'], cloud: SMOKE.concat(['系统', '开关', '工具：调音量', '角色', '日程', '读书']), note: '关键词改宽改窄都要看：e2e 里有没有被误拦（日志页能看到“拦下了一次没被要求的操作”）' },
  { match: /^src\/core\/tools\/(external|paths)\.ts$/, offline: ['external-test'], cloud: ['工具：DSH', '工具：越权', '联网'] },
  { match: /^src\/core\/tools\/(builtin|index|types)\.ts$/, cloud: ['工具：当前日期', '工具：查看桌面', '工具：整理文件', '工具：删除', '工具：越权'] },
  { match: /^src\/core\/tools\/media\.ts$/, offline: ['media-duck-test'], cloud: ['工具：问现在放'], note: '真实放歌：E2E_MEDIA=1 npm run e2e -- 放' },
  { match: /^src\/shared\/tool-labels\.ts$/, note: '能力页里工具的中文名：npm run dev 打开能力页看一眼' },
  { match: /^src\/core\/tools\/system\.ts$/, cloud: ['调音量'] },
  { match: /^src\/core\/tools\/apps\.ts$/, cloud: ['打开已在运行'] },
  { match: /^src\/shared\/characters\.ts$/, offline: ['expression-test'], cloud: ['角色', '唤醒', '表情'] },
  { match: /^dsh\/ivy-bridge\/|^src\/core\/dsh\//, offline: ['dsh-resume-test'], cloud: ['一问一答', '工具：DSH', '联网', '打断', '角色'] },
  { match: /^src\/core\/breeze\//, offline: ['tts-fallback-test'], cloud: ['一问一答', '打断'], note: 'Breeze 兜底实机试：关掉显卡机上的 Breeze（或改错 tts.breeze.url），跟艾薇说一句，应该用豆包的声音回答' },
  { match: /^src\/core\/volc\//, offline: ['expression-test'], cloud: ['一问一答', '打断', '回声', '语气'], note: '识别上下文 / 语气指令的效果：npm run e2e asr-probe、npm run e2e tts-probe（真实调用火山）' },
  { match: /^src\/core\/pipeline\/(tasks|switches)\.ts$/, offline: ['session-parts-test'], cloud: ['开关', '工具：整理文件', '工具：删除'] },
  { match: /^src\/core\/pipeline\/modules\/reading\.ts$/, cloud: ['读书'] },
  { match: /^src\/core\/pipeline\/modules\/agenda\.ts$/, cloud: ['日程'] },
  { match: /^src\/core\/pipeline\/modules\/voiceprint\.ts$/, cloud: ['声纹'] },
  { match: /^src\/core\/pipeline\/modules\/proactive\.ts$/, cloud: ['陪伴：主动开口', '陪伴：正在对话时', '开关'] },
  { match: /^src\/core\/pipeline\/modules\/self\.ts$/, cloud: ['角色', '自身状态', '开关'] },
  { match: /^src\/core\/llm\//, offline: ['history-test', 'llm-test'], cloud: ['系统：豆包'], note: '换了大模型层的提示词或历史：npm run e2e -- 系统：豆包（真实豆包，读系统真实亮度核实）' },
  { match: /^src\/core\/pipeline\/modules\/system\.ts$|^native\/IvySystem\.swift$/, offline: ['system-test', 'tool-routing-test'], cloud: ['系统'], note: '关屏、切深色模式会打断人，e2e 不测：实机说一句试试' },
  { match: /^src\/core\/pipeline\/modules\/media-duck\.ts$/, offline: ['media-duck-test'], note: '媒体避让会真的动播放器，e2e 里不开：放着网易云 / 视频时叫她，实机看暂停和恢复；浏览器视频压低：E2E_ONLY=直接 npm run e2e:browser' },
  { match: /^src\/core\/pipeline\/persona\.ts$/, offline: ['tool-routing-test'], cloud: ['一问一答', '表情', '联网', '角色', '系统：免打扰'] },
  { match: /^src\/core\/pipeline\/utterance\.ts$/, offline: ['companion-test'], cloud: ['唤醒', '工具：删除', '声纹：执行命令只认按钮'] },
  { match: /^src\/core\/pipeline\//, cloud: SMOKE },
  { match: /^src\/core\/config\.ts$|^src\/shared\/types\.ts$/, cloud: ['一问一答'] },
  { match: /^scripts\/e2e(-main|-plan)?\.(ts|mjs)$/, note: '测试本身改了：npm run e2e -- --list 看场景，挑相关的跑' },
  { match: /^scripts\/([\w-]+(?:-test|-selftest))\.ts$/, offlineFromPath: true },
  { match: /^scripts\/(kws-check|asr-probe|tts-probe|memory-reorg|media-diag|speaker-proto|calibrate-analyze|build-native\.sh|build\.mjs|make-shortcuts\.mjs)/, skip: true },
  { match: /^src\/core\/remote\//, offline: ['remote-test'], note: '真手机上看一眼：同一个 Wi-Fi 打开日志里的链接，打字让她放首歌' },
  { match: /^bench\/|^config\/.*example|^\.gitignore$/, skip: true },
  { match: /^package-lock\.json$|^dsh\/runtime\/package/, note: '依赖变了：建议完整跑一次 npm run e2e' },
  { match: /^package\.json$/, skip: true },
];

/** 离线脚本里哪些不连网、哪些要花一点钱（只调 DeepSeek） */
export const OFFLINE_FREE = ['companion-test', 'external-test', 'expression-test', 'session-parts-test', 'media-duck-test', 'system-test', 'awareness-test', 'history-test', 'llm-test', 'intent-test', 'speaker-test', 'calibrate-selftest', 'tts-fallback-test', 'silence-test', 'frame-schedule-test', 'remote-test', 'dh-launcher-test'];

/**
 * @param {string[]} files 改动的文件（相对仓库根目录）
 * @returns {{ offline: string[], cloud: string[], notes: string[], unknown: string[], typecheck: boolean }}
 */
export function planFor(files) {
  const offline = new Set(), cloud = new Set(), notes = new Set(), unknown = [];
  for (const f of files) {
    const rule = RULES.find((r) => r.match.test(f));
    if (!rule) { if (/^(src|scripts|dsh|native)\//.test(f)) unknown.push(f); continue; }
    if (rule.skip) continue;
    for (const o of rule.offline ?? []) offline.add(o);
    if (rule.offlineFromPath) offline.add(rule.match.exec(f)[1]);
    for (const c of rule.cloud ?? []) cloud.add(c);
    if (rule.note) notes.add(rule.note);
  }
  return { offline: [...offline], cloud: [...cloud], notes: [...notes], unknown, typecheck: files.some((f) => /\.(ts|mjs)$/.test(f)) };
}
