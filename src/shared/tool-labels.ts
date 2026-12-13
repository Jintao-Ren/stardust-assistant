/** 工具的中文名与分组（界面用；模型看到的仍是英文名和中文描述） */
export const TOOL_GROUPS = ['时间与系统', '文件', '应用与音乐', '日程与提醒', '阅读', '浏览器', '她自己'] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

export const TOOL_LABELS: Record<string, { label: string; group: ToolGroup }> = {
  get_datetime: { label: '查看时间', group: '时间与系统' },
  set_volume: { label: '调节音量', group: '时间与系统' },
  system_control: { label: '控制电脑（屏幕、休眠、亮度、外观、电量、系统勿扰）', group: '时间与系统' },
  run_shell: { label: '执行命令', group: '时间与系统' },
  list_directory: { label: '浏览文件夹', group: '文件' },
  read_text_file: { label: '读取文本文件', group: '文件' },
  search_files: { label: '搜索文件', group: '文件' },
  create_directory: { label: '新建文件夹', group: '文件' },
  move_paths: { label: '移动 / 重命名文件', group: '文件' },
  trash_paths: { label: '移到废纸篓', group: '文件' },
  write_text_file: { label: '写入文本文件', group: '文件' },
  open_target: { label: '打开应用或网址', group: '应用与音乐' },
  list_running_apps: { label: '查看运行中的应用', group: '应用与音乐' },
  look_at_screen: { label: '看屏幕（选中的文字、当前窗口）', group: '应用与音乐' },
  watch_screen: { label: '一起看屏幕（看着你写、边看边聊）', group: '应用与音乐' },
  search_music: { label: '搜索音乐', group: '应用与音乐' },
  play_music: { label: '放音乐', group: '应用与音乐' },
  media_control: { label: '播放控制（暂停、切歌）', group: '应用与音乐' },
  agenda: { label: '查看日程和待办', group: '日程与提醒' },
  add_reminder: { label: '添加提醒 / 待办', group: '日程与提醒' },
  update_reminder: { label: '修改提醒', group: '日程与提醒' },
  delete_reminder: { label: '删除提醒', group: '日程与提醒' },
  find_reminders: { label: '查找提醒', group: '日程与提醒' },
  add_event: { label: '添加日程', group: '日程与提醒' },
  delete_event: { label: '删除日程', group: '日程与提醒' },
  read_document: { label: '读文档', group: '阅读' },
  read_aloud: { label: '朗读', group: '阅读' },
  page_turn: { label: '翻页', group: '阅读' },
  weread_open: { label: '打开微信读书', group: '阅读' },
  browser_open: { label: '打开网页 / 搜索', group: '浏览器' },
  browser_read: { label: '读取网页', group: '浏览器' },
  browser_click: { label: '点击网页', group: '浏览器' },
  browser_type: { label: '在网页输入', group: '浏览器' },
  browser_video: { label: '播放网页视频', group: '浏览器' },
  browser_close: { label: '关闭浏览器', group: '浏览器' },
  switch_character: { label: '换角色', group: '她自己' },
  set_self_mode: { label: '切换窗口模式 / 她的免打扰', group: '她自己' },
  set_switch: { label: '开关功能', group: '她自己' },
  recall_memory: { label: '翻记忆', group: '她自己' },
  recall_day: { label: '翻某一天的日记', group: '她自己' },
  set_relation: { label: '关系和称呼（小雯）', group: '她自己' },
  end_meeting: { label: '道别（小雯）', group: '她自己' },
};

/** 关不掉的工具：关了就没法再用语音把功能开回来 */
export const LOCKED_TOOLS: ReadonlySet<string> = new Set(['set_switch']);

export const toolLabel = (name: string) => TOOL_LABELS[name]?.label ?? name;
