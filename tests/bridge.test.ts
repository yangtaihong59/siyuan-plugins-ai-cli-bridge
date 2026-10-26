import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridgePatch, bridgeSource } from '../src/bridge';

const bridge = createRequire(import.meta.url)('../src/runtime/stream-bridge.cjs');

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))); });

async function temporaryDirectory() {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'siyuan-native-bridge-test-')));
    directories.push(directory);
    return directory;
}

function setup(options: { native?: boolean; stagingDirectory?: string } = {}) {
    const input = new PassThrough();
    const output = new PassThrough();
    const frames: any[] = [];
    output.on('data', chunk => frames.push(...chunk.toString().trim().split('\n').map(JSON.parse)));
    const listeners = new Map<string, Function>();
    const effects: Function[] = [];
    const agent = { session: { id: 'session-1' }, cancel: vi.fn(), status: 'idle', whenIdle: vi.fn(async () => {}) };
    const llm = {
        listProviders: vi.fn(() => [{ id: 'account', name: 'Existing account' }, { id: 'no-key', name: 'Missing API key' }]),
        listModels: vi.fn(async (provider: string) => provider === 'account' ? [{ id: 'flash', name: 'Flash' }] : []),
        resolveModelInfo: vi.fn(async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'high' }], defaultEffort: 'high' } })),
    };
    const agents = new Map([['session-1', agent]]);
    const systemPrompt = { section: vi.fn() };
    const workspace = { id: 'workspace-1', title: 'Research', path: '/workspace', sessionIds: ['session-1'], createdAt: '2026-10-26', updatedAt: '2026-10-26',
        setTitle: vi.fn(async (title: string) => { workspace.title = title; }), attachSession: vi.fn(async () => {}) };
    const registry = {
        list: vi.fn(() => [workspace]), get: vi.fn((id: string) => id === workspace.id ? workspace : undefined),
        create: vi.fn(async () => workspace), delete: vi.fn(async () => true), archivedSessionIds: [] as string[],
        archiveSession: vi.fn(async (id: string) => { registry.archivedSessionIds.push(id); }),
        unarchiveSession: vi.fn(async (id: string) => { registry.archivedSessionIds = registry.archivedSessionIds.filter(value => value !== id); }),
    };
    const stored = new Map<string, Buffer>();
    const storedImages = new Map<string, any>();
    const attachments = {
        imageLimits: { maxImageBytes: 20 * 1024 * 1024, maxImagesPerMessage: 20, maxMessageImageBytes: 200 * 1024 * 1024 },
        saveFileStream: vi.fn(async ({ data, name }: any) => {
            const chunks: Buffer[] = []; for await (const chunk of data) chunks.push(chunk);
            const bytes = Buffer.concat(chunks); const attachmentId = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
            stored.set(attachmentId, bytes);
            if (options.stagingDirectory) await writeFile(join(options.stagingDirectory, `stored-${attachmentId.slice(7)}-${name}`), bytes);
            return { attachmentId, name, bytes: bytes.length };
        }),
        readFileStream: vi.fn(async function* (ref: any) {
            const bytes = stored.get(ref.attachmentId);
            if (!bytes || bytes.length !== ref.bytes || ref.name.includes('/')) throw new Error('Native file integrity verification failed');
            yield bytes;
        }),
        fileHostPath: vi.fn((ref: any) => options.stagingDirectory ? join(options.stagingDirectory, `stored-${ref.attachmentId.slice(7)}-${ref.name}`) : `/native-store/${ref.attachmentId.slice(7)}/${ref.name}`),
        saveImages: vi.fn(async (inputs: any[]) => inputs.map(input => {
            const image = { attachmentId: `sha256:${createHash('sha256').update(input.data).digest('hex')}`, name: input.name, mediaType: input.mediaType, width: 1, height: 1, bytes: input.data.length };
            storedImages.set(image.attachmentId, image); return image;
        })),
        readImage: vi.fn(async (image: any) => {
            if (JSON.stringify(storedImages.get(image.attachmentId)) !== JSON.stringify(image)) throw new Error('Native image integrity verification failed');
            return { ref: image, data: Buffer.alloc(image.bytes) };
        }),
    };
    const persistence = { stat: vi.fn(async () => undefined) };
    bridge.apply({
        agents, llm, systemPrompt,
        get(name: string) { return options.native ? ({ workspaceRegistry: registry, attachments, sessionPersistence: persistence, sessions: new Map() } as any)[name] : undefined; },
        on(name: string, listener: Function) { listeners.set(name, listener); },
        effect(start: Function) { effects.push(start()); },
    }, { input, output, stagingDirectory: options.stagingDirectory });
    const request = async (method: string, params: any = {}) => {
        const id = `test-${frames.length}-${Math.random()}`;
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        await vi.waitFor(() => expect(frames.some(frame => frame.id === id)).toBe(true));
        return frames.find(frame => frame.id === id);
    };
    return { input, output, frames, agent, listeners, effects, llm, systemPrompt, registry, workspace, attachments, stored, persistence, request };
}

describe('per-launch native DSH bridge', () => {
    it('registers sidebar facts through the official prompt service before announcing readiness', () => {
        const s = setup();
        expect(bridge.inject).toContain('systemPrompt');
        expect(s.systemPrompt.section).toHaveBeenCalledTimes(1);
        const section = s.systemPrompt.section.mock.calls[0][0];
        expect(section).toMatchObject({ name: 'siyuan:sidebar-host', order: 10100, interpolate: false });
        expect(section.text).toContain('SiYuan 侧边栏宿主环境');
        expect(section.text).toContain('\n本会话运行在思源笔记');
        expect(section.text).toContain('[标题](siyuan://blocks/真实ID)');
        expect(section.text).toContain('具体预览行为取决于用户的思源配置');
        expect(section.text).toContain('你看不到用户当前打开的笔记或选区');
        expect(section.text).toContain('不要编造链接 ID');
        expect(section.text).toContain('只有用户需要时才补充复制 Markdown');
        expect(section.text).toContain('不要默认放进代码块');
        expect(s.frames[0].method).toBe('session.stream.ready');
        s.effects.forEach(dispose => dispose());
    });

    it('embeds a local plugin without importing application packages and safely quotes patch paths', () => {
        expect(bridgeSource).toContain("ctx.on('agent/assistant-stream'");
        const patch = bridgePatch('/a path/中文: "bridge".cjs', '/tmp/中文 uploads');
        expect(patch).toContain('name: "/a path/中文: \\"bridge\\".cjs"');
        expect(patch).toContain('stagingDirectory: "/tmp/中文 uploads"');
        expect(patch).toContain('storage.backend.json: true');
        expect(patch).toContain("root: !!js dshHomePath('storages', 'siyuan-ai-cli-bridge')");
        expect(patch).toContain('inject: [siyuanWorkspaceLease]');
        expect(patch).not.toContain('- id: storage-json\n');
    });

    it('forwards native frames in order, preserving attempt and durable identities', () => {
        const s = setup();
        expect(s.frames.shift()).toMatchObject({ method: 'session.stream.ready', params: { version: 2, capabilities: { assistantStream: true, cancel: true, workspaces: false, files: false } } });
        const stream = [
            { type: 'start', attemptId: 'session-1:1', revision: 1, turn: 2, step: 0 },
            { type: 'chunk', attemptId: 'session-1:1', revision: 2, index: 0, time: 100, chunk: { type: 'text-delta', index: 0, text: '你好' } },
            { type: 'end', attemptId: 'session-1:1', revision: 3, index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 12 } },
        ];
        stream.forEach(frame => s.listeners.get('agent/assistant-stream')!({ agent: s.agent, frame }));
        expect(s.frames.map(item => item.params)).toEqual(stream.map(frame => ({ sessionId: 'session-1', frame })));
        s.effects.forEach(dispose => dispose());
    });

    it('cancels only the explicit live session and rejects unknown methods and targets', () => {
        const s = setup();
        const send = (id: string, method: string, params: any) => s.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        send('missing', 'session/cancel', { sessionId: 'other-session' });
        send('unsafe', 'approve', { sessionId: 'session-1' });
        send('invalid', 'session/cancel', {});
        send('cancel-1', 'session/cancel', { sessionId: 'session-1' });
        expect(s.agent.cancel).toHaveBeenCalledTimes(1);
        expect(s.agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true });
        expect(s.frames.slice(1)).toEqual([
            { jsonrpc: '2.0', id: 'missing', error: { code: -32004, message: 'Session is not active' } },
            { jsonrpc: '2.0', id: 'unsafe', error: { code: -32601, message: 'Unsupported bridge control method' } },
            { jsonrpc: '2.0', id: 'invalid', error: { code: -32602, message: 'session/cancel requires sessionId' } },
            { jsonrpc: '2.0', id: 'cancel-1', result: {} },
        ]);
        s.effects.forEach(dispose => dispose());
    });

    it('handles split UTF-8 controls and removes its stream listeners on disposal', () => {
        const s = setup();
        const wire = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: '中文', method: 'session/cancel', params: { sessionId: 'session-1' } })}\n`);
        const split = wire.indexOf(Buffer.from('中文')) + 1;
        s.input.write(wire.subarray(0, split));
        s.input.write(wire.subarray(split));
        expect(s.frames.at(-1)).toEqual({ jsonrpc: '2.0', id: '中文', result: {} });
        s.effects.forEach(dispose => dispose());
        const count = s.frames.length;
        s.listeners.get('agent/assistant-stream')!({ agent: s.agent, frame: { type: 'start' } });
        expect(s.frames).toHaveLength(count);
        expect(s.input.listenerCount('data')).toBe(0);
        expect(s.input.destroyed).toBe(true);
    });


    it('reads the native available catalog and reasoning metadata without credentials or inference', async () => {
        const s = setup();
        s.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'catalog', method: 'models/list' })}\n`);
        await vi.waitFor(() => expect(s.frames.at(-1).id).toBe('catalog'));
        expect(s.frames.at(-1).result).toEqual({ models: [
            { provider: 'account', providerName: 'Existing account', id: 'flash', name: 'Flash', reasoning: ['off', 'high'], defaultReasoning: 'high' },
        ], errors: [] });
        expect(s.llm.resolveModelInfo).toHaveBeenCalledWith('account', 'flash');
        s.effects.forEach(dispose => dispose());
    });

    it('retains healthy providers when another catalog fails and never forwards its credential-bearing exception', async () => {
        const s = setup();
        s.llm.listModels.mockImplementation(async (provider: string) => {
            if (provider === 'no-key') throw new Error('Authorization: Bearer secret-not-for-ui');
            return [{ id: 'flash', name: 'Flash' }];
        });
        s.input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'catalog', method: 'models/list' })}\n`);
        await vi.waitFor(() => expect(s.frames.at(-1).id).toBe('catalog'));
        expect(s.frames.at(-1).result.models).toHaveLength(1);
        expect(s.frames.at(-1).result.errors).toEqual(['Missing API key：模型目录读取失败']);
        expect(JSON.stringify(s.frames)).not.toContain('secret-not-for-ui');
        s.effects.forEach(dispose => dispose());
    });

    it('drops malformed and oversized control frames without canceling work', () => {
        const s = setup();
        s.input.write('not json\n');
        s.input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'session-1' } })}\n`);
        s.input.write('x'.repeat(64 * 1024 + 1));
        expect(s.agent.cancel).not.toHaveBeenCalled();
        expect(s.frames.at(-1)).toMatchObject({ error: { code: -32600 } });
        s.effects.forEach(dispose => dispose());
    });

    it('delegates workspace mutations and archives only already existing sessions', async () => {
        const s = setup({ native: true });
        expect((await s.request('workspace/list')).result).toMatchObject({ namespace: 'siyuan-ai-cli-bridge', items: [{ id: 'workspace-1' }] });
        expect((await s.request('workspace/create', { path: '/workspace', title: 'New title' })).result.id).toBe('workspace-1');
        expect(s.registry.create).toHaveBeenCalledWith('/workspace', 'New title');
        expect((await s.request('workspace/rename', { workspaceId: 'workspace-1', title: 'Renamed' })).result.title).toBe('Renamed');
        await s.request('workspace/attach-session', { workspaceId: 'workspace-1', sessionId: 'session-1' });
        expect(s.workspace.attachSession).toHaveBeenCalledWith('session-1');
        expect((await s.request('session/archive', { sessionId: 'missing' })).error.message).toBe('Session does not exist');
        expect(s.registry.archiveSession).not.toHaveBeenCalled();
        await s.request('session/archive', { sessionId: 'session-1' });
        expect(s.registry.archivedSessionIds).toEqual(['session-1']);
        const next = vi.fn(async () => ({ kind: 'continue' }));
        expect(await s.listeners.get('agent/pre-step')!({ agent: s.agent }, next)).toEqual({ kind: 'reject' });
        expect(next).not.toHaveBeenCalled();
        await s.request('session/unarchive', { sessionId: 'session-1' });
        expect(s.registry.archivedSessionIds).toEqual([]);
        await s.request('workspace/delete', { workspaceId: 'workspace-1' });
        expect(s.registry.delete).toHaveBeenCalledWith('workspace-1');
        s.effects.forEach(dispose => dispose());
    });

    it('refuses active-session archival unless explicitly stopping it and awaits settlement', async () => {
        const s = setup({ native: true });
        s.agent.status = 'running';
        expect((await s.request('session/archive', { sessionId: 'session-1' })).error.message).toBe('Session is active');
        expect(s.registry.archiveSession).not.toHaveBeenCalled();
        await s.request('session/archive', { sessionId: 'session-1', stopActivity: true });
        expect(s.agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true });
        expect(s.agent.whenIdle).toHaveBeenCalledTimes(1);
        expect(s.registry.archiveSession).toHaveBeenCalledWith('session-1', { stopActivity: true });
        s.effects.forEach(dispose => dispose());
    });

    it('stores file bytes through the native service and validates durable refs independently of the source', async () => {
        const directory = await temporaryDirectory();
        const staged = join(directory, 'sample.pdf');
        const source = Buffer.from('%PDF-1.4\nimmutable source\n');
        await writeFile(staged, source);
        const s = setup({ native: true, stagingDirectory: directory });
        const file = (await s.request('session/attach-file', { sessionId: 'session-1', path: staged, name: 'sample.pdf' })).result;
        expect(file).toEqual({ attachmentId: `sha256:${createHash('sha256').update(source).digest('hex')}`, name: 'sample.pdf', bytes: source.length, sha256: createHash('sha256').update(source).digest('hex') });
        await writeFile(staged, 'changed source');
        expect((await s.request('session/validate-files', { sessionId: 'session-1', files: [file] })).result).toEqual({});
        expect(s.stored.get(file.attachmentId)).toEqual(source);
        expect((await s.request('session/file-path', { sessionId: 'session-1', file })).result.path).toBe(join(directory, `stored-${file.sha256}-sample.pdf`));
        expect((await s.request('session/validate-files', { sessionId: 'session-1', files: [{ ...file, bytes: 1 }] })).error).toBeDefined();
        expect((await s.request('session/file-path', { sessionId: 'missing', file })).error.message).toBe('Session does not exist');
        expect(s.persistence.stat).toHaveBeenCalledWith('missing');
        s.effects.forEach(dispose => dispose());
    });

    it('refuses files outside the controlled directory including symlinks and never reads them', async () => {
        const directory = await temporaryDirectory();
        const outside = join(await temporaryDirectory(), 'outside.txt');
        await writeFile(outside, 'not admitted');
        const link = join(directory, 'link.txt');
        await symlink(outside, link);
        const s = setup({ native: true, stagingDirectory: directory });
        expect((await s.request('session/attach-file', { sessionId: 'session-1', path: outside })).error.message).toContain('outside');
        expect((await s.request('session/attach-file', { sessionId: 'session-1', path: link })).error.message).toContain('outside');
        expect(s.attachments.saveFileStream).not.toHaveBeenCalled();
        s.effects.forEach(dispose => dispose());
    });

    it('detects image bytes, stores a native image ref alongside the original file and verifies image metadata', async () => {
        const directory = await temporaryDirectory();
        const staged = join(directory, 'misleading.txt');
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=', 'base64');
        await writeFile(staged, png);
        const s = setup({ native: true, stagingDirectory: directory });
        const file = (await s.request('session/attach-file', { sessionId: 'session-1', path: staged, name: 'photo.png' })).result;
        expect(file.image).toMatchObject({ mediaType: 'image/png', width: 1, height: 1 });
        expect(s.attachments.saveImages).toHaveBeenCalledWith([{ data: png, mediaType: 'image/png', name: 'photo.png' }]);
        expect((await s.request('session/validate-files', { sessionId: 'session-1', files: [file] })).result).toEqual({});
        expect((await s.request('session/validate-files', { sessionId: 'session-1', files: [{ ...file, image: { ...file.image, width: 99 } }] })).error).toBeDefined();
        s.effects.forEach(dispose => dispose());
    });

    it('keeps a cross-process namespace writer lease and recovers only a dead owner', async () => {
        const directory = await temporaryDirectory();
        const lock = join(directory, 'writer.lock');
        const modulePath = createRequire(import.meta.url).resolve('../src/runtime/stream-bridge.cjs');
        const invocation = `require(${JSON.stringify(modulePath)}).apply({provide(){}},{role:'workspace-lease',lockDirectory:${JSON.stringify(lock)}});process.stdout.write('locked\\n');setInterval(()=>{},1000);`;
        const owner = spawn(process.execPath, ['-e', invocation], { stdio: ['ignore', 'pipe', 'pipe'] });
        try {
            await new Promise<void>((resolve, reject) => { owner.stdout.once('data', () => resolve()); owner.once('error', reject); owner.once('exit', code => reject(new Error(`lease owner exited ${code}`))); });
            expect(JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')).pid).toBe(owner.pid);
            const competing = spawn(process.execPath, ['-e', invocation], { stdio: ['ignore', 'pipe', 'pipe'] });
            let stderr = ''; competing.stderr.on('data', chunk => { stderr += chunk; });
            expect(await new Promise(resolve => competing.once('close', resolve))).toBe(1);
            expect(stderr).toContain('owned by another process');
            owner.kill('SIGKILL');
            await new Promise(resolve => owner.once('close', resolve));
            const recovered = spawn(process.execPath, ['-e', invocation.replace('setInterval(()=>{},1000);', '')], { stdio: ['ignore', 'pipe', 'pipe'] });
            expect(await new Promise(resolve => recovered.once('close', resolve))).toBe(0);
            await expect(readFile(join(lock, 'owner.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        } finally { owner.kill('SIGKILL'); }
    });
});
