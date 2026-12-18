import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, ConnectionState, RunUpdate } from "./bridge.ts";

const bridge: DesktopBridge = {
  settings: () => ipcRenderer.invoke("desktop:settings"),
  restore: () => ipcRenderer.invoke("desktop:restore"),
  connect: input => ipcRenderer.invoke("desktop:connect", input),
  takeover: id => ipcRenderer.invoke("desktop:takeover", id),
  cancelConnect: () => ipcRenderer.invoke("desktop:cancelConnect"),
  close: () => ipcRenderer.invoke("desktop:close"),
  copyText: text => ipcRenderer.invoke("desktop:copyText", text),
  openExternal: url => ipcRenderer.invoke("desktop:openExternal", url),
  models: id => ipcRenderer.invoke("desktop:models", id),
  info: () => ipcRenderer.invoke("desktop:info"),
  developerSettings: () => ipcRenderer.invoke("desktop:developerSettings"),
  saveDeveloperSettings: input => ipcRenderer.invoke("desktop:saveDeveloperSettings", input),
  compressionSettings: () => ipcRenderer.invoke("desktop:compressionSettings"),
  saveCompressionSettings: input => ipcRenderer.invoke("desktop:saveCompressionSettings", input),
  contextCatalog: () => ipcRenderer.invoke("desktop:contextCatalog"),
  createSystemPrompt: input => ipcRenderer.invoke("desktop:createSystemPrompt", input),
  deleteSystemPrompt: id => ipcRenderer.invoke("desktop:deleteSystemPrompt", id),
  saveContextCatalogItem: (id, input) => ipcRenderer.invoke("desktop:saveContextCatalogItem", id, input),
  saveContextCatalogOrder: (kind, itemIds) => ipcRenderer.invoke("desktop:saveContextCatalogOrder", kind, itemIds),
  contextProfile: usage => ipcRenderer.invoke("desktop:contextProfile", usage),
  contextPreview: input => ipcRenderer.invoke("desktop:contextPreview", input),
  saveContextProfile: (usage, input) => ipcRenderer.invoke("desktop:saveContextProfile", usage, input),
  modelSettings: () => ipcRenderer.invoke("desktop:modelSettings"),
  savePolicy: (input, id) => ipcRenderer.invoke("desktop:savePolicy", input, id),
  deletePolicy: id => ipcRenderer.invoke("desktop:deletePolicy", id),
  setUsage: (usage, input) => ipcRenderer.invoke("desktop:setUsage", usage, input),
  providers: () => ipcRenderer.invoke("desktop:providers"),
  saveProvider: (input, id) => ipcRenderer.invoke("desktop:saveProvider", input, id),
  deleteProvider: id => ipcRenderer.invoke("desktop:deleteProvider", id),
  testProvider: (input, id) => ipcRenderer.invoke("desktop:testProvider", input, id),
  conversations: () => ipcRenderer.invoke("desktop:conversations"),
  createConversation: () => ipcRenderer.invoke("desktop:createConversation"),
  conversation: id => ipcRenderer.invoke("desktop:conversation", id),
  latestRequestUsage: scope => ipcRenderer.invoke("desktop:latestRequestUsage", scope),
  requestRecords: scope => ipcRenderer.invoke("desktop:requestRecords", scope),
  requestRecord: (scope, id) => ipcRenderer.invoke("desktop:requestRecord", scope, id),
  scheduledTaskSummary: () => ipcRenderer.invoke("desktop:scheduledTaskSummary"),
  scheduledTaskUpcoming: () => ipcRenderer.invoke("desktop:scheduledTaskUpcoming"),
  scheduledTaskRuns: query => ipcRenderer.invoke("desktop:scheduledTaskRuns", query),
  scheduledTaskRun: id => ipcRenderer.invoke("desktop:scheduledTaskRun", id),
  scheduledTaskPlans: query => ipcRenderer.invoke("desktop:scheduledTaskPlans", query),
  saveScheduledTaskPlan: (input, id) => ipcRenderer.invoke("desktop:saveScheduledTaskPlan", input, id),
  enableScheduledTaskPlan: (id, enabled) => ipcRenderer.invoke("desktop:enableScheduledTaskPlan", id, enabled),
  acknowledgeScheduledTaskFailures: ids => ipcRenderer.invoke("desktop:acknowledgeScheduledTaskFailures", ids),
  retryScheduledTaskRun: (id, requestId) => ipcRenderer.invoke("desktop:retryScheduledTaskRun", id, requestId),
  uploadImage: bytes => ipcRenderer.invoke("desktop:uploadImage", bytes),
  readImage: id => ipcRenderer.invoke("desktop:readImage", id),
  submit: (id, message) => ipcRenderer.invoke("desktop:submit", id, message),
  persistentChat: () => ipcRenderer.invoke("desktop:persistentChat"),
  submitPersistentChat: message => ipcRenderer.invoke("desktop:submitPersistentChat", message),
  cancel: target => ipcRenderer.invoke("desktop:cancel", target),
  watch: target => ipcRenderer.invoke("desktop:watch", target),
  onRun: handler => {
    const listener = (_event: Electron.IpcRendererEvent, update: RunUpdate) => handler(update);
    ipcRenderer.on("desktop:run", listener);
    return () => ipcRenderer.removeListener("desktop:run", listener);
  },
  onConnection: handler => {
    const listener = (_event: Electron.IpcRendererEvent, state: ConnectionState) => handler(state);
    ipcRenderer.on("desktop:connection", listener);
    return () => ipcRenderer.removeListener("desktop:connection", listener);
  },
};
contextBridge.exposeInMainWorld("alice", bridge);
