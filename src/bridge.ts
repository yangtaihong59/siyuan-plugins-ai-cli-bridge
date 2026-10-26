import source from './runtime/stream-bridge.cjs?raw';

export const bridgeSource = source;

/** JSON strings are valid YAML scalars, including paths with spaces or colons. */
export function bridgePatch(path: string, stagingDirectory?: string): string {
    const modulePath = JSON.stringify(path);
    return `- insert:
    - id: siyuan-native-workspaces
      name: cordis:group
      group: true
      isolate:
        storage: true
        storageDomain: true
        storage.backend.json: true
        workspaceRegistry: true
        siyuanWorkspaceLease: true
      config:
        - id: siyuan-workspace-lease
          name: ${modulePath}
          config:
            role: workspace-lease
            lockDirectory: !!js dshHomePath('storages', 'siyuan-ai-cli-bridge.writer.lock')
        - id: siyuan-workspace-storage
          name: '@deepseek-ai/dsh-storage'
          inject: [siyuanWorkspaceLease]
        - id: siyuan-workspace-json
          name: '@deepseek-ai/dsh-storage-json'
          inject: [storage]
          config:
            root: !!js dshHomePath('storages', 'siyuan-ai-cli-bridge')
        - id: siyuan-workspace-domain
          name: '@deepseek-ai/dsh-storage-domain'
          inject: [storage, storage.backend.json]
          config:
            backend: json
        - id: siyuan-workspace-registry
          name: '@deepseek-ai/dsh-workspace'
          inject: [storageDomain, sessionPersistence]
        - id: siyuan-stream-bridge
          name: ${modulePath}
          inject: [workspaceRegistry, attachments, sessionPersistence]
          config:
            stagingDirectory: ${stagingDirectory ? JSON.stringify(stagingDirectory) : '!!js process.env.SIYUAN_DSH_STAGING_DIRECTORY'}
`;
}
