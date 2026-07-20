// Shared media download helpers for content scripts, the service worker, and tests.
(function exposeMediaUtils(root, factory) {
    const api = factory();

    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.IHSMediaUtils = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
    const MEDIA_EXTENSIONS = new Set([
        'avi', 'bmp', 'gif', 'jpeg', 'jpg', 'mkv', 'mov', 'mp4', 'png',
        'svg', 'webm', 'webp'
    ]);

    const MIME_EXTENSIONS = {
        'image/bmp': 'bmp',
        'image/gif': 'gif',
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/svg+xml': 'svg',
        'image/webp': 'webp',
        'video/avi': 'avi',
        'video/mp4': 'mp4',
        'video/quicktime': 'mov',
        'video/webm': 'webm',
        'video/x-matroska': 'mkv'
    };

    /** Return a filesystem-safe filename without changing its extension. */
    function sanitizeFilename(filename) {
        return String(filename || 'media')
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
            .replace(/[. ]+$/g, '')
            .slice(0, 180) || 'media';
    }

    /** Escape a literal URL for use as an exact declarativeNetRequest regex. */
    function escapeRegex(value) {
        return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    /** Choose an unused positive DNR rule ID from the extension's reserved range. */
    function findAvailableRuleId(rules, startId = 1000000) {
        const usedIds = new Set((rules || []).map(rule => rule.id));
        let ruleId = startId;

        while (usedIds.has(ruleId)) {
            ruleId += 1;
        }

        return ruleId;
    }

    /** Build a narrowly scoped session rule that adds the required Referer header. */
    function buildRefererRule(ruleId, mediaUrl, referer) {
        const parsedMediaUrl = new URL(mediaUrl);
        const parsedReferer = new URL(referer);

        if (!/^https?:$/.test(parsedMediaUrl.protocol) || !/^https?:$/.test(parsedReferer.protocol)) {
            throw new Error('Referer rules require HTTP or HTTPS URLs');
        }

        return {
            id: ruleId,
            priority: 1,
            action: {
                type: 'modifyHeaders',
                requestHeaders: [
                    { header: 'referer', operation: 'set', value: parsedReferer.href }
                ]
            },
            condition: {
                regexFilter: `^${escapeRegex(parsedMediaUrl.href)}$`,
                isUrlFilterCaseSensitive: true,
                requestDomains: [parsedMediaUrl.hostname],
                requestMethods: ['get'],
                resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'other']
            }
        };
    }

    function extensionFromMime(mimeType, fallbackExtension) {
        const normalizedMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
        return MIME_EXTENSIONS[normalizedMime] || fallbackExtension;
    }

    function extensionFromUrl(url, fallbackExtension) {
        try {
            const parsedUrl = new URL(url);
            const queryType = parsedUrl.searchParams.get('type')?.toLowerCase();
            if (queryType && MEDIA_EXTENSIONS.has(queryType)) {
                return queryType;
            }

            const pathnameExtension = parsedUrl.pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
            if (pathnameExtension && MEDIA_EXTENSIONS.has(pathnameExtension)) {
                return pathnameExtension;
            }
        } catch (error) {
            // The caller validates the final URL; use the fallback for filename generation.
        }

        return fallbackExtension;
    }

    /** Build a useful filename from the selected source, MIME type, and element metadata. */
    function buildMediaFilename(url, mimeType, fallbackExtension, dataNo) {
        const extension = extensionFromUrl(
            url,
            extensionFromMime(mimeType, fallbackExtension)
        );

        if (dataNo) {
            return sanitizeFilename(`media-${dataNo}.${extension}`);
        }

        try {
            const parsedUrl = new URL(url);
            let basename = decodeURIComponent(parsedUrl.pathname.split('/').pop() || 'media');
            const currentExtension = basename.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();

            if (!currentExtension || !MEDIA_EXTENSIONS.has(currentExtension)) {
                basename = basename.replace(/\.[^.]+$/, '') || 'media';
                basename += `.${extension}`;
            }

            return sanitizeFilename(basename);
        } catch (error) {
            return sanitizeFilename(`media.${extension}`);
        }
    }

    /** Resolve the browser-selected media URL and filename for an image or video element. */
    function resolveElementMedia(element, contextUrl) {
        const tagName = element?.tagName?.toUpperCase();

        if (tagName === 'IMG') {
            const url = element.currentSrc || element.src;
            return url ? {
                url,
                mimeType: '',
                filename: buildMediaFilename(url, '', 'jpg', '', contextUrl),
                mediaKind: 'image'
            } : null;
        }

        if (tagName !== 'VIDEO') {
            return null;
        }

        const sources = Array.from(element.querySelectorAll?.('source') || []);
        const currentSrc = element.currentSrc || '';
        const selectedSource = currentSrc
            ? sources.find(source => source.src === currentSrc)
            : sources.find(source => source.src);
        const url = currentSrc
            || selectedSource?.src
            || element.src;

        if (!url) {
            return null;
        }

        const mimeType = selectedSource?.type
            || selectedSource?.getAttribute?.('type')
            || element.getAttribute?.('type')
            || 'video/mp4';
        const dataNo = element.dataset?.no
            || element.getAttribute?.('data-no')
            || element.closest?.('[data-no]')?.dataset?.no
            || '';

        return {
            url,
            mimeType,
            filename: buildMediaFilename(url, mimeType, 'mp4', dataNo, contextUrl),
            mediaKind: 'video'
        };
    }

    return {
        buildMediaFilename,
        buildRefererRule,
        escapeRegex,
        findAvailableRuleId,
        resolveElementMedia,
        sanitizeFilename
    };
});
