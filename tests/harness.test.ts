import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessClient, HarnessRpcError } from "../src/harness";

let directory: string;
let script: string;
const clients: HarnessClient[] = [];

beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "siyuan-harness-rpc-")));
    script = join(directory, "fake server.mjs");
    await writeFile(script, `
import readline from 'node:readline';
import {spawn} from 'node:child_process';
import {Socket} from 'node:net';
const lines = readline.createInterface({input: process.stdin});
let incoming;
let knownSession=false;
let liveSession=false;
let lastPrompt;
const controls=[];
const send = (frame) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...frame})+'\\n');
if(process.env.TEST_BRIDGE_FAILURE)process.stderr.write('Workspace metadata is owned by another process\\n');
if(process.env.TEST_NATIVE_BRIDGE) {
  const control = readline.createInterface({input:new Socket({fd:3,readable:true,writable:false})});
  control.on('line',line=>{
    const frame=JSON.parse(line);controls.push({method:frame.method,params:frame.params});
    const reply=result=>send({id:frame.id,result});
    if(frame.method==='models/list'){reply({models:[{provider:'configured',providerName:'Configured',id:'native-model',name:'Native model',reasoning:['off','high']}],errors:[]});return;}
    if(frame.method==='workspace/list'){reply({namespace:'siyuan-ai-cli-bridge',items:[],archivedSessionIds:[]});return;}
    if(frame.method==='workspace/create'){reply({id:'workspace-native',path:frame.params.path,title:frame.params.title||'Workspace',sessionIds:[],createdAt:'now',updatedAt:'now'});return;}
    if(frame.method==='session/exists'){reply({exists:knownSession||frame.params.sessionId==='persisted',live:liveSession,archived:frame.params.sessionId==='archived'});return;}
    if(frame.method==='session/archive'&&frame.params.sessionId==='missing'){send({id:frame.id,error:{code:-32004,message:'Session does not exist'}});return;}
    if(frame.method==='session/attach-file'){reply({attachmentId:'sha256:'+'a'.repeat(64),name:frame.params.name||'file',bytes:12});return;}
    if(frame.method==='session/validate-files'&&process.env.TEST_REJECT_FILES){send({id:frame.id,error:{code:-32000,message:'Native attachment integrity failure'}});return;}
    if(frame.method==='session/file-path'){reply({path:'/native-store/snapshot.pdf'});return;}
    reply({});if(frame.method==='session/cancel')send({method:'test.cancelled',params:{sessionId:frame.params.sessionId}});
  });
  send({method:'session.stream.ready',params:process.env.TEST_NATIVE_WORKSPACES?{version:2,namespace:'siyuan-ai-cli-bridge',capabilities:{assistantStream:true,cancel:true,workspaces:true,files:true}}:{version:1,capabilities:{assistantStream:true,cancel:true}}});
}
lines.on('line', line => {
  const frame = JSON.parse(line);
  if (!frame.method) {incoming = frame; return;}
  const reply = result => send({id:frame.id,result});
  if(frame.method === 'initialize') {reply({serverInfo:{name:'fake'}}); return;}
  if(frame.method === 'inspect') {reply({args:process.argv.slice(2),home:process.env.DSH_HOME,cwd:process.cwd(),stagingDirectory:process.env.SIYUAN_DSH_STAGING_DIRECTORY,params:frame.params,pid:process.pid,controls,lastPrompt,knownSession,liveSession}); return;}
  if(frame.method === 'session/working-directory/get'||frame.method==='session/resume'){knownSession=true;liveSession=true;reply({cwd:process.cwd()});return;}
  if(frame.method === 'session/prompt') {
    lastPrompt=frame.params;
    if(process.env.TEST_FAIL_SDK_PROMPT){send({id:frame.id,error:{code:-32000,message:'SDK rejected after dispatch'}});return;}
    process.stdout.write('harmless startup line\\n');
    send({method:'session.event',params:{sessionId:frame.params.sessionId,event:{type:'assistant/message',seq:1,data:{message:{id:'a',role:'assistant',content:[{type:'text',text:'你好'}]}}}}});
    reply({messageId:'message-1'}); return;
  }
  if(frame.method === 'ask-client') {send({id:'server-1',method:'approve',params:{}}); setTimeout(()=>reply(incoming),20); return;}
  if(frame.method === 'fail') {send({id:frame.id,error:{code:-32000,message:'API_KEY='+process.env.TEST_API_KEY}}); return;}
  if(frame.method === 'log') {process.stderr.write('Bearer '+process.env.TEST_API_KEY+'\\n'+'x'.repeat(5000)+'\\n'); reply({}); return;}
  if(frame.method === 'crash') {setTimeout(()=>process.exit(7),5); return;}
  if(frame.method === 'spawn-child') {
    const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000);process.send('ready')"],{stdio:['ignore','ignore','ignore','ipc']});
    child.once('message',()=>reply({pid:child.pid}));return;
  }
  if(frame.method === 'shutdown') {if(process.env.HANG_SHUTDOWN)return;reply({});setTimeout(()=>process.exit(0),10); return;}
  if(frame.method === 'hang') return;
  if(frame.method === 'delay') {setTimeout(()=>reply({done:true}),40);return;}
  reply({});
});
`);
});

afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(clients.splice(0).map(client => client.close()));
    await rm(directory, { recursive: true, force: true });
});

function create(extra = {}) {
    const client = new HarnessClient({ command: script, nodePath: process.execPath, cwd: directory, model: "fake", provider: "fake", ...extra });
    clients.push(client);
    return client;
}

describe("Harness JSON-RPC subprocess", () => {
    it("fails startup when SDK initialize succeeds but the required native bridge never activates", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const client = create({ requireNativeBridge: true, env: { TEST_BRIDGE_FAILURE: "1" } });
        const started = client.start();
        const rejected = expect(started).rejects.toThrow(/原生工作区与文件桥接未就绪.*owned by another process/);
        // A real child SDK can answer initialize/inspect while its native
        // management plugin failed. Successful SDK initialization is insufficient.
        const inspected = await client.request("inspect");
        expect(inspected.pid).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(10_001);
        await rejected;
        expect(() => process.kill(inspected.pid, 0)).toThrow();
        expect(client.supportsWorkspaces).toBe(false);
    });

    it("accepts a v2 bridge handshake that arrived before SDK initialize resolved", async () => {
        const client = create({ requireNativeBridge: true, env: { TEST_NATIVE_BRIDGE: "1", TEST_NATIVE_WORKSPACES: "1" } });
        await client.start();
        expect(client.supportsWorkspaces).toBe(true);
        expect(client.supportsFiles).toBe(true);
    });
    it("requires explicit v2 capabilities for native workspaces and attachments while preserving ordinary prompts", async () => {
        const client = create({ env: { TEST_NATIVE_BRIDGE: "1" } });
        await client.start();
        expect(client.supportsWorkspaces).toBe(false);
        expect(client.supportsFiles).toBe(false);
        await expect(client.listWorkspaces()).rejects.toThrow("未提供原生工作区");
        await expect(client.attachFile("s1", "/tmp/file")).rejects.toThrow("未提供原生文件");
        await expect(client.prompt("s1", [{ type: "file", attachment: { attachmentId: "forged", name: "file", bytes: 1 } }])).rejects.toThrow("未提供原生文件");
        expect(await client.prompt("s1", [{ type: "text", text: "ordinary message" }])).toEqual({ messageId: "message-1" });
    });

    it("uses the separate native controls to ensure a session, stage a durable snapshot and validate it before SDK prompt", async () => {
        const client = create({ stagingDirectory: directory, env: { TEST_NATIVE_BRIDGE: "1", TEST_NATIVE_WORKSPACES: "1" } });
        await client.start();
        expect(client.supportsWorkspaces).toBe(true);
        expect(client.supportsFiles).toBe(true);
        expect(await client.listWorkspaces()).toMatchObject({ namespace: "siyuan-ai-cli-bridge", items: [] });
        const workspace = await client.createWorkspace(directory, "Research");
        await client.ensureSession("s1", workspace.id);
        const file = await client.attachFile("s1", join(directory, "controlled"), "snapshot.pdf");
        await client.promptWithFiles("s1", [{ type: "text", text: "read attached" }], [file]);
        const inspected = await client.request("inspect");
        expect(inspected.stagingDirectory).toBe(directory);
        expect(inspected.controls.map(item => item.method)).toEqual(["workspace/list", "workspace/create", "session/exists", "workspace/attach-session", "session/attach-file", "session/validate-files"]);
        expect(inspected.lastPrompt).toEqual({ sessionId: "s1", contentBlocks: [{ type: "text", text: "read attached" }, { type: "file", attachment: { attachmentId: "sha256:" + "a".repeat(64), name: "snapshot.pdf", bytes: 12 } }] });
        expect(inspected.controls.at(-1).params).toEqual({ sessionId: "s1", files: [{ attachmentId: "sha256:" + "a".repeat(64), name: "snapshot.pdf", bytes: 12 }] });
    });

    it("does not create sessions while archiving or opening a historical attachment", async () => {
        const client = create({ env: { TEST_NATIVE_BRIDGE: "1", TEST_NATIVE_WORKSPACES: "1" } });
        await client.start();
        await expect(client.archiveSession("missing")).rejects.toThrow("does not exist");
        const file = { attachmentId: "sha256:" + "a".repeat(64), name: "snapshot.pdf", bytes: 12 };
        expect(await client.getFile("persisted", file)).toBe("/native-store/snapshot.pdf");
        const inspected = await client.request("inspect");
        expect(inspected.knownSession).toBe(false);
        expect(inspected.liveSession).toBe(false);
        expect(inspected.controls.map(item => item.method)).toEqual(["session/archive", "session/file-path"]);
        await expect(client.ensureSession("archived")).rejects.toThrow("先恢复");
    });

    it("refuses the SDK prompt when the native attachment integrity check fails", async () => {
        const client = create({ env: { TEST_NATIVE_BRIDGE: "1", TEST_NATIVE_WORKSPACES: "1", TEST_REJECT_FILES: "1" } });
        await client.start();
        const failure = await client.prompt("s1", [{ type: "file", attachment: { attachmentId: "sha256:" + "a".repeat(64), name: "snapshot.pdf", bytes: 12 } }]).catch(error => error);
        expect(failure).toMatchObject({ message: "Native attachment integrity failure", dispatched: false });
        expect((await client.request("inspect")).lastPrompt).toBeUndefined();
    });

    it("does not classify an SDK prompt failure after dispatch as a recoverable preflight rejection", async () => {
        const client = create({ env: { TEST_NATIVE_BRIDGE: "1", TEST_NATIVE_WORKSPACES: "1", TEST_FAIL_SDK_PROMPT: "1" } });
        await client.start();
        const failure = await client.prompt("s1", [{ type: "file", attachment: { attachmentId: "sha256:" + "a".repeat(64), name: "snapshot.pdf", bytes: 12 } }]).catch(error => error);
        expect(failure.message).toContain("after dispatch");
        expect(failure.dispatched).toBeUndefined();
        expect((await client.request("inspect")).lastPrompt.sessionId).toBe("s1");
    });

    it("sends stored image refs as native image blocks without retaining encoded bytes or UI metadata", async () => {
        const client = create({ env: { TEST_NATIVE_BRIDGE: "1", TEST_NATIVE_WORKSPACES: "1" } });
        await client.start();
        const image = { attachmentId: "sha256:" + "b".repeat(64), mediaType: "image/png", width: 1, height: 1, bytes: 68, name: "photo.png" };
        const file = { attachmentId: "sha256:" + "a".repeat(64), name: "photo.png", bytes: 100, sha256: "a".repeat(64), image };
        await client.promptWithFiles("s1", [{ type: "text", text: "看图" }], [file]);
        const inspected = await client.request("inspect");
        expect(inspected.controls.at(-1)).toMatchObject({ method: "session/validate-files", params: { files: [file] } });
        expect(inspected.lastPrompt.contentBlocks).toEqual([{ type: "text", text: "看图" }, { type: "image", attachment: image }]);
        expect(JSON.stringify(inspected.lastPrompt)).not.toContain('"data"');
        expect(JSON.stringify(inspected.lastPrompt)).not.toContain('"sha256"');
    });

    it("reads the native model catalog over the bridge channel without sending prompts", async () => {
        const client = create({ env: { TEST_NATIVE_BRIDGE: "1" } });
        await client.start();
        expect(await client.listModels()).toEqual({ models: [{provider: 'configured', providerName: 'Configured', id: 'native-model', name: 'Native model', reasoning: ['off', 'high']}], errors: [] });
        expect(await client.request("inspect")).toHaveProperty("pid");
    });
    it("uses the bridge's separate control channel for native cancellation and reclaims it on close", async () => {
        const client = create({ env: { TEST_NATIVE_BRIDGE: "1" } });
        const notices: any[] = [];
        client.onNotification((method, params) => notices.push({ method, params }));
        await client.start();
        expect(client.supportsCancel).toBe(true);
        await client.cancel("s-precise");
        await client.request("inspect");
        expect(notices).toContainEqual({ method: "test.cancelled", params: { sessionId: "s-precise" } });
        await client.close();
        expect(client.supportsCancel).toBe(false);
        await expect(client.cancel("s-precise")).rejects.toThrow("未提供原生停止");
    });

    it("does not claim native cancellation without the versioned bridge handshake", async () => {
        const client = create();
        await client.start();
        expect(client.supportsCancel).toBe(false);
        await expect(client.cancel("s1")).rejects.toThrow("未提供原生停止");
        expect(await client.request("inspect")).toHaveProperty("pid");
    });

    it("launches without shell expansion and passes profile, overlays, environment and prompt identity", async () => {
        const client = create({ home: join(directory, "isolated home"), patches: ["a patch.yml", "$(touch SHOULD_NOT_EXIST).yml"] });
        const notifications: any[] = [];
        client.onNotification(() => { throw new Error("UI callback failure"); });
        client.onNotification((method, params) => notifications.push({ method, params }));
        await Promise.all([client.start(), client.start()]);
        const details = await client.request("inspect", { example: "保留中文" });
        expect(details).toMatchObject({ args: ["--profile", "sdk", "--patch", "a patch.yml", "--patch", "$(touch SHOULD_NOT_EXIST).yml"], home: join(directory, "isolated home"), cwd: directory, params: { example: "保留中文" } });
        expect(await client.prompt("s1", [{ type: "text", text: "hi" }])).toEqual({ messageId: "message-1" });
        expect(notifications[0]).toMatchObject({ method: "session.event", params: { sessionId: "s1", event: { data: { message: { content: [{ text: "你好" }] } } } } });
        await client.resume("s1");
    });

    it("times out an unresolved request and keeps the protocol usable", async () => {
        const client = create();
        await client.start();
        await expect(client.request("hang", {}, 30)).rejects.toThrow("操作可能仍在执行");
        expect(await client.request("inspect")).toHaveProperty("pid");
    });

    it("allows an unlimited wait with a non-positive timeout", async () => {
        const client = create();
        await client.start();
        expect(await client.request("delay", {}, 0)).toEqual({ done: true });
        expect(await client.request("delay", {}, -1)).toEqual({ done: true });
    });

    it("rejects pending requests when the runtime dies", async () => {
        const client = create();
        const exits: any[] = [];
        client.onExit(info => exits.push(info));
        await client.start();
        await expect(client.request("crash")).rejects.toThrow("7");
        await expect(client.request("inspect")).rejects.toThrow("未连接");
        expect(exits).toEqual([{ code: 7, signal: null, expected: false }]);
    });

    it("redacts errors and bounds stderr logs", async () => {
        const secret = "not-a-real-test-secret-123456";
        const client = create({ env: { TEST_API_KEY: secret } });
        const logs: string[] = [];
        client.onLog(message => logs.push(message));
        await client.start();
        const failure = await client.request("fail").catch(error => error);
        expect(failure).toBeInstanceOf(HarnessRpcError);
        expect(failure.code).toBe(-32000);
        expect(failure.message).not.toContain(secret);
        await client.request("log");
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(logs.join("\n")).not.toContain(secret);
        expect(logs.some(line => line.includes("[REDACTED]"))).toBe(true);
        expect(logs.every(line => line.length <= 2000)).toBe(true);
    });

    it("rejects unsupported server requests without approving them", async () => {
        const client = create();
        await client.start();
        expect(await client.request("ask-client")).toMatchObject({ id: "server-1", error: { code: -32601 } });
    });

    it("reclaims an uncooperative process and rejects its pending work", async () => {
        const client = create({ env: { HANG_SHUTDOWN: "1" } });
        await client.start();
        const { pid } = await client.request("inspect");
        const pending = expect(client.request("hang")).rejects.toThrow(/已退出|已关闭/);
        await Promise.all([client.close(), client.close()]);
        await pending;
        expect(() => process.kill(pid, 0)).toThrow();
    }, 10_000);

    it.skipIf(process.platform === "win32")("reclaims owned tool children after a graceful runtime exit", async () => {
        const client = create();
        await client.start();
        const { pid } = await client.request("spawn-child");
        expect(() => process.kill(pid, 0)).not.toThrow();
        await client.close();
        let alive = true;
        for (let attempt = 0; attempt < 20 && alive; attempt++) {
            try { process.kill(pid, 0); await new Promise(resolve => setTimeout(resolve, 20)); } catch { alive = false; }
        }
        expect(alive).toBe(false);
    });

    it("handles a missing executable without leaving a pending initialize", async () => {
        const client = create({ command: join(directory, "missing"), nodePath: undefined });
        await expect(client.start()).rejects.toThrow("无法启动 Harness");
    });
});
