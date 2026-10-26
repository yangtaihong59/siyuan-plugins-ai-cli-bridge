import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatController, runtimeKey } from '../src/controller';
import { defaultSettings } from '../src/settings';
import type { Host } from '../src/types';

const runtime = vi.hoisted(() => ({ clients: [] as any[], nativeWorkspaces: false }));
vi.mock('../src/harness', () => ({
  HarnessClient: class {
    onLog = vi.fn();
    onExit = vi.fn();
    onNotification = vi.fn((listener: any) => { this.notify = listener; });
    start = vi.fn(async () => {});
    resume = vi.fn(async (_sessionId: string) => ({}));
    prompt = vi.fn(async (_sessionId: string, _content: any) => ({ messageId: 'fixture-message' }));
    request = vi.fn(async (_method: string, _params?: any, _timeout?: number): Promise<any> => ({}));
    listModels = vi.fn(async () => ({ models: [], errors: [] }));
    supportsWorkspaces = runtime.nativeWorkspaces;
    supportsFiles = false;
    supportsCancel = false;
    cancel = vi.fn(async (_sessionId: string) => {});
    createWorkspace = vi.fn(async (_path: string, _title?: string) => ({ id: 'native-workspace' }));
    ensureSession = vi.fn(async (_sessionId: string, _workspaceId?: string) => {});
    attachFile = vi.fn(async (_sessionId: string, _path: string, name?: string) => ({
      attachmentId: `sha256:${'a'.repeat(64)}`, name: name || 'file.txt', bytes: 8,
    }));
    archiveSession = vi.fn(async (_sessionId: string, _stopActivity?: boolean) => ({}));
    unarchiveSession = vi.fn(async (_sessionId: string) => ({}));
    close = vi.fn(async () => { this.onClose?.(); });
    notify?: (method: string, params: unknown) => void;
    onClose?: () => void;
    constructor(readonly options: any) { runtime.clients.push(this); }
  },
}));

let directory: string;
let pathA: string;
let pathB: string;
let homeA: string;
let homeB: string;
let controllers: ChatController[];

beforeEach(async () => {
  runtime.clients = [];
  runtime.nativeWorkspaces = false;
  controllers = [];
  directory = await mkdtemp(join(tmpdir(), 'siyuan-workspaces-'));
  pathA = join(directory, 'project-a'); pathB = join(directory, 'project-b');
  homeA = join(directory, 'home-a'); homeB = join(directory, 'home-b');
  await Promise.all([pathA, pathB, homeA, homeB].map(path => mkdir(path)));
});

afterEach(async () => {
  await Promise.allSettled(controllers.map(controller => controller.destroy()));
  await rm(directory, { recursive: true, force: true });
});

function settings(cwd = pathA, home = homeA) {
  return { ...defaultSettings(), cwd, home, mcpEnabled: false };
}

function legacyChat(id: string, cwd = pathA, home = homeA) {
  return {
    id, title: `对话 ${id}`, sessionId: `siyuan-${id}`, updatedAt: 10,
    started: true, runtimeKey: runtimeKey(settings(cwd, home)), references: [],
    messages: [{ id: `message-${id}`, role: 'user', text: `历史 ${id}`, time: 1 }],
  };
}

function legacyState(chats = [legacyChat('a')], activeChatId = chats[0]?.id || '') {
  const { mcpToken: _secret, ...publicSettings } = settings();
  return { version: 1, settings: publicSettings, chats, activeChatId };
}

function fixture(saved: any = legacyState()) {
  const storage = saved instanceof Map
    ? new Map<string, any>([...saved].map(([name, value]) => [name, structuredClone(value)]))
    : new Map<string, any>([['state.json', structuredClone(saved)]]);
  const host: Host = {
    loadData: vi.fn(async (name: string) => structuredClone(storage.get(name))),
    saveData: vi.fn(async (name: string, value: unknown) => { storage.set(name, structuredClone(value)); }),
    getCurrentNote: vi.fn(async () => ({ id: 'note-a', title: '思源引用', text: '固定正文' })),
    getSelection: vi.fn(async () => ({ id: 'selection-a', title: '选区', text: '固定选区' })),
    appendToNote: vi.fn(async () => true), notify: vi.fn(),
  };
  const controller = new ChatController(host);
  controllers.push(controller);
  return { controller, host, storage };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function holdTurn(controller: ChatController) {
  await controller.connect();
  const client = runtime.clients.at(-1)!;
  const entered = deferred<void>();
  const finished = deferred<void>();
  client.request.mockImplementation(async (method: string) => {
    if (method !== 'session/wait') return {};
    entered.resolve();
    return finished.promise;
  });
  client.onClose = () => finished.reject(new Error('Harness 客户端已关闭'));
  const sending = controller.send('A 正在执行的任务');
  await entered.promise;
  return { client, sending, settle: () => finished.resolve() };
}

describe('workspace migration and persistence', () => {
  it('restores the file draft when native validation proves no SDK prompt was dispatched', async () => {
    const { controller } = fixture();
    await controller.initialize();
    await controller.connect();
    const client = runtime.clients.at(-1)!;
    const attachment = { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'snapshot.pdf', bytes: 8 };
    controller.activeChat.files = [attachment];
    controller.setDraft('a', '检查附件');
    client.prompt.mockRejectedValueOnce(Object.assign(new Error('附件校验失败'), { dispatched: false }));
    await expect(controller.send('检查附件')).rejects.toMatchObject({ dispatched: false });
    expect(controller.activeChat.messages.map(m => m.text)).toEqual(['历史 a']);
    expect(controller.activeChat.files).toEqual([attachment]);
    expect(controller.activeChat.draft).toBe('检查附件');
    expect(controller.activeChat.sessionId).toBe('siyuan-a');
  });

  it('archives and removes a missing project through its original DSH home without relocating execution', async () => {
    const { controller } = fixture();
    await controller.initialize();
    runtime.nativeWorkspaces = true;
    await controller.connect();
    const client = runtime.clients.at(-1)!;
    client.supportsWorkspaces = true;
    await rm(pathA, { recursive: true });
    await controller.archiveChat('a');
    const management = runtime.clients.at(-1)!;
    expect(management.options.home).toBe(homeA);
    expect(management.options.cwd).toBe(tmpdir());
    expect(management.archiveSession).toHaveBeenCalledWith('siyuan-a', false);
    expect(management.prompt).not.toHaveBeenCalled();
    const workspace = controller.state.workspaces.find(w => w.id === controller.activeChat.workspaceId)!;
    workspace.nativeId = 'native-workspace';
    management.deleteWorkspace = vi.fn(async () => {});
    await controller.removeWorkspace(workspace.id);
    expect(management.deleteWorkspace).toHaveBeenCalledWith('native-workspace');
    expect(controller.activeChat.execution).toEqual({ cwd: pathA, home: homeA });
  });
  it('preserves more than eighty legacy chats and groups their recorded cwd and home without changing identities', async () => {
    const chats = Array.from({ length: 87 }, (_, index) => legacyChat(`old-${index}`,
      index % 3 === 1 ? pathB : pathA, index % 3 === 2 ? homeB : homeA));
    chats[86].messages[0] = { ...chats[86].messages[0], references: [{
      id: 'selection-old', title: '历史选区', text: '发送时的正文', kind: 'selection', sourceId: 'original-block',
    }] } as any;
    const saved = legacyState(chats, chats[86].id);
    const original = structuredClone(saved);
    const { controller, storage } = fixture(saved);
    await controller.initialize();

    expect(controller.state.chats.map(chat => chat.id)).toEqual(chats.map(chat => chat.id));
    expect(controller.state.chats.map(chat => chat.sessionId)).toEqual(chats.map(chat => chat.sessionId));
    expect(controller.state.activeChatId).toBe('old-86');
    expect(controller.state.workspaces).toHaveLength(3);
    for (const chat of controller.state.chats) {
      const previous = chats.find(item => item.id === chat.id)!;
      const environment = JSON.parse(previous.runtimeKey);
      const workspace = controller.state.workspaces.find(item => item.id === chat.workspaceId);
      expect(workspace).toMatchObject({ path: environment.cwd, home: environment.home });
      await controller.selectChat(chat.id);
      expect(controller.activeChat.messages).toEqual(previous.messages);
    }
    expect(saved).toEqual(original);
    const migrated = storage.get('state.json');
    expect(migrated.version).toBeGreaterThan(1);
    expect(migrated.chats).toHaveLength(87);

    const reloaded = fixture(storage).controller;
    await reloaded.initialize();
    expect(reloaded.state.chats.map(chat => [chat.id, chat.sessionId, chat.workspaceId]))
      .toEqual(controller.state.chats.map(chat => [chat.id, chat.sessionId, chat.workspaceId]));
    expect(reloaded.activeChat.messages).toEqual(chats[86].messages);
  });

  it.each(['body', 'index'])('keeps the original legacy data intact if the migrated %s cannot be persisted', async failedPart => {
    const saved = legacyState([legacyChat('a'), legacyChat('b', pathB, homeB)]);
    const { controller, host, storage } = fixture(saved);
    vi.mocked(host.saveData).mockImplementation(async (name, value) => {
      if (failedPart === 'index' ? name === 'state.json' : name.startsWith('sessions/')) throw new Error('迁移写入失败');
      storage.set(name, structuredClone(value));
    });

    await expect(controller.initialize()).rejects.toThrow('迁移写入失败');
    expect(storage.get('state.json')).toEqual(saved);
    expect(storage.get('state.json').version).toBe(1);
    expect(storage.get('state.json').chats.map((chat: any) => chat.sessionId)).toEqual(['siyuan-a', 'siyuan-b']);
    expect(storage.get('state-v1-backup.json')).toEqual(saved);
  });

  it('does not replace the legacy index if saving its recovery backup fails', async () => {
    const saved = legacyState([legacyChat('a'), legacyChat('b', pathB)]);
    const { controller, host, storage } = fixture(saved);
    vi.mocked(host.saveData).mockImplementation(async (name, value) => {
      if (name === 'state-v1-backup.json') throw new Error('迁移备份失败');
      storage.set(name, structuredClone(value));
    });

    await expect(controller.initialize()).rejects.toThrow('迁移备份失败');
    expect(storage.get('state.json')).toEqual(saved);
    expect(vi.mocked(host.saveData).mock.calls.some(([name]) => name === 'state.json')).toBe(false);
  });

  it('keeps equal directories under different DSH homes isolated when resuming sessions', async () => {
    const { controller } = fixture(legacyState([legacyChat('a'), legacyChat('b', pathA, homeB)]));
    await controller.initialize();
    const workspaceA = controller.state.workspaces.find(item => item.home === homeA)!;
    const workspaceB = controller.state.workspaces.find(item => item.home === homeB)!;
    expect(workspaceA.id).not.toBe(workspaceB.id);

    await controller.selectChat('a');
    await controller.send('在 A 环境继续');
    const first = runtime.clients.at(-1)!;
    expect(first.options).toMatchObject({ cwd: pathA, home: homeA });
    expect(first.resume).toHaveBeenCalledWith('siyuan-a');

    await controller.selectWorkspace(workspaceB.id);
    await controller.selectChat('b');
    await controller.send('在 B 环境继续');
    const second = runtime.clients.at(-1)!;
    expect(second).not.toBe(first);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.options).toMatchObject({ cwd: pathA, home: homeB });
    expect(second.resume).toHaveBeenCalledWith('siyuan-b');
    expect(second.prompt.mock.calls[0][1][0].text).toBe('在 B 环境继续');
  });

  it('keeps the displayed workspace and selected chat consistent after saving a different default environment', async () => {
    const { controller } = fixture();
    await controller.initialize();
    const originalWorkspace = controller.activeChat.workspaceId;
    await controller.saveSettings({ ...controller.state.settings, cwd: pathB, home: homeB });
    const selected = controller.activeChat;
    if (selected) expect(controller.state.activeWorkspaceId).toBe(selected.workspaceId || '');
    expect(controller.state.chats.find(chat => chat.id === 'a'))
      .toMatchObject({ sessionId: 'siyuan-a', workspaceId: originalWorkspace });
    await controller.selectChat('a');
    await controller.send('明确返回旧项目后继续');
    expect(runtime.clients.at(-1)!.options).toMatchObject({ cwd: pathA, home: homeA });
  });
});

describe('workspace browsing and chat lifecycle', () => {
  it('does not dispatch a message while its native file import is pending or move that file into a later draft', async () => {
    const { controller } = fixture();
    await controller.initialize();
    await controller.connect();
    const client = runtime.clients.at(-1)!;
    client.supportsFiles = true; client.supportsWorkspaces = true;
    const entered = deferred<void>();
    const imported = deferred<any>();
    const reference = { attachmentId: `sha256:${'b'.repeat(64)}`, name: 'record.txt', bytes: 8 };
    client.attachFile.mockImplementation(async () => { entered.resolve(); return imported.promise; });
    const adding = controller.addFiles([new File(['contents'], 'record.txt')]);
    await entered.promise;
    try {
      await expect(controller.send('本轮使用正在导入的附件')).rejects.toMatchObject({ dispatched: false });
      expect(client.prompt).not.toHaveBeenCalled();
    } finally { imported.resolve(reference); await adding; }
    expect(controller.activeChat.files).toEqual([reference]);
    await controller.send('本轮使用已经导入的附件');
    expect(controller.activeChat.messages.at(-1)?.files).toEqual([reference]);
    expect(controller.activeChat.files).toEqual([]);
    expect(client.prompt).toHaveBeenCalledTimes(1);
  });

  it('keeps repeated native content hashes unique in the draft and sent file snapshot', async () => {
    const { controller } = fixture();
    await controller.initialize();
    await controller.connect();
    const client = runtime.clients.at(-1)!;
    client.supportsFiles = true; client.supportsWorkspaces = true;
    const first = new File(['contents'], 'first.txt');
    const renamed = new File(['contents'], 'renamed.txt');
    await controller.addFiles([first, renamed]);
    await controller.addFiles([first]);
    const files = controller.activeChat.files!;
    expect(files).toHaveLength(1);
    expect(new Set(files.map(file => file.attachmentId)).size).toBe(files.length);
    await controller.send('只引用一次重复内容');
    expect(controller.activeChat.messages.at(-1)?.files).toHaveLength(1);
    expect(client.prompt.mock.calls[0][1].filter((block: any) => block.type === 'file')).toHaveLength(1);
  });

  it('does not replace newly sent history with a stale overlapping lazy-load result', async () => {
    const seed = fixture(legacyState([legacyChat('a'), legacyChat('b', pathB)]));
    await seed.controller.initialize();
    const { controller, host, storage } = fixture(seed.storage);
    await controller.initialize();
    const bodyPath = 'sessions/b.json';
    const oldBody = structuredClone(storage.get(bodyPath));
    const oldRead = deferred<any>();
    let reads = 0;
    vi.mocked(host.loadData).mockImplementation(async name => {
      if (name === bodyPath && ++reads === 1) return oldRead.promise;
      return structuredClone(storage.get(name));
    });
    const first = controller.selectChat('b');
    const second = controller.selectChat('b');
    await new Promise(resolve => setTimeout(resolve, 0));
    // A controller can share the in-flight read or ignore its stale result.
    // Either strategy must retain a message sent after a faster read selected B.
    if (controller.state.activeChatId === 'b') {
      await controller.send('快速切换后新发送的消息');
      oldRead.resolve(oldBody);
      await Promise.all([first, second]);
    } else {
      oldRead.resolve(oldBody);
      await Promise.all([first, second]);
      await controller.send('快速切换后新发送的消息');
    }
    await controller.setDisplayDetail('balanced');
    expect(controller.activeChat.messages.at(-1)?.text).toBe('快速切换后新发送的消息');
    expect(storage.get(bodyPath).messages.at(-1).text).toBe('快速切换后新发送的消息');
  });

  it('creates an explicitly requested directory and renames its workspace without rewriting older session bindings', async () => {
    const { controller } = fixture();
    await controller.initialize();
    const previous = structuredClone(controller.activeChat);
    const createdPath = join(directory, 'new-research-project');
    const missingPath = join(directory, 'not-created');
    await expect(controller.addWorkspace(missingPath, '不应出现的工作区')).rejects.toThrow();
    expect(controller.state.workspaces.some(workspace => workspace.path === missingPath)).toBe(false);

    await controller.addWorkspace(createdPath, '算法研究', true);
    const canonical = await realpath(createdPath);
    const workspace = controller.state.workspaces.find(item => item.path === canonical)!;
    expect(workspace).toMatchObject({ title: '算法研究', home: homeA });
    expect((await stat(createdPath)).isDirectory()).toBe(true);
    const workspaceId = workspace.id;
    await controller.renameWorkspace(workspaceId, '算法研究资料');
    expect(controller.state.workspaces.find(item => item.id === workspaceId))
      .toMatchObject({ title: '算法研究资料', path: canonical, home: homeA });
    expect(controller.state.chats.find(chat => chat.id === previous.id))
      .toMatchObject({ sessionId: previous.sessionId, workspaceId: previous.workspaceId, runtimeKey: previous.runtimeKey });
    expect(runtime.clients.flatMap(client => client.prompt.mock.calls)).toHaveLength(0);
  });

  it('keeps running events, cwd and drafts attached to A while the user browses and edits B', async () => {
    const { controller, storage } = fixture(legacyState([legacyChat('a'), legacyChat('b', pathB)]));
    await controller.initialize();
    const chatA = controller.state.chats.find(chat => chat.id === 'a')!;
    const chatB = controller.state.chats.find(chat => chat.id === 'b')!;
    await controller.setDraft('a', 'A 正在执行的任务');
    await controller.setDraft('b', 'B 未发送的草稿');
    const { client, sending, settle } = await holdTurn(controller);
    try {
      await controller.selectWorkspace(chatB.workspaceId);
      await controller.selectChat('b');
      await controller.setDraft('b', 'B 浏览期间修改的草稿');
      expect(controller.state.runChatId).toBe('a');
      expect(controller.state.activeChatId).toBe('b');
      expect(controller.state.busy).toBe(true);
      expect(client.options.cwd).toBe(pathA);
      expect(client.close).not.toHaveBeenCalled();
      expect(runtime.clients).toHaveLength(1);

      client.notify('session.event', { sessionId: chatA.sessionId, event: {
        type: 'assistant/message', seq: 2, data: { message: {
          id: 'assistant-a', content: [{ type: 'text', text: 'A 的后台进度' }],
        } },
      } });
      expect(chatA.messages.at(-1)?.text).toBe('A 的后台进度');
      expect(chatB.messages.map(message => message.text)).toEqual(['历史 b']);
      expect(chatA.draft).toBe('');
      expect(chatB.draft).toBe('B 浏览期间修改的草稿');
      await expect(controller.send('B 不应并发执行')).rejects.toThrow();
      expect(client.prompt).toHaveBeenCalledTimes(1);
    } finally { settle(); await sending; }

    expect(controller.state.activeChatId).toBe('b');
    expect(controller.state.runChatId).toBe('');
    expect(storage.get('state.json').chats.find((chat: any) => chat.id === 'b').draft).toBe('B 浏览期间修改的草稿');
    await controller.send('现在执行 B');
    expect(runtime.clients.at(-1)!.options.cwd).toBe(pathB);
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('archives and trashes a chat reversibly without losing its native session or sent snapshots', async () => {
    const source = legacyChat('a');
    source.messages[0] = { ...source.messages[0], references: [{
      id: 'note-old', title: '消息附件', text: '发送时快照', kind: 'document',
    }] } as any;
    const { controller, storage } = fixture(legacyState([source, legacyChat('b')]));
    await controller.initialize();
    const before = structuredClone(controller.state.chats.find(chat => chat.id === 'a')!);
    await controller.setDraft('a', '尚未发送的内容');
    await controller.renameChat('a', '可恢复的历史');
    await controller.connect();
    runtime.clients.at(-1)!.supportsWorkspaces = true;
    await controller.archiveChat('a');
    expect(runtime.clients.at(-1)!.archiveSession).toHaveBeenCalledWith('siyuan-a', false);
    let chat = controller.state.chats.find(item => item.id === 'a')!;
    expect(chat.archivedAt).toBeGreaterThan(0);
    const archived = fixture(storage).controller;
    await archived.initialize();
    expect(archived.activeChat).toMatchObject({ id: 'a', archivedAt: chat.archivedAt, draft: '尚未发送的内容' });
    expect(archived.activeChat.messages).toEqual(before.messages);
    await controller.selectChat('a');
    await expect(controller.send('归档后不应发送')).rejects.toThrow();
    expect(runtime.clients.flatMap(client => client.prompt.mock.calls)).toHaveLength(0);

    await controller.unarchiveChat('a');
    await controller.deleteChat('a');
    chat = controller.state.chats.find(item => item.id === 'a')!;
    expect(chat.deletedAt).toBeGreaterThan(0);
    const trashed = fixture(storage).controller;
    await trashed.initialize();
    expect(trashed.activeChat).toMatchObject({ id: 'a', deletedAt: chat.deletedAt, sessionId: before.sessionId });
    expect(trashed.activeChat.messages).toEqual(before.messages);
    await controller.selectChat('a');
    await expect(controller.send('回收站中不应发送')).rejects.toThrow();
    await controller.restoreChat('a');
    await controller.pinChat('a', true);
    chat = controller.state.chats.find(item => item.id === 'a')!;
    expect(chat.deletedAt).toBeFalsy();
    expect(chat.archivedAt).toBeFalsy();
    expect(chat).toMatchObject({ id: before.id, sessionId: before.sessionId, title: '可恢复的历史', draft: '尚未发送的内容', pinned: true });
    expect(chat.messages).toEqual(before.messages);
    expect(runtime.clients.at(-1)!.unarchiveSession).toHaveBeenCalledTimes(2);

    const reloaded = fixture(storage).controller;
    await reloaded.initialize();
    expect(reloaded.state.chats.find(item => item.id === 'a')).toEqual(chat);
  });

  it('keeps started history visible when the runtime cannot perform native archiving', async () => {
    const { controller } = fixture();
    await controller.initialize();
    await expect(controller.archiveChat('a')).rejects.toThrow('原生归档能力');
    await expect(controller.deleteChat('a')).rejects.toThrow('原生归档能力');
    expect(controller.state.chats.find(chat => chat.id === 'a')).toMatchObject({ id: 'a', sessionId: 'siyuan-a' });
    expect(controller.state.chats.find(chat => chat.id === 'a')?.archivedAt).toBeFalsy();
    expect(controller.state.chats.find(chat => chat.id === 'a')?.deletedAt).toBeFalsy();
    expect(runtime.clients.at(-1)!.archiveSession).not.toHaveBeenCalled();
  });

  it('refuses to archive the active writer until it has settled', async () => {
    const { controller } = fixture();
    await controller.initialize();
    const { client, sending, settle } = await holdTurn(controller);
    try {
      await expect(controller.archiveChat('a')).rejects.toThrow();
      await expect(controller.deleteChat('a')).rejects.toThrow();
      expect(controller.state.chats.find(chat => chat.id === 'a')?.archivedAt).toBeFalsy();
      expect(controller.state.chats.find(chat => chat.id === 'a')?.deletedAt).toBeFalsy();
      expect(controller.state.busy).toBe(true);
    } finally { settle(); await sending; }
    client.supportsWorkspaces = true;
    await controller.archiveChat('a');
    expect(controller.state.chats.find(chat => chat.id === 'a')?.archivedAt).toBeGreaterThan(0);
  });

  it('stops and archives A only after its final save settles while the user continues browsing B', async () => {
    const { controller, host, storage } = fixture(legacyState([legacyChat('a'), legacyChat('b', pathB)]));
    await controller.initialize();
    const turn = await holdTurn(controller);
    const { client } = turn;
    client.supportsCancel = true; client.supportsWorkspaces = true;
    await controller.selectChat('b');
    const cancelled = deferred<void>();
    const saving = deferred<void>();
    const saved = deferred<void>();
    let holdFinalWrite = false, held = false;
    client.cancel.mockImplementation(async () => { cancelled.resolve(); });
    vi.mocked(host.saveData).mockImplementation(async (name, value) => {
      if (holdFinalWrite && !held && name === 'state.json' && !controller.state.busy) {
        held = true; saving.resolve(); await saved.promise;
      }
      storage.set(name, structuredClone(value));
    });
    const archiving = controller.archiveChat('a', true);
    try {
      await cancelled.promise;
      expect(client.cancel).toHaveBeenCalledWith('siyuan-a');
      expect(client.archiveSession).not.toHaveBeenCalled();
      expect(controller.state.activeChatId).toBe('b');
      holdFinalWrite = true;
      turn.settle();
      await saving.promise;
      expect(controller.state.busy).toBe(false);
      expect(client.archiveSession).not.toHaveBeenCalled();
      expect(controller.state.chats.find(chat => chat.id === 'a')?.archivedAt).toBeFalsy();
      saved.resolve();
      await turn.sending;
      await archiving;
      expect(client.archiveSession).toHaveBeenCalledWith('siyuan-a', true);
      expect(controller.state.chats.find(chat => chat.id === 'a')?.archivedAt).toBeGreaterThan(0);
      expect(controller.state.chats.find(chat => chat.id === 'b')?.archivedAt).toBeFalsy();
      expect(controller.state.activeChatId).toBe('b');
    } finally {
      turn.settle(); saved.resolve();
      await Promise.allSettled([turn.sending, archiving]);
    }
  });

  it('removes a workspace from the list while preserving its folder, files and ungrouped chats', async () => {
    const userFile = join(pathA, 'research.txt');
    await writeFile(userFile, '用户原文件');
    const { controller, storage } = fixture(legacyState([legacyChat('a'), legacyChat('b', pathB)]));
    await controller.initialize();
    const chatA = controller.state.chats.find(chat => chat.id === 'a')!;
    const removed = chatA.workspaceId;
    const sessionId = chatA.sessionId;
    await controller.setDraft('a', '未发送草稿');
    await controller.removeWorkspace(removed);

    expect(controller.state.workspaces.some(workspace => workspace.id === removed)).toBe(false);
    expect(controller.state.chats.find(chat => chat.id === 'a')).toMatchObject({
      id: 'a', sessionId, workspaceId: '', draft: '未发送草稿',
    });
    expect(await readFile(userFile, 'utf8')).toBe('用户原文件');
    expect((await stat(pathA)).isDirectory()).toBe(true);
    await controller.selectChat('a');
    await controller.saveSettings({ ...controller.state.settings, cwd: pathB, home: homeB });
    await controller.selectChat('a');
    await controller.send('未分组后仍使用原运行环境');
    expect(runtime.clients.at(-1)!.options).toMatchObject({ cwd: pathA, home: homeA });
    expect(runtime.clients.at(-1)!.resume).toHaveBeenCalledWith(sessionId);
    const reloaded = fixture(storage).controller;
    await reloaded.initialize();
    expect(reloaded.state.chats.find(chat => chat.id === 'a')).toMatchObject({ id: 'a', sessionId, workspaceId: '' });
    expect(reloaded.state.workspaces.some(workspace => workspace.id === removed)).toBe(false);
  });
});
