<script lang="ts">
    import { createEventDispatcher } from "svelte";
    import Icon from "./Icon.svelte";

    export let state: any;
    export let controller: any;
    const dispatch = createEventDispatcher();
    let view: "sessions" | "files" | "archive" | "trash" = "sessions";
    let pending = false;
    let error = "";
    let form: "" | "add" | "rename" | "remove" = "";
    let title = "";
    let path = "";
    let create = false;
    let editingChat = "";
    let chatTitle = "";
    let confirmArchive = "";
    let menuChat = "";
    let fileInput: HTMLInputElement;
    $: workspace = state?.workspaces?.find((item: any) => item.id === state.activeWorkspaceId);
    $: chats = (state?.chats ?? []).filter((item: any) => (item.workspaceId || "") === (state?.activeWorkspaceId || ""))
        .filter((item: any) => view === "trash" ? item.deletedAt : view === "archive" ? item.archivedAt && !item.deletedAt : !item.archivedAt && !item.deletedAt)
        .sort((a: any, b: any) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);
    $: locked = Boolean(state?.busy || state?.importingChatId || pending);

    async function run(action: () => any, close = false) {
        if (pending) return;
        pending = true; error = "";
        try { await action(); if (close) dispatch("close"); }
        catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
        finally { pending = false; }
    }
    function begin(kind: typeof form) {
        form = kind; title = kind === "rename" ? workspace?.title || "" : ""; path = ""; create = false;
    }
    async function chooseDirectory() {
        await run(async () => {
            const selected = await controller.chooseWorkingDirectory();
            if (selected) { path = selected; create = false; }
        });
    }
    async function saveWorkspace() {
        await run(async () => {
            if (form === "add") {
                if (!path.trim()) return;
                await controller.addWorkspace(path.trim(), title.trim() || undefined, create);
            }
            else if (form === "rename") await controller.renameWorkspace(workspace.id, title.trim());
            else if (form === "remove") await controller.removeWorkspace(workspace.id);
            form = "";
        });
    }
    function changeView(next: typeof view) {
        view = next; error = ""; editingChat = ""; confirmArchive = ""; menuChat = "";
        if (next === "files") void run(() => controller.listFiles(""));
    }
    async function selectWorkspace(event: Event) {
        const id = (event.currentTarget as HTMLSelectElement).value;
        await run(() => controller.selectWorkspace(id));
        form = "";
        if (view === "files") await run(() => controller.listFiles(""));
    }
    async function importFiles(event: Event) {
        const target = event.currentTarget as HTMLInputElement;
        const files = Array.from(target.files || []);
        target.value = "";
        if (files.length) await run(() => controller.importWorkspaceFiles(files, state.filesPath || ""));
    }
    async function archive(chat: any) {
        if (state.busy && state.runChatId === chat.id && confirmArchive !== chat.id) { confirmArchive = chat.id; return; }
        await run(() => controller.archiveChat(chat.id, confirmArchive === chat.id));
        confirmArchive = "";
    }
    function bytes(value: number) {
        return value < 1024 ? `${value} B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KB` : `${(value / 1024 / 1024).toFixed(1)} MB`;
    }
    function up() {
        const parts = (state.filesPath || "").replace(/\\/g, "/").split("/").filter(Boolean);
        parts.pop(); return parts.join("/");
    }
</script>

<section class="workspace-panel" aria-label="工作区与会话管理">
    <div class="panel-heading"><span>工作区</span><button class="icon" aria-label="关闭工作区管理" on:click={() => dispatch("close")}><Icon name="close" size={16} /></button></div>
    <div class="workspace-choice">
        <select aria-label="选择工作区" value={state?.activeWorkspaceId || ""} disabled={pending} on:change={selectWorkspace}>
            <option value="">未分组</option>
            {#each state?.workspaces ?? [] as item (item.id)}<option value={item.id}>{item.title}</option>{/each}
        </select>
        <button title="添加工作区" aria-label="添加工作区" class="icon" disabled={locked} on:click={() => begin("add")}><Icon name="plus" size={17} /></button>
    </div>
    {#if workspace}
        <div class="workspace-path" title={workspace.path}>{workspace.path}</div>
        <div class="workspace-actions"><button disabled={locked} on:click={() => begin("rename")}>重命名</button><button disabled={locked} on:click={() => begin("remove")}>移除工作区</button></div>
    {/if}
    {#if form}
        <form class="workspace-form" on:submit|preventDefault={saveWorkspace}>
            {#if form === "add"}
                <label>工作区名称<input bind:value={title} placeholder="默认使用文件夹名称" disabled={pending} /></label>
                <label>文件夹路径<span class="directory-field"><input bind:value={path} placeholder={create ? "新文件夹的完整路径" : "选择文件夹，或输入完整路径"} required disabled={pending} /><button type="button" class="directory-button" disabled={locked} aria-label="在设备上选择工作区文件夹" on:click={chooseDirectory}>{pending ? "选择中…" : "选择文件夹…"}</button></span></label>
                <label class="create-choice"><input type="checkbox" bind:checked={create} disabled={pending} />在此路径新建文件夹</label>
            {:else if form === "rename"}<label>工作区名称<input bind:value={title} required disabled={pending} /></label>
            {:else}<p>移除“{workspace?.title}”的注册，保留文件夹和全部文件，会话将进入未分组。</p>{/if}
            <div class="form-actions"><button type="button" disabled={pending} on:click={() => form = ""}>取消</button><button class="primary" disabled={pending || form === "rename" && !title.trim() || form === "add" && !path.trim()}>{pending ? "处理中…" : form === "remove" ? "确认移除" : "保存"}</button></div>
        </form>
    {/if}
    <nav aria-label="工作区内容"><button class:selected={view === "sessions"} on:click={() => changeView("sessions")}>会话</button><button class:selected={view === "files"} disabled={!workspace} on:click={() => changeView("files")}>文件</button><button class:selected={view === "archive"} on:click={() => changeView("archive")}>已归档</button><button class:selected={view === "trash"} on:click={() => changeView("trash")}>回收站</button></nav>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="panel-content">
        {#if view === "files"}
            <div class="file-toolbar"><button disabled={pending || !state.filesPath} on:click={() => run(() => controller.listFiles(up()))}><Icon name="back" size={13} />上级</button><span title={state.filesPath}>{state.filesPath || "工作区根目录"}</span><button disabled={locked} on:click={() => fileInput.click()}>导入文件</button></div>
            <input class="file-input" type="file" multiple bind:this={fileInput} on:change={importFiles} aria-label="导入工作区文件" />
            {#if state.filesLoading}<p class="empty" role="status">正在读取文件…</p>
            {:else if !state.workspaceFiles?.length}<p class="empty">此文件夹没有文件。导入文件后，可在多个会话中按需使用。</p>
            {:else}
                {#each state.workspaceFiles as file (file.path)}
                    <div class="file-row"><button class="file-name" title={file.name} disabled={pending} on:click={() => run(() => file.kind === "directory" ? controller.listFiles(file.path) : controller.openWorkspaceFile(file.path))}><Icon name={file.kind === "directory" ? "notebook" : "note"} size={15} /><span>{file.name}</span></button>{#if file.kind === "file"}<span class="file-size">{bytes(file.bytes)}</span><button class="file-attach" title="附加到当前消息" aria-label={`附加 ${file.name} 到当前消息`} disabled={locked || !state.activeChatId} on:click={() => run(() => controller.attachWorkspaceFile(file.path), true)}><Icon name="plus" size={15} /></button>{/if}</div>
                {/each}
            {/if}
        {:else}
            {#if view === "sessions"}<button class="new-chat" disabled={locked} on:click={() => run(() => controller.newChat(), true)}><Icon name="new" size={15} />新会话</button>{/if}
            {#if view === "trash"}<p class="retention">回收站保留历史和附件，可以恢复。DSH 原始记录不会永久删除。</p>{/if}
            {#if !chats.length}<p class="empty">{view === "archive" ? "暂无已归档会话" : view === "trash" ? "回收站为空" : "暂无会话，从新会话开始。"}</p>{/if}
            {#each chats as item (item.id)}
                <div class="session-row" class:current={item.id === state.activeChatId}>
                    {#if editingChat === item.id}
                        <form class="session-rename" on:submit|preventDefault={() => run(async () => { await controller.renameChat(item.id, chatTitle.trim()); editingChat = ""; })}><input aria-label="会话名称" bind:value={chatTitle} required /><button disabled={pending || !chatTitle.trim()}>保存</button><button type="button" on:click={() => editingChat = ""}>取消</button></form>
                    {:else}
                        <div class="session-heading"><button class="session-title" title={item.title} disabled={pending || Boolean(item.archivedAt || item.deletedAt)} on:click={() => run(() => controller.selectChat(item.id), true)}>{#if item.pinned}<span class="pin" aria-label="已置顶">↑</span>{/if}{#if state.busy && state.runChatId === item.id}<span class="running-dot" aria-label="执行中"></span>{/if}<span>{item.title || "新会话"}</span></button><button class="row-more" aria-label={`${item.title}的操作`} aria-expanded={menuChat === item.id} on:click={() => menuChat = menuChat === item.id ? "" : item.id}>···</button></div>{#if menuChat === item.id}<div class="row-actions">
                            <button disabled={locked} on:click={() => { editingChat = item.id; chatTitle = item.title; }}>重命名</button>
                            {#if !item.archivedAt && !item.deletedAt}<button disabled={locked} on:click={() => run(() => controller.pinChat(item.id, !item.pinned))}>{item.pinned ? "取消置顶" : "置顶"}</button><button disabled={pending || state.busy && state.runChatId !== item.id} on:click={() => archive(item)}>归档</button>{/if}
                            {#if item.deletedAt}<button disabled={locked} on:click={() => run(() => controller.restoreChat(item.id))}>恢复会话</button>{:else if item.archivedAt}<button disabled={locked} on:click={() => run(() => controller.unarchiveChat(item.id))}>恢复会话</button>{/if}
                            {#if !item.deletedAt}<button disabled={locked} on:click={() => run(() => controller.deleteChat(item.id))}>移至回收站</button>{/if}
                        </div>{/if}
                    {/if}
                    {#if confirmArchive === item.id}<div class="archive-confirm"><span>停止本会话的任务并归档？</span><button disabled={pending} on:click={() => archive(item)}>停止并归档</button><button on:click={() => confirmArchive = ""}>取消</button></div>{/if}
                </div>
            {/each}
        {/if}
    </div>
</section>

<style>
    .workspace-panel { display: flex; flex-direction: column; min-height: 0; max-height: 100%; padding: 12px; color: var(--dsh-text); background: var(--dsh-bg); font-size: 12px; }
    button, input, select { font: inherit; color: inherit; }
    button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; padding: 6px 8px; border: 0; border-radius: 6px; background: transparent; cursor: pointer; }
    button:hover:not(:disabled) { background: var(--dsh-surface); }
    button:disabled { cursor: not-allowed; opacity: .4; }
    button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--dsh-accent); outline-offset: 1px; }
    input, select { box-sizing: border-box; min-width: 0; padding: 7px 8px; border: 1px solid var(--dsh-border); border-radius: 6px; background: var(--dsh-bg); }
    .panel-heading, .workspace-choice, .workspace-actions, .form-actions, .session-heading, .file-toolbar, .file-row, .session-rename { display: flex; align-items: center; gap: 5px; }
    .panel-heading { justify-content: space-between; margin-bottom: 8px; font-weight: 600; }
    .icon { width: 27px; height: 27px; padding: 4px; color: var(--dsh-muted); flex-shrink: 0; }
    .workspace-choice select { flex: 1; width: 100%; }
    .workspace-path { margin: 6px 2px 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsh-muted); font-size: 10px; }
    .workspace-actions { margin: 3px 0 8px; color: var(--dsh-muted); }
    .workspace-actions button { padding: 4px 5px; font-size: 10px; }
    .workspace-form { margin: 6px 0 10px; padding: 10px; border: 1px solid var(--dsh-border); border-radius: 8px; }
    label { display: flex; flex-direction: column; gap: 5px; margin-bottom: 8px; color: var(--dsh-muted); font-size: 11px; }
    label input { width: 100%; color: var(--dsh-text); }
    .directory-field { display: flex; align-items: center; gap: 5px; min-width: 0; }
    .directory-field input { flex: 1; width: 0; }
    .directory-button { flex-shrink: 0; white-space: nowrap; padding: 7px 5px; background: var(--dsh-surface); color: var(--dsh-text); }
    label.create-choice { flex-direction: row; align-items: center; gap: 6px; }
    .create-choice input { width: auto; }
    .workspace-form p { margin: 0 0 8px; line-height: 1.7; }
    .form-actions { justify-content: flex-end; }
    button.primary { color: var(--dsh-accent); background: var(--dsh-surface); }
    nav { display: flex; flex-shrink: 0; gap: 2px; padding: 5px 0 8px; border-bottom: 1px solid var(--dsh-border); }
    nav button { flex: 1; padding: 6px 2px; white-space: nowrap; color: var(--dsh-muted); }
    nav button.selected { color: var(--dsh-text); background: var(--dsh-surface); }
    .panel-content { min-height: 0; overflow-y: auto; padding-top: 8px; }
    .empty, .retention { margin: 8px 3px; padding: 10px 0; color: var(--dsh-muted); line-height: 1.7; }
    .retention { font-size: 10px; padding: 0; }
    .error { margin: 8px 2px; color: var(--b3-card-error-color, #b2413d); overflow-wrap: anywhere; }
    .new-chat { justify-content: flex-start; width: 100%; color: var(--dsh-muted); margin-bottom: 5px; }
    .session-row { padding: 3px 4px; border-radius: 7px; }
    .session-row.current { background: var(--dsh-surface); }
    .session-title { justify-content: flex-start; flex: 1; min-width: 0; padding-inline: 5px; }
    .session-title > span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pin { color: var(--dsh-muted); }
    .running-dot { width: 5px; height: 5px; border-radius: 50%; background: var(--dsh-accent); flex-shrink: 0; }
    .row-more { padding: 2px 8px; flex-shrink: 0; color: var(--dsh-muted); }
    .row-actions { display: flex; flex-wrap: wrap; gap: 2px; padding: 4px 0 5px; border-top: 1px solid var(--dsh-border); margin: 3px 4px 0; }
    .row-actions button { justify-content: flex-start; white-space: nowrap; padding: 5px; font-size: 10px; color: var(--dsh-muted); }
    .session-rename { flex-wrap: wrap; }
    .session-rename input { flex: 1; width: 100%; }
    .archive-confirm { padding: 6px; color: var(--dsh-muted); font-size: 11px; }
    .archive-confirm > span { display: block; }
    .archive-confirm button { color: var(--dsh-accent); }
    .file-toolbar { margin-bottom: 7px; font-size: 10px; color: var(--dsh-muted); }
    .file-toolbar > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .file-toolbar button { padding: 5px 3px; flex-shrink: 0; }
    .file-input { display: none; }
    .file-name { flex: 1; min-width: 0; justify-content: flex-start; padding: 7px 3px; }
    .file-name span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .file-size { font-size: 10px; color: var(--dsh-muted); flex-shrink: 0; }
    .file-attach { padding: 5px; color: var(--dsh-muted); }
</style>
