import type { Tool } from '../tools';
import type { Companion } from './index';

/** 翻记忆：背景里没有、又被问到以前的事时，让她自己去记忆、日记和以前的聊天记录里找（只读本地，不调模型） */
export function recallTool(companion: () => Companion): Tool {
  return {
    name: 'recall_memory',
    description:
      '翻一翻你的记忆、相处日记和以前的聊天记录。用户问“还记得……吗”“上次我们聊的那个……”“我之前跟你说过……”，而背景里没有、你又想不起来时用；也可以在想确认一件以前的事时用。' +
      'query 写要找的关键词（人名、东西、事情，几个词就好，比如“面试 时间”“置身事内 土地财政”）。结果里有日期；没找到就照实说记不清了，别编。',
    parameters: { type: 'object', properties: { query: { type: 'string', description: '要找的关键词' } }, required: ['query'] },
    risk: 'safe',
    title: (a) => `翻记忆：${a.query ?? ''}`,
    run: async (a) => companion().lookBack(String(a.query ?? '')),
  };
}

/** 翻某一天：按日期找那天的日记、记下的事和聊天（“我们第一次聊天那天说了什么”“上周三我们干嘛了”） */
export function recallDayTool(companion: () => Companion): Tool {
  return {
    name: 'recall_day',
    description:
      '翻你们相处的某一天：那天的日记、那天记下的事、那天聊天的摘录。用户问“我们第一次聊天那天……”“上周三我们聊了什么”“还记得11月3号吗”“我们认识多久了 / 一起聊过多少天”时用。' +
      'day 写日期 YYYY-MM-DD（按背景里的今天推算，比如“上周三”先算出日期），或者写 今天 / 昨天 / 前天 / 第一天；不写就列出最近一起聊过的日子。',
    parameters: { type: 'object', properties: { day: { type: 'string', description: 'YYYY-MM-DD，或 今天 / 昨天 / 前天 / 第一天；不写 = 列出最近的日子' } } },
    risk: 'safe',
    title: (a) => `翻日记：${a.day ?? '最近的日子'}`,
    run: async (a) => companion().dayLook(typeof a.day === 'string' ? a.day : undefined),
  };
}
