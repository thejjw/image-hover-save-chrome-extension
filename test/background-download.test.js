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
                        objectUrl: `blob:chrome-extension://abcdefghijklmnop/${message.token}`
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
            async createDocument() {
                state.offscreenOpen = true;
                state.events.push({ type: 'offscreen-created' });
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
        `${source}\n;globalThis.__testApi = { downloadMedia, handleDownloadChanged };`,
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
