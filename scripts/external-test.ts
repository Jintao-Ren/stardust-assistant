// DSH 自己执行的工具的风险规则（离线）：npm run e2e external-test
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classifyExternal, parseMcpName } from '../src/core/tools/external';

let fails = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) fails++; console.log(`${ok ? '✓' : '✗'} ${name}${detail ? '：' + detail : ''}`); };
const root = mkdtempSync(path.join(tmpdir(), 'ivy-external-'));
const rule = (name: string, args: unknown = {}, rules?: Record<string, 'safe' | 'confirm' | 'deny'>) => classifyExternal(name, args, [root], rules).rule;

check('MCP 名字拆出服务器和工具', JSON.stringify(parseMcpName('mcp__github__create_issue')) === '{"server":"github","tool":"create_issue"}');
check('工具名里带下划线也能拆', parseMcpName('mcp__my-fs__read__file')?.tool === 'read__file');
check('不是 MCP 的名字', parseMcpName('read_image') === undefined);
check('没配置的 MCP 工具先确认', rule('mcp__github__create_issue') === 'confirm');
check('确认时说得出是哪个服务器的哪个工具', classifyExternal('mcp__github__create_issue', {}, [root]).speech === '要用 github 的 create_issue 吗？');
check('按服务器放行', rule('mcp__weather__today', {}, { mcp__weather: 'safe' }) === 'safe');
check('具体工具的规则优先于服务器', rule('mcp__github__delete_repo', {}, { mcp__github: 'safe', mcp__github__delete_repo: 'deny' }) === 'deny');
check('* 兜底', rule('mcp__x__y', {}, { '*': 'deny' }) === 'deny');
check('未知的非 MCP 工具先确认', rule('some_new_tool') === 'confirm');
check('working_directory 直接放行', rule('working_directory') === 'safe');
check('联网搜索、读网页直接放行', rule('web_search') === 'safe' && rule('web_fetch') === 'safe');
check('规则可以禁用联网搜索', rule('web_search', {}, { web_search: 'deny' }) === 'deny');
check('read_image 可读目录内放行', rule('read_image', { file_path: path.join(root, 'a.png') }) === 'safe');
check('read_image 可读目录外拒绝', rule('read_image', { file_path: '/etc/a.png' }) === 'deny');
check('read_image 敏感目录拒绝', rule('read_image', { file_path: '~/.ssh/a.png' }) === 'deny');
check('read_image 相对路径拒绝', rule('read_image', { file_path: 'a.png' }) === 'deny');
check('规则可以把 read_image 改成要确认', rule('read_image', { file_path: path.join(root, 'a.png') }, { read_image: 'confirm' }) === 'confirm');

console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
