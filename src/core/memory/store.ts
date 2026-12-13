export interface MemoryItem {
  id: string;
  kind: 'episode' | 'fact';
  text: string;
  createdAt: number;
}

export interface MemoryStore {
  add(item: Omit<MemoryItem, 'id' | 'createdAt'>): Promise<MemoryItem>;
  search(query: string, topK: number): Promise<MemoryItem[]>;
  remove(id: string): Promise<void>;
}
