const { contextBridge, ipcRenderer } = require('electron');

const isDev = process.argv.includes('--dev') || process.env.JINVOICE_DESKTOP_DEV === '1';

const api = {
    isDesktop: true,
    platform: process.platform,
    serverUrl: isDev
        ? (process.env.JINVOICE_DESKTOP_DEV_URL || 'http://127.0.0.1:5173')
        : (process.env.JINVOICE_DESKTOP_SERVER_URL || 'https://voice.jinworld.cn'),
    onPushToTalkChange: (callback) => {
        if (typeof callback !== 'function') {
            return () => {};
        }

        const listener = (_event, payload) => {
            callback(Boolean(payload?.pressed));
        };

        ipcRenderer.on('push-to-talk-change', listener);
        return () => ipcRenderer.removeListener('push-to-talk-change', listener);
    },
    setPushToTalkAccelerator: (accelerator) => ipcRenderer.invoke('push-to-talk:set-accelerator', accelerator),
    getPushToTalkAccelerator: () => ipcRenderer.invoke('push-to-talk:get-accelerator'),
    getDiagnostics: () => ipcRenderer.invoke('desktop:get-diagnostics')
};

contextBridge.exposeInMainWorld('jinvoiceDesktop', api);
