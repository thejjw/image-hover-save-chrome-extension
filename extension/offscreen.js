// Blob URLs must be created outside the MV3 service worker and kept alive until completion.
const mediaBlobUrls = new Map();

async function prepareMediaBlob(message) {
    const response = await fetch(message.url, {
        cache: 'no-store',
        credentials: 'include'
    });
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
        throw new Error(`Media server returned HTTP ${response.status}`);
    }
    if (/^(text\/html|application\/(json|xml))/i.test(contentType)) {
        throw new Error(`Media server returned ${contentType || 'non-media content'}`);
    }

    const blob = await response.blob();
    if (!blob.size) {
        throw new Error('Media server returned an empty file');
    }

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
