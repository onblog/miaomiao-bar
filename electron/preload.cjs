'use strict';

/**
 * The panel talks to the main process through this narrow, serialisable API.
 * No Node primitives are exposed to the renderer.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bar', {
  info: () => ipcRenderer.invoke('app:info'),

  /** Current clipboard preview + the actions that apply to it. */
  state: () => ipcRenderer.invoke('panel:state'),

  /** Run one action; resolves with the fresh state so the panel can repaint. */
  run: (id) => ipcRenderer.invoke('action:run', id),
  undo: () => ipcRenderer.invoke('action:undo'),

  /** Clipboard history. */
  historyAll: () => ipcRenderer.invoke('history:all'),
  historyRestore: (id) => ipcRenderer.invoke('history:restore', id),
  historyClear: () => ipcRenderer.invoke('history:clear'),
  historyDelete: (id) => ipcRenderer.invoke('history:delete', id),

  /** Settings. */
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),

  /** Region screenshot into the clipboard. */
  onNotice: (handler) => {
    ipcRenderer.on('panel:notice', (_event, notice) => handler(notice));
  },

  /** Appearance: the window material changes with the theme. */
  setAppearance: (theme) => ipcRenderer.invoke('appearance:set', theme),

  /** Open the image editor on the clipboard picture. */

  /** Inline editing. */
  fullText: () => ipcRenderer.invoke('clipboard:fullText'),
  writeText: (text) => ipcRenderer.invoke('clipboard:writeText', text),

  /** Storage buckets. */
  bucketsSave: (input) => ipcRenderer.invoke('buckets:save', input),
  bucketsRemove: (id) => ipcRenderer.invoke('buckets:remove', id),
  bucketsActivate: (id) => ipcRenderer.invoke('buckets:activate', id),

  hide: () => ipcRenderer.invoke('panel:hide'),

  // The menu bar icon quits on double click, which nobody discovers on their own.
  quit: () => ipcRenderer.invoke('app:quit'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  checkUpdate: () => ipcRenderer.invoke('update:check'),

  /** Update download: assembled and verified by the main process into ~/Downloads. */
  updateState: () => ipcRenderer.invoke('update:state'),
  updateRetry: () => ipcRenderer.invoke('update:retry'),
  updateCancel: () => ipcRenderer.invoke('update:cancel'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  updateShowFile: () => ipcRenderer.invoke('update:show-file'),
  onUpdate: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('update:event', listener);
    return () => ipcRenderer.removeListener('update:event', listener);
  },

  onVisibility: (handler) => {
    ipcRenderer.on('panel:visibility', (_event, visible) => handler(visible));
  },
  onRefresh: (handler) => {
    ipcRenderer.on('panel:refresh', () => handler());
  },
  onView: (handler) => {
    ipcRenderer.on('panel:view', (_event, view) => handler(view));
  },
});
