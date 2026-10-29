'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Minimal, locked-down bridge. The renderer gets data in and nothing else.
 */
contextBridge.exposeInMainWorld('overlay', {
  /** Live net worth updates from GSI. Returns an unsubscribe function. */
  onData(callback) {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('overlay:data', handler);
    return () => ipcRenderer.removeListener('overlay:data', handler);
  },

  /** Settings (offsets, opacity, which extras to show). */
  onConfig(callback) {
    const handler = (_event, config) => callback(config);
    ipcRenderer.on('overlay:config', handler);
    return () => ipcRenderer.removeListener('overlay:config', handler);
  },

  /** Move mode: true while the user is dragging the readout into place. */
  onMoveMode(callback) {
    const handler = (_event, enabled) => callback(enabled);
    ipcRenderer.on('overlay:moveMode', handler);
    return () => ipcRenderer.removeListener('overlay:moveMode', handler);
  },

  ready() {
    ipcRenderer.send('overlay:ready');
  },
});
