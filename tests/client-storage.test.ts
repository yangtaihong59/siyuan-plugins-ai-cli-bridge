import { describe, expect, it, vi } from 'vitest';
import { ClientStorage, clientStorageId } from '../src/client-storage';

function fixture() {
  const files = new Map<string, any>();
  const host = {
    loadData: vi.fn(async (name: string) => structuredClone(files.get(name) ?? '')),
    saveData: vi.fn(async (name: string, value: unknown) => { files.set(name, structuredClone(value)); }),
  };
  return { files, host, a: new ClientStorage(host, 'client-a-00000001'), b: new ClientStorage(host, 'client-b-00000001') };
}

describe('client storage isolation', () => {
  it('keeps independent identities across devices and stable identities across reloads', () => {
    const local = () => {
      const values = new Map<string, string>();
      return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
    };
    const a = local(), b = local();
    const id = clientStorageId(a);
    expect(clientStorageId(a)).toBe(id);
    expect(clientStorageId(b)).not.toBe(id);
    expect(() => clientStorageId({ getItem: () => null, setItem() {} })).toThrow('无法保存客户端标识');
    expect(() => new ClientStorage(fixture().host, '../shared')).toThrow('标识无效');
  });

  it('preserves both clients when they alternate saving configuration, settings, workspaces and sessions', async () => {
    const { a, b, host, files } = fixture();
    for (const [storage, label] of [[a, 'A'], [b, 'B']] as const) {
      await storage.loadData('ai-agent-bridge-config');
      await storage.loadData('state.json');
      await storage.saveData('ai-agent-bridge-config', { view: 'web', openCodeUrl: `https://${label}.example` });
      await storage.saveData('state.json', { settings: { cwd: `/${label}`, command: label }, workspaces: [{ path: `/${label}` }], chats: [{ id: 'same-id' }] });
      await storage.saveData('sessions/same-id.json', { messages: [label] });
    }
    await a.saveData('ai-agent-bridge-config', { view: 'harness' });
    const reloadedB = new ClientStorage(host, 'client-b-00000001');
    expect(await reloadedB.loadData('ai-agent-bridge-config')).toEqual({ view: 'web', openCodeUrl: 'https://B.example' });
    expect((await a.loadData('state.json')).settings.cwd).toBe('/A');
    expect((await reloadedB.loadData('state.json')).workspaces).toEqual([{ path: '/B' }]);
    expect(await a.loadData('sessions/same-id.json')).toEqual({ messages: ['A'] });
    expect(await reloadedB.loadData('sessions/same-id.json')).toEqual({ messages: ['B'] });
    expect([...files.keys()].every(key => key.startsWith('clients/'))).toBe(true);
  });

  it('copies legacy configuration and all lazy histories once, preserving originals and removing the runtime token', async () => {
    const { a, files, host } = fixture();
    const legacy = { version: 2, settings: { cwd: '/old', mcpToken: 'runtime-secret' }, chats: [{ id: 'one' }, { id: 'two' }] };
    files.set('harness-state.json', legacy);
    files.set('ai-agent-bridge-config', { openCodeUrl: 'https://old.example' });
    for (const id of ['one', 'two']) files.set(`sessions/${id}.json`, { messages: [id] });
    expect(await a.loadData('ai-agent-bridge-config')).toEqual({ openCodeUrl: 'https://old.example' });
    const migrated = await a.loadData('state.json');
    expect(migrated.settings).toEqual({ cwd: '/old' });
    expect(files.get('harness-state.json')).toEqual(legacy);
    files.set('sessions/two.json', { messages: ['changed remotely'] });
    files.set('harness-state.json', { settings: { cwd: '/remote' } });
    expect(await a.loadData('sessions/two.json')).toEqual({ messages: ['two'] });
    expect(await a.loadData('state.json')).toEqual(migrated);
    expect(host.saveData.mock.calls.at(-1)?.[0]).toBe('clients/client-a-00000001/harness-state.json');
  });

  it('does not import legacy state later when the client initially had no data', async () => {
    const { a, files } = fixture();
    expect(await a.loadData('state.json')).toEqual({});
    files.set('harness-state.json', { settings: { cwd: '/other-device' } });
    expect(await a.loadData('state.json')).toEqual({});
    files.set('sessions/remote.json', { messages: ['remote'] });
    expect(await a.loadData('sessions/remote.json')).toBe('');
  });

  it('retains inline v1 histories for controller migration and isolates migration backups', async () => {
    const { a, b, files } = fixture();
    const legacy = { version: 1, settings: { cwd: '/old' }, chats: [{ id: 'one', messages: [{ text: 'old history' }] }] };
    files.set('harness-state.json', legacy);
    expect(await a.loadData('state.json')).toEqual(legacy);
    await a.saveData('state-v1-backup.json', legacy);
    await b.saveData('state-v1-backup.json', { chats: [] });
    expect(await a.loadData('state-v1-backup.json')).toEqual(legacy);
    expect(files.has('state-v1-backup.json')).toBe(false);
  });

  it('retries interrupted migration without publishing an incomplete index', async () => {
    const { a, host, files } = fixture();
    files.set('harness-state.json', { version: 2, chats: [{ id: 'one' }] });
    files.set('sessions/one.json', { messages: ['history'] });
    host.saveData.mockRejectedValueOnce(new Error('write failed'));
    await expect(a.loadData('state.json')).rejects.toThrow('write failed');
    expect(files.has('clients/client-a-00000001/harness-state.json')).toBe(false);
    await a.loadData('state.json');
    expect(await a.loadData('sessions/one.json')).toEqual({ messages: ['history'] });
  });

  it('retains legacy data and refuses an incomplete migration on missing histories or host errors', async () => {
    const { a, files, host } = fixture();
    files.set('harness-state.json', { version: 2, chats: [{ id: 'missing' }] });
    await expect(a.loadData('state.json')).rejects.toThrow('旧会话历史读取失败');
    expect(files.has('clients/client-a-00000001/harness-state.json')).toBe(false);
    host.saveData.mockResolvedValueOnce({ code: 1 } as any);
    await expect(a.saveData('state.json', {})).rejects.toThrow('保存失败');
  });
});
