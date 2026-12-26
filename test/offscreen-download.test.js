const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createHarness(response, globals = {}) {
    const state = { created: [], fetches: [], revoked: [] };
    let listener;
    const context = {
        AbortController,
        ...globals,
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
            return typeof response === 'function' ? response(options) : response;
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

const workerPath = path.join(__dirname, '..', 'extension', 'jxl-worker.js');
const workerScript = new vm.Script(fs.readFileSync(workerPath, 'utf8'), { filename: workerPath });

function prepareImage({
    type = 'image/png', track = { frameCount: 1 }, width = 1, codec, stall, contentLength, size
} = {}) {
    const input = size === undefined ? new Blob(['source'], { type }) : { type, size };
    let expire;
    let bodyRead = false;
    const events = [];
    class ImageDecoder {
        tracks = {
            ready: Promise.resolve().then(() => { this.tracks.selectedTrack = track; })
        };
        async decode() {
            events.push('decode');
            return { image: { displayWidth: width, displayHeight: 1, close() { events.push('frame closed'); } } };
        }
        close() { events.push('decoder closed'); }
    }
    class OffscreenCanvas {
        getContext() {
            events.push('canvas');
            return {
                drawImage() {},
                getImageData() { return { width, height: 1, data: Uint8ClampedArray.of(1, 2, 3, 4) }; }
            };
        }
    }
    class Worker {
        postMessage(data) {
            if (stall === 'encode') {
                expire();
                return;
            }
            const self = { postMessage: result => this.onmessage({ data: result }) };
            const context = { self, Blob, ImageDecoder, OffscreenCanvas };
            workerScript.runInNewContext(context);
            context.loadEncoder = async () => codec;
            self.onmessage({ data });
        }
        terminate() { events.push('terminated'); }
    }
    const harness = createHarness(({ signal }) => {
        if (stall === 'fetch') {
            return new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason));
                expire();
            });
        }
        return {
            ok: true,
            headers: { get: name => name === 'content-type' ? type : contentLength },
            async blob() {
                bodyRead = true;
                return input;
            }
        };
    }, {
        Worker,
        setTimeout(callback, delay) {
            assert.equal(delay, 22_000);
            assert.equal(expire, undefined);
            expire = callback;
        },
        clearTimeout() { events.push('timer cleared'); }
    });
    const result = harness.send({
        target: 'offscreen',
        type: 'ihs:prepare_media_blob',
        token: 'image',
        url: 'https://media.example/image',
        convertToJxl: true
    });
    return { result, events, state: harness.state, get bodyRead() { return bodyRead; } };
}

test('registers JPEG XL bytes from the grown heap before releasing encoder memory', async () => {
    const allocations = [4, 8];
    const freed = [];
    const codec = {
        HEAPU8: new Uint8Array(12),
        _malloc() { return allocations.shift(); },
        _encode(ptr, width, height, sizeOut) {
            assert.deepEqual([...this.HEAPU8.subarray(ptr, ptr + 4)], [1, 2, 3, 4]);
            assert.equal(width * height, 1);
            this.HEAPU8 = new Uint8Array(16);
            new DataView(this.HEAPU8.buffer).setUint32(sizeOut, 2, true);
            this.HEAPU8.set([255, 10], 12);
            return 12;
        },
        _free(ptr) {
            freed.push(ptr);
            this.HEAPU8.fill(0);
        }
    };
    const { result, events, state } = prepareImage({ type: 'image/jpeg', codec });
    const prepared = await result;
    assert.equal(prepared.success, true, prepared.error);
    assert.equal(prepared.mimeType, 'image/jxl');
    assert.equal(prepared.size, 2);
    assert.equal(prepared.objectUrl, state.created[0].url);
    assert.deepEqual([...new Uint8Array(await state.created[0].blob.arrayBuffer())], [255, 10]);
    assert.deepEqual(freed.sort((a, b) => a - b), [4, 8, 12]);
    assert.deepEqual(events, ['decode', 'canvas', 'frame closed', 'decoder closed', 'timer cleared', 'terminated']);
});

test('rejects unsupported formats and non-static tracks before decoding', async () => {
    for (const options of [
        { type: 'image/gif' },
        { type: 'image/webp', track: { animated: true, frameCount: 1 } },
        { type: 'image/png', track: { frameCount: 2 } }
    ]) {
        const { result, events, state } = prepareImage(options);
        assert.equal((await result).success, false);
        assert.equal(events.includes('decode'), false);
        assert.equal(state.created.length, 0);
    }
});

test('rejects oversized images before allocating a canvas', async () => {
    const { result, events, state } = prepareImage({ width: 16_000_001 });
    assert.match((await result).error, /pixel limit/);
    assert.deepEqual(events, ['decode', 'frame closed', 'decoder closed', 'timer cleared', 'terminated']);
    assert.equal(state.created.length, 0);
});

test('releases allocations and leaves the original download to the caller on encoder failure', async () => {
    const freed = [];
    const allocations = [4, 8];
    const { result, state } = prepareImage({ codec: {
        HEAPU8: new Uint8Array(12),
        _malloc() { return allocations.shift(); },
        _encode() { return 0; },
        _free(ptr) { freed.push(ptr); }
    } });
    assert.equal((await result).success, false);
    assert.deepEqual(freed.sort(), [4, 8]);
    assert.equal(state.created.length, 0);
});

test('rejects oversized JPEG XL input before encoding, skipping the body when advertised', async () => {
    const limit = 64 * 1024 * 1024;
    for (const contentLength of [String(limit + 1), undefined, '1']) {
        const image = prepareImage({ contentLength, size: limit + 1 });
        assert.match((await image.result).error, /64 MiB/);
        assert.equal(image.bodyRead, contentLength !== String(limit + 1));
        assert.deepEqual(image.events, ['timer cleared']);
        assert.equal(image.state.created.length, 0);
    }
});

test('aborts a stalled JPEG XL fetch before starting a worker', async () => {
    const { result, events, state } = prepareImage({ stall: 'fetch' });
    assert.match((await result).error, /timed out/);
    assert.equal(state.fetches[0].options.signal.aborted, true);
    assert.deepEqual(events, ['timer cleared']);
    assert.equal(state.created.length, 0);
});

test('allows exactly 64 MiB and terminates a stalled encoder without registering a download', async () => {
    const size = 64 * 1024 * 1024;
    const { result, events, state } = prepareImage({ stall: 'encode', size, contentLength: String(size) });
    assert.match((await result).error, /timed out/);
    assert.deepEqual(events, ['timer cleared', 'terminated']);
    assert.equal(state.created.length, 0);
});
