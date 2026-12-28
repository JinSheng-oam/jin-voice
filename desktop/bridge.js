function (server) {
    if (window !== window.top) return;
    if (location.origin !== server || location.pathname !== '/') return;
    const listeners = new Set();
    const send = message => window.chrome.webview.postMessage(message);
    let id = crypto.getRandomValues(new Uint32Array(1))[0];
    let pending;
    let state = {};
    function stop() {
        pending?.(null);
        id = (id + 1) >>> 0;
        send('jinvoice:' + id + ':');
        state = {};
    }
    window.__jinvoiceKey = (seq, value) => {
        if (seq !== id) return;
        if (value === 'ready' || value === 'unsupported') {
            pending?.(value === 'ready');
        } else if (state.listenerReady) {
            state.pressed = value === 'true';
            listeners.forEach(fn => fn(state.pressed));
        }
    };
    window.jinvoiceDesktop = Object.freeze({
        isDesktop: true, platform: 'win32', serverUrl: server,
        onPushToTalkChange(fn) {
            listeners.add(fn);
            return () => { listeners.delete(fn); if (!listeners.size) stop(); };
        },
        setPushToTalkAccelerator(code) {
            stop();
            const normalized = typeof code === 'string' ? code.trim() : '';
            if (!normalized) {
                state = { accelerator: '', listenerActive: false, listenerReady: false, pressed: false,
                    lastError: '全局按键不能为空' };
                return Promise.reject(new Error(state.lastError));
            }
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    id = (id + 1) >>> 0;
                    send('jinvoice:' + id + ':');
                    pending?.(false);
                }, 3000);
                pending = ok => {
                    clearTimeout(timer);
                    pending = null;
                    if (ok === null) return resolve({ ok: false, cancelled: true });
                    state = { accelerator: normalized, listenerActive: ok, listenerReady: ok, pressed: false,
                        lastError: ok ? null : '全局按键不可用，请重新选择' };
                    if (ok) resolve({ ok, accelerator: normalized });
                    else reject(new Error(state.lastError));
                };
                send('jinvoice:' + id + ':' + normalized);
            });
        },
        getPushToTalkAccelerator: async () => ({ ok: true, accelerator: state.accelerator }),
        getDiagnostics: async () => ({ ok: true, platform: 'win32', serverUrl: server, pushToTalk: { ...state } })
    });
    window.addEventListener('pagehide', stop);
    send('wails:runtime:ready');
}
