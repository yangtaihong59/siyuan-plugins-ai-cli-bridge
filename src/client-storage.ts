type StorageHost = {
  loadData(name: string): Promise<any>;
  saveData(name: string, value: unknown): Promise<any>;
};

// Browser localStorage is local to this client, unlike SiYuan plugin saveData.
// Keep only an opaque ID here; large histories still use the host storage API.
export function clientStorageId(storage: Pick<Storage, 'getItem' | 'setItem'>): string {
  const key = 'siyuan-plugins-ai-cli-bridge-client-id';
  let id = storage.getItem(key);
  if (!id || !/^[a-zA-Z0-9-]{16,80}$/.test(id)) {
    id = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    storage.setItem(key, id);
    if (storage.getItem(key) !== id) throw new Error('无法保存客户端标识，请允许本地存储后重试。');
  }
  return id;
}

export class ClientStorage {
  constructor(private host: StorageHost, private id: string) {
    if (!/^[a-zA-Z0-9-]{16,80}$/.test(id)) throw new Error('客户端存储标识无效。');
  }

  private path(name: string) {
    return `clients/${this.id}/${name === 'state.json' ? 'harness-state.json' : name}`;
  }

  async loadData(name: string) {
    const saved = await this.host.loadData(this.path(name));
    if (saved !== undefined && saved !== null && saved !== '') return saved;
    if (name !== 'state.json' && name !== 'ai-agent-bridge-config') return saved;

    // Copy once, never write back to the shared legacy files. Publish the index
    // last so an interrupted migration can retry without losing lazy histories.
    const legacy = await this.host.loadData(name === 'state.json' ? 'harness-state.json' : name);
    const value = JSON.parse(JSON.stringify(legacy || {}));
    if (name === 'state.json') {
      if (value.settings) delete value.settings.mcpToken;
      if (value.version === 2 && Array.isArray(value.chats)) {
        for (const chat of value.chats) {
          if (typeof chat?.id !== 'string') continue;
          const file = `sessions/${encodeURIComponent(chat.id)}.json`;
          const body = await this.host.loadData(file);
          if (!body || !Array.isArray(body.messages)) throw new Error('旧会话历史读取失败，已保留原数据，请恢复历史文件后重试。');
          await this.saveData(file, body);
        }
      }
    }
    await this.saveData(name, value);
    return value;
  }

  async saveData(name: string, value: unknown) {
    const result = await this.host.saveData(this.path(name), value);
    if (result?.code !== undefined && result.code !== 0) throw new Error('客户端数据保存失败，请稍后重试。');
    return result;
  }
}
