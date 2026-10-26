/** Real DSH acceptance in a disposable home. No credentials, SiYuan data, or model inference. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repository = dirname(dirname(fileURLToPath(import.meta.url)));
const options = {};
for (let index = 2; index < process.argv.length; index++) {
  const argument = process.argv[index];
  if (argument === '--keep') { options.keep = true; continue; }
  if (!['--dsh', '--node'].includes(argument) || !process.argv[index + 1]) throw new Error('Usage: node scripts/run-live-workspaces.mjs [--dsh CLI] [--node NODE] [--keep]');
  options[argument.slice(2)] = process.argv[++index];
}
const bundledCli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const command = options.dsh ?? (existsSync(bundledCli) ? bundledCli : 'dsh');
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'siyuan-dsh-workspaces-')));
const home = join(directory, 'home');
const stagingDirectory = join(directory, 'staging');
const workspaceDirectory = join(directory, 'workspace');
for (const path of [stagingDirectory, workspaceDirectory, join(home, 'storages')]) mkdirSync(path, { recursive: true, mode: 0o700 });

// Compile the current production bridge/client with the repository's TS
// compiler. No checked-in copy of the transport or generated patch can drift.
const require = createRequire(import.meta.url);
function compile(source) {
  const module = { exports: {} };
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  new Function('require', 'module', 'exports', compiled)(require, module, module.exports);
  return module.exports;
}
const { HarnessClient } = compile(readFileSync(join(repository, 'src/harness.ts'), 'utf8'));
const { bridgePatch } = compile(readFileSync(join(repository, 'src/bridge.ts'), 'utf8')
  .replace(/^import source from .*;\s*$/m, '').replace(/^export const bridgeSource = source;\s*$/m, ''));
const source = readFileSync(join(repository, 'src/runtime/stream-bridge.cjs'));
const bridge = join(directory, 'bridge.cjs');
const patch = join(directory, 'bridge.yml');
writeFileSync(bridge, source, { mode: 0o600 });
// Explicit uncompressed test logs let us inspect the actual durable native
// event vocabulary after shutdown, without a parser/mock standing in for DSH.
const patchText = bridgePatch(bridge, stagingDirectory) + "\n- id: session-persistence-jsonl\n  config:\n    root: !!js dshHomePath('sessions')\n    compression: none\n";
writeFileSync(patch, patchText, { mode: 0o600 });
const officialMetadata = join(home, 'storages', 'workspace.json');
writeFileSync(officialMetadata, 'official-desktop-workspace-sentinel', { mode: 0o600 });

// Override every inherited variable with undefined, then admit only platform
// launch requirements. Child DSH cannot inherit account keys or proxy tokens.
const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
for (const key of ['PATH', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key];
env.AGENTS_HOME = join(directory, 'agents');
const clients = [];
let assistantStarts = 0;
function client() {
  const instance = new HarnessClient({ command, ...(options.node ? { nodePath: options.node } : {}), profile: 'sdk', home,
    cwd: workspaceDirectory, stagingDirectory, requireNativeBridge: true, provider: 'deepseek-official', model: 'deepseek-flash', patches: [patch], env });
  instance.onNotification((method, params) => { if (method === 'session.stream' && params.frame?.type === 'start') assistantStarts++; });
  clients.push(instance);
  return instance;
}
function logs(sessionId) {
  const root = join(home, 'sessions');
  const found = [];
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const session = join(root, project.name, sessionId);
    if (!existsSync(session)) continue;
    for (const entry of readdirSync(session)) if (/^session\.v\d+\.jsonl$/.test(entry)) found.push(readFileSync(join(session, entry), 'utf8'));
  }
  return found.join('\n');
}
const report = { command, ...(options.node ? { node: options.node } : {}), startedAt: new Date().toISOString(), noInference: true,
  bridgeSha256: createHash('sha256').update(source).digest('hex'), patchSha256: createHash('sha256').update(patchText).digest('hex'), checks: {}, counts: {}, skipped: ['model PDF parsing', 'model inference', 'native SiYuan UI'] };
function check(name, valid) { report.checks[name] = !!valid; assert(valid, name); }
try {
  const active = client();
  await active.start();
  check('v2NativeCapabilities', active.supportsWorkspaces && active.supportsFiles && active.supportsCancel);
  check('isolatedNativeNamespace', (await active.listWorkspaces()).namespace === 'siyuan-ai-cli-bridge');
  const workspace = await active.createWorkspace(workspaceDirectory, 'Acceptance');
  check('nativeWorkspaceCreated', workspace.path === workspaceDirectory);
  check('nativeWorkspaceRenamed', (await active.renameWorkspace(workspace.id, 'Verified')).title === 'Verified');
  const competing = client();
  await assert.rejects(competing.start(), /owned by another process/);
  check('secondRealDshWriterRefused', !competing.supportsWorkspaces);
  check('firstWriterRemainsUsable', (await active.listWorkspaces()).items.some(item => item.id === workspace.id));
  await active.ensureSession('acceptance-session', workspace.id);
  check('nativeSessionAttached', (await active.listWorkspaces()).items.find(item => item.id === workspace.id).sessionIds.includes('acceptance-session'));
  const original = Buffer.from('%PDF-1.4\nimmutable acceptance fixture\n');
  const staged = join(stagingDirectory, 'fixture.pdf');
  writeFileSync(staged, original, { mode: 0o600 });
  const file = await active.attachFile('acceptance-session', staged, 'fixture.pdf');
  const savedPath = await active.getFile('acceptance-session', file);
  const storedRelative = relative(home, savedPath);
  check('nativeFileLivesInTemporaryHome', storedRelative !== '..' && !storedRelative.startsWith('../') && !isAbsolute(storedRelative));
  check('nativeFileHashAndBytes', file.bytes === original.length && file.sha256 === createHash('sha256').update(original).digest('hex') && readFileSync(savedPath).equals(original));
  writeFileSync(staged, 'changed source');
  check('attachmentSnapshotIsImmutable', readFileSync(await active.getFile('acceptance-session', file)).equals(original));
  await assert.rejects(active.getFile('acceptance-session', { ...file, bytes: file.bytes + 1 }));
  check('forgedReferenceRejected', true);
  await assert.rejects(active.attachFile('acceptance-session', officialMetadata));
  check('outsideStagingRejected', true);
  // A generated 1x1 PNG with valid CRCs; its filename deliberately has no
  // image suffix, so the production importer must recognize the bytes.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  const stagedImage = join(stagingDirectory, 'image-bytes.bin');
  writeFileSync(stagedImage, png, { mode: 0o600 });
  const imageFile = await active.attachFile('acceptance-session', stagedImage, 'pixel.png');
  check('nativeImageNormalizedFromBytes', !!imageFile.image && imageFile.image.width === 1 && imageFile.image.height === 1 && /^sha256:[a-f0-9]{64}$/.test(imageFile.image.attachmentId));
  check('originalImageFileRemainsAvailable', readFileSync(await active.getFile('acceptance-session', imageFile)).equals(png));
  await assert.rejects(active.getFile('acceptance-session', { ...imageFile, image: { ...imageFile.image, width: 99 } }));
  check('forgedImageMetadataRejected', true);
  await assert.rejects(active.archiveSession('missing-session'));
  check('unknownArchiveDoesNotCreateSession', true);
  await active.archiveSession('acceptance-session');
  check('nativeSessionArchived', (await active.listWorkspaces()).archivedSessionIds.includes('acceptance-session'));
  // The production native pre-step gate rejects this archived Session before
  // inference. The SDK still records the accepted native file block durably.
  await active.promptWithFiles('acceptance-session', [{ type: 'text', text: 'Archived acceptance fixture: never run a model step.' }], [file, imageFile]);
  await active.request('session/wait', { sessionId: 'acceptance-session' });
  await active.unarchiveSession('acceptance-session');
  check('nativeSessionUnarchived', !(await active.listWorkspaces()).archivedSessionIds.includes('acceptance-session'));
  await active.ensureSession('draft-only', workspace.id);
  const draftFile = await active.attachFile('draft-only', staged, 'draft.txt');
  await active.deleteWorkspace(workspace.id);
  check('workspaceRemovalRetainsDirectory', existsSync(workspaceDirectory));
  await active.close();
  const events = logs('acceptance-session').split('\n').filter(Boolean).map(line => JSON.parse(line));
  check('nativeFileBlockPersisted', events.some(event => event.type === 'agent/inbox/spliced' && event.data.inserted?.some(message => message.content?.some(block => block.type === 'file' && block.attachment.attachmentId === file.attachmentId))));
  check('nativeImageBlockPersisted', events.some(event => event.type === 'agent/inbox/spliced' && event.data.inserted?.some(message => message.content?.some(block => block.type === 'image' && block.attachment.attachmentId === imageFile.image.attachmentId && block.attachment.width === 1 && !('data' in block)))));
  check('nativeTurnBlockedBeforeInference', events.some(event => event.type === 'turn/end' && event.data.reason.kind === 'blocked') && !events.some(event => event.type === 'assistant/message'));
  const draftBefore = logs('draft-only');
  const reopened = client();
  await reopened.start();
  check('draftSnapshotSurvivesRestart', readFileSync(await reopened.getFile('draft-only', draftFile), 'utf8') === 'changed source');
  await reopened.close();
  check('openingColdAttachmentAddsNoSessionEvents', draftBefore === logs('draft-only'));
  check('officialWorkspaceMetadataUntouched', readFileSync(officialMetadata, 'utf8') === 'official-desktop-workspace-sentinel');
  check('onlyWorkspaceDomainUsesPluginNamespace', readdirSync(join(home, 'storages', 'siyuan-ai-cli-bridge')).every(name => name === 'workspace.json'));
  check('noAssistantModelStarts', assistantStarts === 0);
  report.counts = { assistantModelStarts: assistantStarts, sdkPromptsSubmittedBehindArchivedGate: 1, userNotesRead: 0, userNotesWritten: 0 };
} catch (error) {
  report.failed = true;
  report.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  await Promise.allSettled(clients.map(instance => instance.close()));
  if (!options.keep) rmSync(directory, { recursive: true, force: true });
  report.fixtureRemoved = !existsSync(directory);
  if (options.keep) report.temporaryFixture = directory;
  report.finishedAt = new Date().toISOString();
  const resultDirectory = join(repository, '.live-results');
  mkdirSync(resultDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(join(resultDirectory, 'workspaces-report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
}
