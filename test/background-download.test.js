const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const mediaUtils = require('../extension/media-utils.js');

function eventStub() {
    return { addListener() {} };
}

function createHarness(existingState) {
    const state = existingState || {
        completeImmediately: false,
        downloadItems: new Map(),
        events: [],
        nextDownloadId: 1,
        offscreenMessages: [],
        offscreenOpen: false,
        rules: [],
        sentMessages: [],
        session: {}
    };

    const context = {
        console,
        Date,
        FileReader: class {},
        Math,
        Promise,
        Set,
        String,
        Uint8Array,
        URL,
        fetch: async () => ({ ok: false }),
        setTimeout,
        clearTimeout
    };

    context.importScripts = () => {
        context.IHSMediaUtils = mediaUtils;
    };
    context.chrome = {
        runtime: {
            id: 'abcdefghijklmnop',
            getURL(pathname) { return `chrome-extension://abcdefghijklmnop/${pathname}`; },
            async getContexts() { return state.offscreenOpen ? [{}] : []; },
            async sendMessage(message) {
                state.offscreenMessages.push(message);
                if (message.type === 'ihs:prepare_media_blob') {
                    const matchingRuleIds = state.rules
                        .filter(rule => new RegExp(rule.condition.regexFilter).test(message.url))
                        .map(rule => rule.id);
                    state.events.push({
                        type: 'blob-prepared',
                        token: message.token,
                        matchingRuleIds
                    });
                    return {
                        success: true,
                        objectUrl: `blob:chrome-extension://abcdefghijklmnop/${message.token}`,
                        ...state.blobResponse
                    };
                }
                if (message.type === 'ihs:release_media_blob') {
                    state.events.push({ type: 'blob-released', token: message.token });
                    return { success: true };
                }
            },
            onInstalled: eventStub(),
            onStartup: eventStub(),
            onMessage: eventStub()
        },
        offscreen: {
            async createDocument({ reasons }) {
                state.offscreenOpen = true;
                state.events.push({ type: 'offscreen-created', reasons: [...reasons] });
                await state.offscreenReady;
            }
        },
        action: {
            setBadgeText() {},
            setBadgeBackgroundColor() {}
        },
        contextMenus: {
            create() {},
            onClicked: eventStub()
        },
        declarativeNetRequest: {
            async getDynamicRules() { return []; },
            async updateDynamicRules() {},
            async getSessionRules() { return state.rules.map(rule => ({ ...rule })); },
            async isRegexSupported() { return { isSupported: true }; },
            async updateSessionRules(options) {
                await new Promise(resolve => setTimeout(resolve, 2));
                if (options.removeRuleIds) {
                    state.rules = state.rules.filter(rule => !options.removeRuleIds.includes(rule.id));
                    state.events.push({ type: 'rules-removed', ids: options.removeRuleIds });
                }
                if (options.addRules) {
                    for (const rule of options.addRules) {
                        if (state.rules.some(existing => existing.id === rule.id)) {
                            throw new Error(`Duplicate rule ID ${rule.id}`);
                        }
                        state.rules.push(rule);
                        state.events.push({ type: 'rule-added', id: rule.id });
                    }
                }
            }
        },
        downloads: {
            onChanged: eventStub(),
            async download(options) {
                if (state.downloadError) throw state.downloadError;
                const id = state.nextDownloadId++;
                state.events.push({
                    type: 'download-started',
                    id,
                    ruleIds: state.rules.map(rule => rule.id),
                    options
                });
                state.downloadItems.set(id, {
                    id,
                    state: state.completeImmediately ? 'complete' : 'in_progress',
                    filename: options.filename,
                    mime: 'video/mp4'
                });
                return id;
            },
            async search(query) {
                const item = state.downloadItems.get(query.id);
                return item ? [{ ...item }] : [];
            }
        },
        storage: {
            onChanged: eventStub(),
            sync: {
                set() {},
                get(key, callback) { callback?.({}); }
            },
            session: {
                async set(items) { Object.assign(state.session, items); },
                async get(key) { return { [key]: state.session[key] }; },
                async remove(key) { delete state.session[key]; }
            }
        },
        tabs: {
            query(options, callback) { callback?.([]); },
            async sendMessage(tabId, message, options) {
                state.sentMessages.push({ tabId, message, options });
                return { success: true };
            }
        }
    };

    vm.createContext(context);
    const backgroundPath = path.join(__dirname, '..', 'extension', 'background.js');
    const source = fs.readFileSync(backgroundPath, 'utf8');
    vm.runInContext(
        `${source}\n;globalThis.__testApi = { downloadMedia, handleDownloadChanged, prepareMediaBlob };`,
        context,
        { filename: backgroundPath }
    );

    return { api: context.__testApi, state };
}

function videoMessage(suffix) {
    return {
        url: `https://media.example/video.php?id=${suffix}&type=mp4`,
        filename: `video-${suffix}.mp4`,
        mimeType: 'video/mp4',
        mediaKind: 'video',
        downloadMode: 'cache',
        referer: `https://example.com/frame?id=${suffix}`,
        requestId: `request-${suffix}`
    };
}

function sender(frameId, documentId) {
    return {
        tab: { id: 42 },
        frameId,
        documentId,
        url: `https://example.com/frame?id=${frameId}`
    };
}

function imageMessage() {
    return {
        url: 'https://media.example/image?id=2',
        filename: 'photo:summer.v2.PNG',
        mimeType: 'image/png',
        mediaKind: 'image',
        downloadMode: 'normal',
        convertToJxl: true,
        requestId: 'request-image'
    };
}

test('waits for the offscreen receiver even when its context is already visible', async () => {
    const { api, state } = createHarness();
    state.blobResponse = { mimeType: 'image/jxl' };
    let markReady;
    state.offscreenReady = new Promise(resolve => { markReady = resolve; });

    const video = api.prepareMediaBlob(videoMessage('one').url, 'video', false);
    await new Promise(setImmediate);
    assert.equal(state.offscreenOpen, true);
    const image = api.prepareMediaBlob(imageMessage().url, 'image', true);
    await new Promise(setImmediate);
    assert.equal(state.offscreenMessages.length, 0);

    markReady();
    await Promise.all([video, image]);
    assert.deepEqual(state.offscreenMessages.map(message => message.token), ['video', 'image']);
    const creations = state.events.filter(event => event.type === 'offscreen-created');
    assert.equal(creations.length, 1);
    assert.deepEqual(creations[0].reasons.sort(), ['BLOBS', 'WORKERS']);
});

test('downloads JPEG XL under its new name and releases the Blob after restart', async () => {
    const { api, state } = createHarness();
    state.blobResponse = { mimeType: 'image/jxl' };
    const result = await api.downloadMedia(imageMessage(), sender(2));
    const preparation = state.events.find(event => event.type === 'blob-prepared');
    assert.deepEqual(preparation.matchingRuleIds, [1000000]);
    assert.equal(state.offscreenMessages[0].convertToJxl, true);

    const start = state.events.find(event => event.type === 'download-started');
    assert.deepEqual(start.ruleIds, []);
    assert.equal(start.options.url, 'blob:chrome-extension://abcdefghijklmnop/request-image');
    assert.equal(start.options.filename, 'photo_summer.v2.jxl');
    assert.equal(result.filename, start.options.filename);
    const metadata = state.session.ihs_download_1;
    assert.equal(metadata.filename, result.filename);
    assert.equal(metadata.mimeType, 'image/jxl');
    assert.equal(metadata.ruleId, null);
    assert.equal(metadata.blobToken, 'request-image');

    await createHarness(state).api.handleDownloadChanged({
        id: result.downloadId, state: { current: 'complete' }
    });
    assert.equal(state.sentMessages[0].message.filename, result.filename);
    assert.deepEqual(state.events.at(-1), { type: 'blob-released', token: 'request-image' });
});

test('reserves space for the JPEG XL suffix on long extensionless names', async () => {
    const { api, state } = createHarness();
    state.blobResponse = { mimeType: 'image/jxl' };
    const message = { ...imageMessage(), filename: 'a'.repeat(180) };
    const result = await api.downloadMedia(message, sender(2));
    assert.equal(result.filename, `${'a'.repeat(176)}.jxl`);
});

for (const blobResponse of [
    { success: false, error: 'Animated image' },
    { mimeType: 'image/png' },
    { mimeType: 'image/jxl', objectUrl: 'https://media.example/not-a-blob' }
]) {
    test(`falls back to the protected original for ${blobResponse.error || blobResponse.objectUrl || blobResponse.mimeType}`, async () => {
        const { api, state } = createHarness();
        state.blobResponse = blobResponse;
        const message = imageMessage();
        const result = await api.downloadMedia(message, sender(2));
        const start = state.events.find(event => event.type === 'download-started');
        assert.deepEqual(start.ruleIds, [1000000]);
        assert.equal(start.options.url, message.url);
        assert.equal(start.options.filename, 'photo_summer.v2.PNG');
        assert.equal(result.filename, start.options.filename);
        const metadata = state.session.ihs_download_1;
        assert.equal(metadata.mimeType, message.mimeType);
        assert.equal(metadata.ruleId, 1000000);
        assert.equal(metadata.blobToken, '');
        await api.handleDownloadChanged({ id: result.downloadId, state: { current: 'complete' } });
        assert.equal(state.rules.length, 0);
        assert.deepEqual(state.events.filter(event => event.type === 'blob-released'), [
            { type: 'blob-released', token: message.requestId }
        ]);
    });
}

test('releases JPEG XL when Chrome rejects the download', async () => {
    const { api, state } = createHarness();
    state.blobResponse = { mimeType: 'image/jxl' };
    state.downloadError = new Error('Download denied');
    await assert.rejects(api.downloadMedia(imageMessage(), sender(2)), /Download denied/);
    assert.equal(state.rules.length, 0);
    assert.deepEqual(state.events.at(-1), { type: 'blob-released', token: 'request-image' });
});

test('bypasses conversion without explicit opt-in or an HTTP(S) image URL', async () => {
    for (const overrides of [{ convertToJxl: false }, { url: 'data:image/png;base64,AA==' }]) {
        const { api, state } = createHarness();
        const message = { ...imageMessage(), ...overrides };
        await api.downloadMedia(message, sender(2));
        assert.equal(state.offscreenMessages.length, 0);
        assert.equal(state.events.find(event => event.type === 'download-started').options.url, message.url);
    }
});

test('fetches each video through its rule before starting the Blob download', async () => {
    const { api, state } = createHarness();

    const results = await Promise.all([
        api.downloadMedia(videoMessage('one'), sender(1, 'document-one')),
        api.downloadMedia(videoMessage('two'), sender(2, 'document-two'))
    ]);

    assert.deepEqual(results.map(result => result.downloadId), [1, 2]);
    assert.equal(state.rules.length, 0);

    const preparations = state.events.filter(event => event.type === 'blob-prepared');
    assert.deepEqual(
        preparations.map(event => event.matchingRuleIds),
        [[1000000], [1000001]]
    );

    const starts = state.events.filter(event => event.type === 'download-started');
    assert.equal(starts.length, 2);
    assert.ok(starts.every(event => event.options.url.startsWith('blob:chrome-extension://')));
});

test('keeps normal-mode video downloads on the direct URL path', async () => {
    const { api, state } = createHarness();
    const message = videoMessage('normal');
    message.downloadMode = 'normal';

    const result = await api.downloadMedia(message, sender(4, 'document-four'));
    const start = state.events.find(event => event.type === 'download-started');

    assert.equal(start.options.url, message.url);
    assert.equal(state.events.some(event => event.type === 'blob-prepared'), false);

    state.downloadItems.set(result.downloadId, {
        id: result.downloadId,
        state: 'complete',
        filename: 'C:\\Downloads\\video-normal.mp4',
        mime: 'video/mp4'
    });
    await api.handleDownloadChanged({
        id: result.downloadId,
        state: { current: 'complete' }
    });
});

test('reports completion to the original document and removes tracking state', async () => {
    const { api, state } = createHarness();
    const result = await api.downloadMedia(videoMessage('complete'), sender(7, 'document-seven'));
    state.downloadItems.set(result.downloadId, {
        id: result.downloadId,
        state: 'complete',
        filename: 'C:\\Downloads\\video-complete.mp4',
        mime: 'video/mp4'
    });

    await api.handleDownloadChanged({
        id: result.downloadId,
        state: { current: 'complete' }
    });

    assert.equal(state.rules.length, 0);
    assert.equal(state.session[`ihs_download_${result.downloadId}`], undefined);
    assert.ok(state.events.some(event => (
        event.type === 'blob-released' && event.token === 'request-complete'
    )));
    assert.deepEqual(JSON.parse(JSON.stringify(state.sentMessages)), [{
        tabId: 42,
        message: {
            type: 'ihs:download_status',
            state: 'complete',
            filename: 'video-complete.mp4',
            error: '',
            requestId: 'request-complete'
        },
        options: { documentId: 'document-seven' }
    }]);
});

test('reports interruption details and cleans up the session rule', async () => {
    const { api, state } = createHarness();
    const result = await api.downloadMedia(videoMessage('failure'), sender(9));
    state.downloadItems.set(result.downloadId, {
        id: result.downloadId,
        state: 'interrupted',
        filename: 'C:\\Downloads\\video-failure.mp4',
        error: 'SERVER_FORBIDDEN'
    });

    await api.handleDownloadChanged({
        id: result.downloadId,
        state: { current: 'interrupted' },
        error: { current: 'SERVER_FORBIDDEN' }
    });

    assert.equal(state.rules.length, 0);
    assert.equal(state.sentMessages[0].message.error, 'SERVER_FORBIDDEN');
    assert.deepEqual(
        JSON.parse(JSON.stringify(state.sentMessages[0].options)),
        { frameId: 9 }
    );
});

test('awaits immediate completion before returning and cleans up state', async () => {
    const { api, state } = createHarness();
    state.completeImmediately = true;

    const result = await api.downloadMedia(videoMessage('small'), sender(3, 'document-three'));

    assert.equal(result.downloadId, 1);
    assert.equal(state.rules.length, 0);
    assert.equal(state.session.ihs_download_1, undefined);
    assert.equal(state.sentMessages[0].message.state, 'complete');
});

test('recovers tracking and rule cleanup after a service-worker restart', async () => {
    const firstWorker = createHarness();
    const result = await firstWorker.api.downloadMedia(
        videoMessage('restart'),
        sender(5, 'document-five')
    );
    firstWorker.state.downloadItems.set(result.downloadId, {
        id: result.downloadId,
        state: 'complete',
        filename: 'C:\\Downloads\\video-restart.mp4',
        mime: 'video/mp4'
    });

    const restartedWorker = createHarness(firstWorker.state);
    await restartedWorker.api.handleDownloadChanged({
        id: result.downloadId,
        state: { current: 'complete' }
    });

    assert.equal(restartedWorker.state.rules.length, 0);
    assert.equal(restartedWorker.state.session.ihs_download_1, undefined);
    assert.deepEqual(
        JSON.parse(JSON.stringify(restartedWorker.state.sentMessages[0].options)),
        { documentId: 'document-five' }
    );
});
