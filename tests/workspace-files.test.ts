import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importFiles, workspaceEntries, workspacePath } from '../src/workspace-files';

let root: string;
let outside: string;
const file = (name: string, text: string) => ({ name, size: Buffer.byteLength(text),
  arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer } as File);
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'dsh-files-')); outside = await mkdtemp(join(tmpdir(), 'dsh-outside-')); });
afterEach(async () => { await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]); });

describe('workspace file boundaries', () => {
  it('browses one level, imports Unicode files and preserves ordinary subdirectories', async () => {
    await mkdir(join(root, '数据'));
    await importFiles(root, [file('记录.md', '# 测试数据')], '数据');
    expect(await workspaceEntries(root)).toEqual([{ name: '数据', path: '数据', kind: 'directory', bytes: 0 }]);
    expect(await workspaceEntries(root, '数据')).toEqual([{ name: '记录.md', path: join('数据', '记录.md'), kind: 'file', bytes: 14 }]);
    expect(await readFile(join(root, '数据/记录.md'), 'utf8')).toBe('# 测试数据');
  });
  it('never overwrites a user file and rolls back only newly imported files on a batch collision', async () => {
    await writeFile(join(root, '原始.txt'), 'preserve');
    await expect(importFiles(root, [file('新文件.txt', 'new'), file('原始.txt', 'replace')])).rejects.toThrow();
    expect(await readdir(root)).toEqual(['原始.txt']);
    expect(await readFile(join(root, '原始.txt'), 'utf8')).toBe('preserve');
  });
  it('rejects traversal and symlinks outside the workspace for reads and imports', async () => {
    await writeFile(join(outside, 'private.txt'), 'outside');
    await symlink(outside, join(root, '链接'), 'dir');
    await expect(workspacePath(root, '../elsewhere')).rejects.toThrow('工作区');
    await expect(workspacePath(root, join(outside, 'private.txt'))).rejects.toThrow('工作区');
    await expect(workspacePath(root, '链接/private.txt')).rejects.toThrow('工作区外');
    await expect(importFiles(root, [file('file.txt', 'copy')], '链接')).rejects.toThrow('工作区外');
    expect(await readdir(outside)).toEqual(['private.txt']);
    expect(await workspaceEntries(root)).toEqual([]);
  });
  it('preflights oversized and invalid names before writing any member', async () => {
    await expect(importFiles(root, [file('good.txt', 'ok'), file('../bad.txt', 'bad')])).rejects.toThrow('文件名');
    await expect(importFiles(root, [{ ...file('huge.bin', ''), size: 51 * 1024 * 1024 } as File])).rejects.toThrow('50 MB');
    expect(await readdir(root)).toEqual([]);
  });
});
