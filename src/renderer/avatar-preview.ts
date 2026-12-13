// 开发用：表情预览（不需要启动应用）。npm run build 后用浏览器打开 dist/renderer/avatar-preview.html（需经本地 http 服务）
import { CHARACTERS, characterOf, type CharacterId } from '../shared/characters';
import { EXPRESSION_IDS, type ExpressionId } from '../shared/expressions';
import type { AssistantState } from '../shared/types';
import { AnimeAvatar } from './avatar/anime';

const q = new URLSearchParams(location.search);
let character = characterOf(q.get('c'));
let avatars: AnimeAvatar[] = [];
let state: AssistantState = 'listening';
let baseline: ExpressionId = '平静';
const $ = (id: string) => document.getElementById(id)!;

function build() {
  avatars.forEach((a) => a.destroy());
  avatars = ['avatar', 'big'].map((id) => {
    const old = $(id) as HTMLCanvasElement, canvas = old.cloneNode(false) as HTMLCanvasElement;
    old.replaceWith(canvas);
    const a = new AnimeAvatar(canvas, undefined, character);
    a.setState(state); a.setExpression(baseline, { baseline: true });
    return a;
  });
}
function buttons(el: string, items: string[], on: (v: string) => void, current: () => string) {
  const box = $(el); box.innerHTML = '';
  for (const v of items) {
    const b = document.createElement('button'); b.textContent = v;
    b.onclick = () => { on(v); refresh(); };
    b.dataset.v = v; box.append(b);
  }
  refresh();
  function refresh() { for (const b of box.querySelectorAll('button')) b.classList.toggle('on', (b as HTMLElement).dataset.v === current()); }
}
let last: ExpressionId | '' = '';
buttons('chars', Object.keys(CHARACTERS), (v) => { character = characterOf(v as CharacterId); build(); }, () => character.id);
buttons('exprs', EXPRESSION_IDS, (v) => { last = v as ExpressionId; avatars.forEach((a) => a.setExpression(last as ExpressionId)); $('info').textContent = `表情：${v}（说完 3 秒后回到底色“${baseline}”）`; }, () => last);
buttons('bases', ['平静', '开心', '担心', '难过', '心动'], (v) => { baseline = v as ExpressionId; avatars.forEach((a) => a.setExpression(baseline, { baseline: true })); }, () => baseline);
buttons('states', ['idle', 'listening', 'thinking', 'speaking', 'acting'], (v) => { state = v as AssistantState; avatars.forEach((a) => a.setState(state)); }, () => state);
$('talk').onclick = () => {
  avatars.forEach((a) => a.setState('speaking'));
  const t0 = performance.now();
  const tick = () => {
    const t = performance.now() - t0;
    const lv = t < 3000 ? Math.max(0, Math.sin(t / 90) * .5 + Math.sin(t / 37) * .25) : 0;
    avatars.forEach((a) => a.setLevel(lv));
    if (t < 3000) requestAnimationFrame(tick); else avatars.forEach((a) => a.setState(state === 'speaking' ? 'listening' : state));
  };
  tick();
};
build();
(window as any).__preview = { set: (id: ExpressionId) => avatars.forEach((a) => a.setExpression(id)), avatars };
