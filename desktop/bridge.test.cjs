const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function setup(origin) {
    const messages = [];
    const window = { chrome: { webview: { postMessage: m => messages.push(m) } }, addEventListener() {} };
    window.top = window;
    const code = fs.readFileSync(path.join(__dirname, 'bridge.js'), 'utf8');
    vm.runInNewContext('(' + code + ')("https://example.org")', {
        window, location: { origin, pathname: '/' }, crypto, setTimeout, clearTimeout
    });
    return { window, messages };
}

test('only the configured HTTPS origin receives the bridge', () => {
    assert.equal(setup('https://other.example.org').window.jinvoiceDesktop, undefined);
});

test('release, key change and teardown discard stale signals', async () => {
    const { window, messages } = setup('https://example.org');
    const api = window.jinvoiceDesktop;
    const events = [];
    const remove = api.onPushToTalkChange(value => events.push(value));
    const bind = async key => {
        const registration = api.setPushToTalkAccelerator(key);
        const id = Number(messages.at(-1).split(':')[1]);
        window.__jinvoiceKey(id, 'ready');
        assert.ok((await registration).ok);
        return id;
    };
    const id = await bind('KeyV');
    window.__jinvoiceKey(id, 'true');
    window.__jinvoiceKey(id, 'false');
    const next = await bind('Space');
    window.__jinvoiceKey(id, 'true');
    window.__jinvoiceKey(next, 'true');
    remove();
    window.__jinvoiceKey(next, 'false');
    assert.deepEqual(events, [true, false, true]);
    assert.match(messages.at(-1), /^jinvoice:\d+:$/);
    await assert.rejects(() => api.setPushToTalkAccelerator('   '));
});
