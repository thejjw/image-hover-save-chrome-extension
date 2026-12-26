// Blob URLs must be created outside the MV3 service worker and kept alive until completion.
const mediaBlobUrls = new Map();
const JXL_TIMEOUT_MS = 22_000;
const JXL_MAX_INPUT_BYTES = 64 * 1024 * 1024;

async function fetchAndConvertToJxl(url) {
    const controller = new AbortController();
    const { signal } = controller;
    let worker;
    // Share one deadline across the download and encode to stay below MV3 idle expiry.
    const timeout = setTimeout(() => controller.abort(new Error('JPEG XL conversion timed out')), JXL_TIMEOUT_MS);
    try {
        const { blob } = await fetchMedia(url, signal);
        signal.throwIfAborted();
        worker = new Worker('./jxl-worker.js', { type: 'module' });
        return await new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            worker.onerror = worker.onmessageerror = () => reject(new Error('JPEG XL worker failed'));
            worker.onmessage = ({ data }) => {
                if (data?.blob?.type === 'image/jxl' && data.blob.size) {
                    resolve({ blob: data.blob });
                } else {
                    reject(new Error(data?.error || 'JPEG XL conversion failed'));
                }
            };
            worker.postMessage(blob);
        });
    } catch (error) {
        if (signal.aborted) throw signal.reason;
        controller.abort();
        throw error;
    } finally {
        clearTimeout(timeout);
        worker?.terminate();
    }
}

async function fetchMedia(url, jxlSignal) {
    const options = { cache: 'no-store', credentials: 'include' };
    if (jxlSignal) options.signal = jxlSignal;
    const response = await fetch(url, options);
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
        throw new Error(`Media server returned HTTP ${response.status}`);
    }
    if (/^(text\/html|application\/(json|xml))/i.test(contentType)) {
        throw new Error(`Media server returned ${contentType || 'non-media content'}`);
    }

    if (jxlSignal && Number(response.headers.get('content-length')) > JXL_MAX_INPUT_BYTES) {
        throw new Error('JPEG XL input exceeds 64 MiB');
    }
    const blob = await response.blob();
    if (!blob.size) {
        throw new Error('Media server returned an empty file');
    }
    if (jxlSignal && blob.size > JXL_MAX_INPUT_BYTES) {
        throw new Error('JPEG XL input exceeds 64 MiB');
    }
    return { blob, contentType };
}

async function prepareMediaBlob(message) {
    const { blob, contentType } = message.convertToJxl === true
        ? await fetchAndConvertToJxl(message.url)
        : await fetchMedia(message.url);

    const previousUrl = mediaBlobUrls.get(message.token);
    if (previousUrl) URL.revokeObjectURL(previousUrl);

    const objectUrl = URL.createObjectURL(blob);
    mediaBlobUrls.set(message.token, objectUrl);
    return { objectUrl, mimeType: blob.type || contentType, size: blob.size };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.target !== 'offscreen') return;

    if (message.type === 'ihs:prepare_media_blob') {
        prepareMediaBlob(message).then(result => {
            sendResponse({ success: true, ...result });
        }).catch(error => {
            sendResponse({ success: false, error: error.message });
        });
        return true;
    }

    if (message.type === 'ihs:release_media_blob') {
        const objectUrl = mediaBlobUrls.get(message.token);
        if (objectUrl) {
            URL.revokeObjectURL(objectUrl);
            mediaBlobUrls.delete(message.token);
        }
        sendResponse({ success: true });
    }
});
