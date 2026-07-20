const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createHarness(response) {
    const state = { created: [], fetches: [], revoked: [] };
    let listener;
    const context = {
        Map,
        URL: {
            createObjectURL(blob) {
                const url = `blob:extension/${state.created.length + 1}`;
                state.created.push({ blob, url });
                return url;
            },
            revokeObjectURL(url) { state.revoked.push(url); }
        },
        chrome: {
            runtime: {
                onMessage: {
                    addListener(callback) { listener = callback; }
                }
            }
        },
        fetch: async (url, options) => {
            state.fetches.push({ url, options });
            return response;
        }
    };

    vm.createContext(context);
    const scriptPath = path.join(__dirname, '..', 'extension', 'offscreen.js');
    vm.runInContext(fs.readFileSync(scriptPath, 'utf8'), context, { filename: scriptPath });

    return {
        state,
        send(message) {
            return new Promise(resolve => {
                const asyncResponse = listener(message, {}, resolve);
                if (asyncResponse !== true) resolve(undefined);
            });
        }
    };
}

test('creates and releases a Blob URL for a valid media response', async () => {
    const blob = { size: 1024, type: 'video/mp4' };
    const harness = createHarness({
        ok: true,
        status: 200,
        headers: { get: () => 'video/mp4' },
        async blob() { return blob; }
    });

    const prepared = await harness.send({
        target: 'offscreen',
        type: 'ihs:prepare_media_blob',
        token: 'video-one',
        url: 'https://media.example/video.mp4'
    });
    assert.deepEqual(JSON.parse(JSON.stringify(prepared)), {
        success: true,
        objectUrl: 'blob:extension/1',
        mimeType: 'video/mp4',
        size: 1024
    });
    assert.deepEqual(JSON.parse(JSON.stringify(harness.state.fetches[0])), {
        url: 'https://media.example/video.mp4',
        options: { cache: 'no-store', credentials: 'include' }
    });

    await harness.send({
        target: 'offscreen',
        type: 'ihs:release_media_blob',
        token: 'video-one'
    });
    assert.deepEqual(harness.state.revoked, ['blob:extension/1']);
});

test('rejects an HTML denial response before creating a download', async () => {
    const harness = createHarness({
        ok: true,
        status: 200,
        headers: { get: () => 'text/html; charset=UTF-8' },
        async blob() { return { size: 100, type: 'text/html' }; }
    });

    const result = await harness.send({
        target: 'offscreen',
        type: 'ihs:prepare_media_blob',
        token: 'denied',
        url: 'https://media.example/denied'
    });

    assert.equal(result.success, false);
    assert.match(result.error, /text\/html/);
    assert.equal(harness.state.created.length, 0);
});
