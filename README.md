# SiYuan DeepSeek Harness

Chat with a locally installed DeepSeek Harness inside SiYuan. Stream replies, reasoning and tool activity, and drag notebooks, documents or blocks into the conversation.

This is an upgrade of **AI CLI Bridge**. The repository and plugin ID remain `siyuan-plugins-ai-cli-bridge`; the original Web panel, saved URL and block-ID drag-and-drop are preserved.

![Preview](preview.png)

## Use

Install or update from the SiYuan marketplace. Install DeepSeek Harness independently and complete its account/API configuration first. The plugin discovers the local runtime and reuses existing credentials. Harness requires a desktop frontend; browser and mobile frontends retain the Web panel.

New installations start in Harness. Existing Web configurations retain their mode and URL. Use **Harness** above the Web panel to return to chat. Plugin settings offer a default-panel selector and Web URL. Harness settings also include **网页面板 / Open Web panel**.

- Select models and reasoning effort from the live Harness catalogue.
- Stream text, reasoning and tools; stop and continue the same session.
- Compact, Balanced and Full display levels; Balanced folds activity after the entire turn finishes.
- Interim updates appear in the activity, with reasoning and tool calls between updates folded separately. The last answer is marked final only after a successful turn-end event and completion of the whole task, including subagents. Stopped or failed output stays in the activity.
- Drop notebooks/documents/blocks anywhere in the sidebar. Only the composer highlights; at most six references are accepted.
- References belong to the message that sends them. After sending, their snapshots appear below that message and the composer clears; later prompts use the same session without attaching those snapshots again. Failures before dispatch retain the draft. An unknown result after dispatch never restores or automatically resends it.
- Document/block references carry bounded snapshots and use native SiYuan hover previews. Valid SiYuan links in replies also preview and navigate.
- Click document/block attachment labels to open their source. New selections retain their source block; older selections without a source and notebook scopes remain previews.
- Notebook attachments define a retrieval scope rather than loading every document; connected note tools retrieve content as needed.
- Workspaces correspond to local folders. Use the workspace name in the header to add an existing folder or create a new one, then browse sessions, files, archives and the trash. Choose folder opens the device's native directory picker and fills in the path; cancelling keeps the form unchanged.
- Import durable workspace files from the Files tab. Use the plus beside a file to attach it to the current message, or use the composer file picker and external file drops for message attachments.
- File attachments preserve their original bytes below the sent message, independently of later changes to the source. An imported PDF is available for the runtime to read; importing it does not mean its contents have already been parsed.
- Rename, pin, archive, restore or move sessions to the trash. Trash is recoverable and does not permanently erase native DSH history. Removing a workspace retains its folder and files and leaves its sessions ungrouped.
- Browse other workspaces and edit their drafts while a task runs. Execution stays in its original workspace. One task runs at a time; navigation never relocates it or queues another prompt automatically.
- Safe Markdown and locally scrolling tables.

[SiYuan Sisyphus](https://github.com/yangtaihong59/siyuan-plugins-mcp-sisyphus) is the recommended note MCP server. The agent briefly suggests installing and connecting it when note tools are needed but unavailable. The plugin does not change global Harness profiles or auto-enable MCP for new users.

## Web panel and data

Set a complete HTTP/HTTPS URL in settings. The original iframe, waiting/error views, automatic retry, resizing behavior and block-ID text drag support remain. Website framing policy and authentication still apply.

Web configuration, Harness settings, workspaces and sessions are isolated under this plugin's `clients/<client-id>/`, retaining the names `ai-agent-bridge-config`, `harness-state.json` and `sessions/`. The client ID is generated and retained in browser localStorage rather than read from synchronized settings, so devices and browsers using the same account cannot overwrite each other's configuration. The first upgrade copies legacy configuration and histories, preserving the originals, session IDs and execution directories; subsequent loads use only the client namespace. Clearing browser localStorage or changing the access origin creates a new client namespace. Data from the standalone trial plugin stays in its original namespace and is not deleted or automatically merged. Leaving Harness closes its owned idle runtime; stop generation before switching panels.

Conversations and references may sync with the workspace. Submitted content goes to the model service configured in Harness, whose profile controls file, shell and network access. MCP tokens are excluded from saved state and patches. Replies never execute HTML. Local workspace paths may need rebinding on another device; a missing folder is never silently replaced with the default directory. Complete approvals, queued steering, concurrent execution, permanent session erasure and @ search are not implemented.

## Development

```sh
pnpm install
pnpm dev
pnpm make-link
pnpm check
pnpm test
pnpm build
```

`make-link` lets you select the workspace, or use `pnpm make-link --workspace /absolute/workspace`. It links `dev/` without overwriting an existing installation. Stop the plugin and back up an old directory before replacing it. `dist/` and `package.zip` retain the original plugin ID.

`pnpm preview:ui` uses shared components and demo data without a model or notes. The build checks the CJS entry, the Web branch without Node, switching guards and unload behavior. See [中文说明](README_zh_CN.md) and [ACCEPTANCE.md](ACCEPTANCE.md).

MIT License.
