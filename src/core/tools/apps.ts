import { platform } from '../platform';
import { resolveApp } from '../platform/apps';
import type { Tool } from './types';

/** 应用：按用户说的名字打开、查看正在运行的（经平台层，见 platform/apps.ts 的名字匹配） */

export { matchApp } from '../platform/apps';
export type { AppInfo } from '../platform';

const appsOrThrow = () => {
  const apps = platform().apps;
  if (!apps) throw new Error(`${platform().label} 上还不能按名字打开或查看应用`);
  return apps;
};

/** 打开（或切到前台）一个应用，返回给模型的结果 */
export async function openApp(query: string): Promise<string> {
  const apps = appsOrThrow();
  const app = await resolveApp(apps, query);
  if (!app) throw new Error(`这台电脑上没找到叫“${query}”的应用（已查正在运行的应用和应用程序文件夹）。可以用 list_running_apps 看看正在运行的应用，或请用户说一下它的名字`);
  await apps.launch(app);
  return app.running ? `${app.name} 本来就开着，已经把它切到前台了。` : `已打开应用 ${app.name}。`;
}

export const listRunningApps: Tool = {
  name: 'list_running_apps',
  description: '查看电脑上正在运行的应用（Dock 里亮着的那些）以及当前在最前面的应用。用户问“X 开着吗”“我现在开了哪些软件”，或者要操作某个应用但不确定它叫什么时使用。',
  parameters: { type: 'object', properties: {} },
  risk: 'safe',
  title: () => '查看正在运行的应用',
  async run() {
    const apps = appsOrThrow();
    const [list, front] = await Promise.all([apps.running(), apps.front().catch(() => undefined)]);
    const names = [...new Set(list.map((a) => a.name))];
    return `正在运行 ${names.length} 个应用：${names.join('、')}。${front ? `当前在最前面的是 ${front}。` : ''}`;
  },
};
