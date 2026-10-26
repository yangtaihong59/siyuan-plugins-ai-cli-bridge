import type { WorkspaceFile } from './types';

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export function localPath(value: string): string {
  const os = require('node:os') as typeof import('node:os');
  return value.replace(/^~(?=$|[/\\])/, os.homedir());
}

/** Resolve every path against its real workspace root, including symlink targets. */
export async function workspacePath(root: string, relative = ''): Promise<string> {
  const fs = (require('node:fs') as typeof import('node:fs')).promises;
  const path = require('node:path') as typeof import('node:path');
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) throw new Error('文件路径必须在当前工作区内。');
  const base = await fs.realpath(localPath(root));
  const target = await fs.realpath(path.resolve(base, relative));
  const remaining = path.relative(base, target);
  if (remaining === '..' || remaining.startsWith(`..${path.sep}`) || path.isAbsolute(remaining)) throw new Error('文件链接指向工作区外，不能访问。');
  return target;
}

export async function workspaceEntries(root: string, relative = ''): Promise<WorkspaceFile[]> {
  const fs = (require('node:fs') as typeof import('node:fs')).promises;
  const path = require('node:path') as typeof import('node:path');
  const directory = await workspacePath(root, relative);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const result: WorkspaceFile[] = [];
  for (const entry of entries) {
    // Links are not followed by the browser. Selecting a workspace through a
    // symlink is supported by canonicalizing the root itself.
    if (!entry.isFile() && !entry.isDirectory()) continue;
    const file = path.join(directory, entry.name);
    result.push({ name: entry.name, path: path.join(relative, entry.name), kind: entry.isDirectory() ? 'directory' : 'file',
      bytes: entry.isFile() ? (await fs.stat(file)).size : 0 });
  }
  return result.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name));
}

export function validFileName(name: string): string {
  if (!name || name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name)) throw new Error('文件名无效。');
  return name;
}

export async function importFiles(root: string, files: File[], relative = ''): Promise<void> {
  const fs = (require('node:fs') as typeof import('node:fs')).promises;
  const path = require('node:path') as typeof import('node:path');
  const directory = await workspacePath(root, relative);
  if (!files.length || files.length > 20) throw new Error('每次请选择 1–20 个文件。');
  for (const file of files) {
    validFileName(file.name);
    if (file.size > MAX_FILE_BYTES) throw new Error(`${file.name} 超过 50 MB，请将所在文件夹直接添加为工作区。`);
  }
  const written: string[] = [];
  try {
    for (const file of files) {
      const target = path.join(directory, file.name);
      // Exclusive create never overwrites an existing user file or symlink.
      const handle = await fs.open(target, 'wx', 0o600);
      written.push(target);
      try { await handle.writeFile(new Uint8Array(await file.arrayBuffer())); }
      finally { await handle.close(); }
    }
  } catch (error) {
    await Promise.all(written.map(file => fs.unlink(file).catch(() => {})));
    throw error;
  }
}
