import { ContextService, initialSystemPrompt } from "../../src/context/index.ts";
import type { ContextCatalogStore, StoredContextProfile } from "../../src/context/index.ts";
import type { RuntimeTool } from "../../src/runtime/index.ts";
import { registerBackendTimeTool } from "../../src/tools/index.ts";

export function mockCatalog(): ContextCatalogStore {
  return {
    initialize: items => [...items, { ...initialSystemPrompt }],
    insertPrompt: () => {}, deletePrompt: () => {}, update: () => {},
  };
}

export async function mockContext(catalog?: ContextCatalogStore, tools: RuntimeTool[] = [],
  readHistoryImage?: (id: string) => Promise<Buffer | undefined>) {
  let profiles: StoredContextProfile[] | undefined;
  const context = new ContextService({
    catalog: catalog ?? mockCatalog(), readHistoryImage,
    profiles: {
      load: async () => profiles,
      save: async next => { profiles = structuredClone(next.map(profile => ({ ...profile, version: 3 }))); },
    },
    tools: tools.map((tool, index) => tool.name === "get_backend_time" ? { ...registerBackendTimeTool(), tool } : {
      id: `tool.${index + 1}`, displayName: tool.name, sortOrder: index, tool, enabledByDefault: true,
    }),
  });
  await context.initialize();
  return context;
}
