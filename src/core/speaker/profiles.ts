import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cosine } from './encoder';

/** 声纹档案：只存嵌入向量，不存原始音频 */
export interface Profile {
  id: string;
  name: string;
  role: 'owner' | 'member';
  embeddings: number[][];
  createdAt: number;
  updatedAt: number;
  /** 在线适应的计数：{day, n}，每天有上限 */
  adapt?: { day: string; n: number };
}

export const MAX_EMBEDDINGS = 20;
const TOP_K = 3;

export class ProfileStore {
  profiles: Profile[] = [];

  constructor(private file?: string) {
    if (file && existsSync(file)) {
      try { this.profiles = JSON.parse(readFileSync(file, 'utf8')).profiles ?? []; } catch { /* 损坏就当没有 */ }
    }
  }

  private save() {
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ profiles: this.profiles }));
    renameSync(tmp, this.file);
  }

  /** 第一位注册的人（单人时代的“主人”；多人后没有特殊权限，只用来兼容旧代码与测试） */
  get owner(): Profile | undefined { return this.profiles[0]; }

  remove(id: string) {
    this.profiles = this.profiles.filter((x) => x.id !== id);
    this.save();
  }

  rename(id: string, name: string) {
    const p = this.profiles.find((x) => x.id === id);
    if (p) { p.name = name; p.updatedAt = Date.now(); this.save(); }
  }

  /** 所有人按相似度从高到低 */
  rank(emb: ArrayLike<number>): { profile: Profile; score: number }[] {
    return this.profiles.map((profile) => ({ profile, score: this.score(profile, emb) })).sort((a, b) => b.score - a.score);
  }

  /** 保存（同一 id 覆盖） */
  put(p: Profile) {
    const i = this.profiles.findIndex((x) => x.id === p.id);
    this.profiles = i < 0 ? [...this.profiles, p] : this.profiles.map((x) => (x.id === p.id ? p : x)); // 同一个人重录：原位替换，顺序不变
    this.save();
  }

  clear() { this.profiles = []; this.save(); }

  /** 与档案的相似度：最像的 3 个嵌入的平均（容忍说话方式变化，比单一中心稳） */
  score(p: Profile, emb: ArrayLike<number>): number {
    const s = p.embeddings.map((e) => cosine(e, emb)).sort((a, b) => b - a).slice(0, TOP_K);
    return s.reduce((a, b) => a + b, 0) / Math.max(1, s.length);
  }

  /** 加入一个新嵌入；超过上限时淘汰与其余最相似（最冗余）的一个 */
  addEmbedding(p: Profile, emb: ArrayLike<number>) {
    p.embeddings.push(Array.from(emb));
    if (p.embeddings.length > MAX_EMBEDDINGS) {
      let worst = 0, best = -1;
      p.embeddings.forEach((e, i) => {
        const red = Math.max(...p.embeddings.map((o, j) => (j === i ? -1 : cosine(e, o))));
        if (red > best) { best = red; worst = i; }
      });
      p.embeddings.splice(worst, 1);
    }
    p.updatedAt = Date.now();
    this.save();
  }
}
