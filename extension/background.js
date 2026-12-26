// Image Hover Save Extension - Background Script
// Copyright (c) Jaewoo Jeon (@thejjw) and Image Hover Save Extension Contributors
// SPDX-License-Identifier: zlib-acknowledgement

importScripts('media-utils.js');

// Debug flag - set to false to disable all console output
const DEBUG = false;

// Debug console wrapper
const debug = {
    log: (...args) => DEBUG && console.log(...args),
    error: (...args) => DEBUG && console.error(...args),
    warn: (...args) => DEBUG && console.warn(...args),
    info: (...args) => DEBUG && console.info(...args)
};

// Configuration
const CONFIG = {
    DEFAULT_HOVER_DELAY: 1500
};

const REFERER_RULE_ID_START = 1000000;
const DOWNLOAD_TRACKING_PREFIX = 'ihs_download_';
const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
let ruleAllocationQueue = Promise.resolve();
let creatingOffscreenDocument = null;

// Helper: update badge for specific tab
function updateBadge(disabled, excluded = false, tabId = null) {
    const text = disabled ? 'OFF' : (excluded ? 'EXCL' : '');
    const color = disabled ? '#d00' : '#ff8c00';
    
    if (tabId) {
        chrome.action.setBadgeText({ text, tabId });
        if (text) {
            chrome.action.setBadgeBackgroundColor({ color, tabId });
        }
    } else {
        chrome.action.setBadgeText({ text });
        if (text) {
            chrome.action.setBadgeBackgroundColor({ color });
        }
    }
    debug.log(`Badge updated: text="${text}", color="${color}", tabId=${tabId || 'all'}`);
}

// Set default settings on install
chrome.runtime.onInstalled.addListener(() => {
    chrome.storage.sync.set({
        ihs_enabled: true,
        ihs_hover_delay: CONFIG.DEFAULT_HOVER_DELAY
    });
    
    // Set initial badge state
    updateBadge(false, false);
    
    // Create context menu item for links
    chrome.contextMenus.create({
        id: "ihs-download-link",
        title: "Download Link",
        contexts: ["link"],
        documentUrlPatterns: ["http://*/*", "https://*/*"]
    });
    
    // Create context menu item for videos
    chrome.contextMenus.create({
        id: "ihs-download-video",
        title: "Download Video",
        contexts: ["video"],
        documentUrlPatterns: ["http://*/*", "https://*/*"]
    });
    
    // Create context menu item for images
    chrome.contextMenus.create({
        id: "ihs-download-image",
        title: "Download Image",
        contexts: ["image"],
        documentUrlPatterns: ["http://*/*", "https://*/*"]
    });
    
    debug.log('Extension installed, default settings applied');
    
    // Clear all existing dynamic rules on install to start fresh
    chrome.declarativeNetRequest.getDynamicRules((rules) => {
        const ruleIds = rules.map(r => r.id);
        chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: ruleIds
        });
        debug.log('Stale dynamic rules cleared on install');
    });
});

// On startup, set badge state for all tabs
chrome.runtime.onStartup.addListener(() => {
    chrome.storage.sync.get('ihs_enabled', (data) => {
        const disabled = !data.ihs_enabled;
        chrome.tabs.query({}, (tabs) => {
            tabs.forEach(tab => {
                updateBadge(disabled, false, tab.id);
            });
        });
        debug.log('Extension startup, badge state set for all tabs');
    });

});

// Listen for storage changes to update badges
chrome.storage.onChanged.addListener((changes, areaName) => {
    if (changes.ihs_enabled && areaName === 'sync') {
        const disabled = !changes.ihs_enabled.newValue;
        debug.log('Extension enabled status changed:', !disabled);
        
        // Update badge for all tabs
        chrome.tabs.query({}, (tabs) => {
            tabs.forEach(tab => {
                updateBadge(disabled, false, tab.id);
            });
        });
    }
    
    if (changes.ihs_domain_exclusions && areaName === 'sync') {
        debug.log('Domain exclusions changed, content scripts will update automatically');
        // Content scripts will detect the storage change automatically
    }
});

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === "ihs-download-link") {
        downloadLinkDirectly(info.linkUrl);
    } else if (info.menuItemId === "ihs-download-video") {
        downloadVideoDirectly(info.srcUrl, tab, info);
    } else if (info.menuItemId === "ihs-download-image") {
        downloadImageDirectly(info.srcUrl, tab);
    }
});

// Handle download requests from content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'download_media') {
        downloadMedia(message, sender).then(result => {
            sendResponse({ success: true, ...result });
        }).catch(error => {
            debug.error('Media download failed:', error);
            sendResponse({ success: false, error: error.message });
        });
        return true;
    } else if (message.type === 'download_image') {
        downloadImage(message.url, message.filename, message.downloadMode);
    } else if (message.type === 'download_canvas_image') {
        downloadCanvasImage(message.dataUrl, message.filename);
    } else if (message.type === 'extract_canvas_image') {
        // For canvas extraction, we'll need to send a message back to content script
        sendResponse({ success: true });
    } else if (message.type === 'check_webp_animated') {
        // Check if WebP is animated (runs in background to bypass CORS)
        checkWebPAnimated(message.url).then(result => {
            sendResponse({ isAnimated: result });
        }).catch(error => {
            debug.error('Error checking WebP animation:', error);
            sendResponse({ isAnimated: null });
        });
        return true; // Keep message channel open for async response
    } else if (message.type === 'fetch_webp_for_conversion') {
        // Fetch full WebP image and return as data URL (bypasses CORS)
        fetchImageAsDataUrl(message.url).then(dataUrl => {
            sendResponse({ success: !!dataUrl, dataUrl: dataUrl });
        }).catch(error => {
            debug.error('Error fetching WebP image:', error);
            sendResponse({ success: false, dataUrl: null });
        });
        return true; // Keep message channel open for async response
    } else if (message.type === 'ihs:domain_status_changed') {
        // Update badge for the specific tab that sent this message
        const tabId = sender.tab?.id;
        if (tabId) {
            chrome.storage.sync.get('ihs_enabled', (data) => {
                const disabled = !data.ihs_enabled;
                const excluded = !!message.excluded;
                updateBadge(disabled, excluded && !disabled, tabId);
                debug.log(`Badge updated for tab ${tabId}: disabled=${disabled}, excluded=${excluded}`);
            });
        }
    }
});

const processingDownloads = new Set();

// Serialize session-rule allocation so rapid downloads cannot choose the same ID.
function withRuleAllocationLock(task) {
    const result = ruleAllocationQueue.then(task, task);
    ruleAllocationQueue = result.then(() => undefined, () => undefined);
    return result;
}

// Install an exact, session-scoped Referer rule before starting the download.
async function installRefererRule(mediaUrl, referer) {
    return withRuleAllocationLock(async () => {
        const rules = await chrome.declarativeNetRequest.getSessionRules();
        const ruleId = IHSMediaUtils.findAvailableRuleId(rules, REFERER_RULE_ID_START);
        const rule = IHSMediaUtils.buildRefererRule(
            ruleId,
            mediaUrl,
            referer
        );
        const regexSupport = await chrome.declarativeNetRequest.isRegexSupported({
            regex: rule.condition.regexFilter,
            isCaseSensitive: true,
            requireCapturing: false
        });

        if (!regexSupport.isSupported) {
            throw new Error(`Chrome rejected the media URL rule: ${regexSupport.reason || 'unsupported regex'}`);
        }

        await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
        return ruleId;
    });
}

// Remove a session rule after its download reaches a terminal state.
async function removeRefererRule(ruleId) {
    if (!Number.isInteger(ruleId)) return;
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
}

// A context can appear before its message listener is ready. Share the entire
// lookup and creation so concurrent saves wait for createDocument to resolve.
function ensureOffscreenDocument() {
    if (!creatingOffscreenDocument) {
        creatingOffscreenDocument = createOffscreenDocumentIfNeeded().finally(() => {
            creatingOffscreenDocument = null;
        });
    }
    return creatingOffscreenDocument;
}

async function createOffscreenDocumentIfNeeded() {
    const documentUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
    const contexts = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [documentUrl]
    });
    if (contexts.length > 0) return;

    await chrome.offscreen.createDocument({
        url: OFFSCREEN_DOCUMENT_PATH,
        reasons: ['BLOBS', 'WORKERS'],
        justification: 'Fetch protected media, optionally encode images as JPEG XL in a worker, and keep Blob URLs alive during downloads.'
    });
}

// Fetch protected media in an extension document and return its temporary Blob URL.
async function prepareMediaBlob(url, token, convertToJxl) {
    await ensureOffscreenDocument();
    const response = await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'ihs:prepare_media_blob',
        url,
        token,
        ...(convertToJxl ? { convertToJxl: true } : {})
    });
    if (!response?.success || !response.objectUrl) {
        throw new Error(response?.error || 'Could not prepare the protected media download');
    }
    if (convertToJxl && (response.mimeType !== 'image/jxl'
        || !response.objectUrl.startsWith('blob:'))) {
        throw new Error('Expected a JPEG XL Blob URL');
    }
    return response.objectUrl;
}

// Release a Blob URL after its Chrome download reaches a terminal state.
async function releaseMediaBlob(token) {
    if (!token) return;
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'ihs:release_media_blob',
        token
    });
}

function downloadTrackingKey(downloadId) {
    return `${DOWNLOAD_TRACKING_PREFIX}${downloadId}`;
}

// Start a media download only after any required Referer rule is active.
async function downloadMedia(message, sender) {
    const parsedUrl = new URL(message.url);
    parsedUrl.hash = '';
    const referer = sender.url || message.referer || '';
    let ruleId = null;
    let blobToken = '';
    let downloadUrl = parsedUrl.href;

    const isHttp = /^https?:$/.test(parsedUrl.protocol);
    if (isHttp && referer) {
        const parsedReferer = new URL(referer);
        if (/^https?:$/.test(parsedReferer.protocol)) {
            ruleId = await installRefererRule(parsedUrl.href, parsedReferer.href);
        }
    }

    let filename = IHSMediaUtils.sanitizeFilename(message.filename);
    let mimeType = message.mimeType || '';
    const convertToJxl = message.mediaKind === 'image' && message.convertToJxl === true;
    const useBlobFetch = convertToJxl
        || (message.mediaKind === 'video' && message.downloadMode === 'cache');
    let downloadId;

    try {
        if (useBlobFetch && isHttp) {
            blobToken = message.requestId
                || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            try {
                downloadUrl = await prepareMediaBlob(parsedUrl.href, blobToken, convertToJxl);
            } catch (error) {
                if (!convertToJxl) throw error;
                // Keep the Referer rule active for the original URL download.
                debug.warn('Saving original image instead of JPEG XL:', error);
                await releaseMediaBlob(blobToken).catch(releaseError => {
                    debug.warn('Could not release image Blob:', releaseError);
                });
                blobToken = '';
            }

            if (blobToken) {
                await removeRefererRule(ruleId);
                ruleId = null;
                if (convertToJxl) {
                    const stem = filename.replace(/\.[^.]+$/, '').slice(0, 176);
                    filename = `${IHSMediaUtils.sanitizeFilename(stem)}.jxl`;
                    mimeType = 'image/jxl';
                }
            }
        }

        downloadId = await chrome.downloads.download({
            url: downloadUrl,
            filename,
            saveAs: false
        });
    } catch (error) {
        await Promise.allSettled([
            removeRefererRule(ruleId),
            releaseMediaBlob(blobToken)
        ]);
        throw error;
    }

    const key = downloadTrackingKey(downloadId);
    try {
        const metadata = {
            ruleId,
            tabId: sender.tab?.id,
            frameId: sender.frameId,
            documentId: sender.documentId,
            filename,
            mediaKind: message.mediaKind,
            mimeType,
            blobToken,
            requestId: message.requestId || ''
        };
        await chrome.storage.session.set({ [key]: metadata });

        // Reconcile immediately in case a very small download already finished.
        const [item] = await chrome.downloads.search({ id: downloadId });
        if (item && (item.state === 'complete' || item.state === 'interrupted')) {
            await handleDownloadChanged({
                id: downloadId,
                state: { current: item.state },
                error: item.error ? { current: item.error } : undefined
            });
        }
    } catch (error) {
        await Promise.allSettled([
            removeRefererRule(ruleId),
            releaseMediaBlob(blobToken),
            chrome.storage.session.remove(key)
        ]);
        throw error;
    }

    return { downloadId, filename };
}

// Send the final result only to the content script that started the download.
async function notifyDownloadStatus(metadata, status) {
    if (!Number.isInteger(metadata.tabId)) return;

    const options = metadata.documentId
        ? { documentId: metadata.documentId }
        : { frameId: metadata.frameId || 0 };
    await chrome.tabs.sendMessage(metadata.tabId, status, options);
}

// Persisted metadata lets a restarted service worker finish notification and cleanup.
async function handleDownloadChanged(delta) {
    const state = delta.state?.current;
    if (!['complete', 'interrupted'].includes(state) || processingDownloads.has(delta.id)) return;

    processingDownloads.add(delta.id);
    const key = downloadTrackingKey(delta.id);
    let metadata;

    try {
        metadata = (await chrome.storage.session.get(key))[key];
        if (!metadata) return;

        const [item] = await chrome.downloads.search({ id: delta.id });
        const resolvedFilename = item?.filename?.split(/[\\/]/).pop() || metadata.filename;
        const error = delta.error?.current || item?.error || '';

        await notifyDownloadStatus(metadata, {
            type: 'ihs:download_status',
            state,
            filename: resolvedFilename,
            error,
            ...(metadata.requestId ? { requestId: metadata.requestId } : {})
        }).catch(notificationError => {
            debug.warn('Could not notify the originating frame:', notificationError);
        });
    } catch (error) {
        debug.error('Failed to finalize download tracking:', error);
    } finally {
        if (metadata) {
            await Promise.allSettled([
                removeRefererRule(metadata.ruleId),
                releaseMediaBlob(metadata.blobToken),
                chrome.storage.session.remove(key)
            ]);
        }
        processingDownloads.delete(delta.id);
    }
}

chrome.downloads.onChanged.addListener(delta => {
    handleDownloadChanged(delta);
});

// Download image function
async function downloadImage(url, filename, downloadMode = 'normal') {
    try {
        // Clean filename - remove any potentially problematic characters
        const cleanFilename = filename.replace(/[<>:"/\\|?*]/g, '_');

        const downloadId = await chrome.downloads.download({
            url: url,
            filename: cleanFilename,
            saveAs: false // Save to default downloads folder without dialog
        });
        
        debug.log(`Image download started: ${cleanFilename} (ID: ${downloadId}) - Mode: ${downloadMode}`);
    } catch (error) {
        debug.error('Download failed:', error);
    }
}

// Download canvas-extracted image from data URL
async function downloadCanvasImage(dataUrl, filename) {
    try {
        debug.log('Downloading canvas-extracted image:', filename);
        
        // Clean filename - remove any potentially problematic characters
        const cleanFilename = filename.replace(/[<>:"/\\|?*]/g, '_');
        
        const downloadId = await chrome.downloads.download({
            url: dataUrl,
            filename: cleanFilename,
            saveAs: false // Save to default downloads folder without dialog
        });
        
        debug.log(`Canvas image download started: ${cleanFilename} (ID: ${downloadId})`);
        
    } catch (error) {
        debug.error('Canvas image download failed:', error);
    }
}

// Experimental function to get image from browser cache
async function getImageFromCache(url) {
    try {
        // Use fetch with cache-only mode to get from cache
        const response = await fetch(url, {
            cache: 'only-if-cached',
            mode: 'same-origin'
        });
        
        if (response.ok) {
            return await response.blob();
        }
    } catch (error) {
        debug.log('Cache-only fetch failed, trying force-cache:', error);
        
        // Fallback: try force-cache mode
        try {
            const response = await fetch(url, {
                cache: 'force-cache'
            });
            
            if (response.ok) {
                return await response.blob();
            }
        } catch (forceCacheError) {
            debug.log('Force-cache fetch also failed:', forceCacheError);
        }
    }
    
    return null;
}

// Shared function to generate and clean filenames
function generateCleanFilename(url, fallbackPrefix = 'download', fallbackExtension = '') {
    let filename;
    
    // Clean up URL - remove fragment identifiers like #t=0.01
    let cleanUrl = url;
    if (cleanUrl.includes('#')) {
        cleanUrl = cleanUrl.split('#')[0];
    }
    
    try {
        const urlObj = new URL(cleanUrl);
        filename = urlObj.pathname.split('/').pop();
        
        // Throw error if no filename from URL to use fallback logic
        if (!filename || filename === '') {
            throw new Error('No filename found in URL');
        }
    } catch (error) {
        debug.warn(`Using fallback filename for ${fallbackPrefix}:`, error.message);
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, -5);
        filename = `${fallbackPrefix}-${timestamp}${fallbackExtension}`;
    }
    
    // Clean filename - remove problematic characters and limit length
    let cleanFilename = filename.replace(/[<>:"/\\|?*]/g, '_');
    
    // Limit filename to 100 characters (conservative limit for most filesystems)
    if (cleanFilename.length > 100) {
        const ext = cleanFilename.lastIndexOf('.');
        if (ext > 0 && ext > cleanFilename.length - 10) {
            // Keep extension if it exists and is reasonable
            const extension = cleanFilename.substring(ext);
            const basename = cleanFilename.substring(0, ext);
            cleanFilename = basename.substring(0, 100 - extension.length) + extension;
        } else {
            cleanFilename = cleanFilename.substring(0, 100);
        }
    }
    
    return cleanFilename;
}

// Check if a WebP image is animated by examining its file header
// This runs in the background script context to bypass CORS restrictions
async function checkWebPAnimated(url) {
    try {
        debug.log('Checking if WebP is animated (background):', url);
        
        // Fetch only the first few KB to check the header
        const response = await fetch(url, {
            headers: {
                'Range': 'bytes=0-1024' // Only fetch first 1KB for header analysis
            }
        });
        
        if (!response.ok) {
            debug.warn('Failed to fetch WebP for animation check:', response.status);
            return null;
        }
        
        const arrayBuffer = await response.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        
        // Check WebP signature first: "RIFF" + 4 bytes + "WEBP"
        if (bytes.length < 12) {
            debug.warn('WebP file too small for header analysis');
            return null;
        }
        
        // Check RIFF signature
        const riffSig = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
        if (riffSig !== 'RIFF') {
            debug.warn('Not a valid RIFF file');
            return false;
        }
        
        // Check WEBP signature
        const webpSig = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
        if (webpSig !== 'WEBP') {
            debug.warn('Not a valid WebP file');
            return false;
        }
        
        // Look for animation indicators in the WebP chunks
        // WebP animated images contain either:
        // 1. "ANIM" chunk (VP8X with animation flag)
        // 2. Multiple "ANMF" chunks (animation frames)
        
        let offset = 12; // Start after RIFF header
        
        while (offset < bytes.length - 8) {
            if (offset + 4 >= bytes.length) break;
            
            const chunkType = String.fromCharCode(
                bytes[offset], 
                bytes[offset + 1], 
                bytes[offset + 2], 
                bytes[offset + 3]
            );
            
            debug.log('Found WebP chunk:', chunkType, 'at offset', offset);
            
            // Check for VP8X chunk (extended format)
            if (chunkType === 'VP8X') {
                // VP8X has flags at offset+8, animation flag is bit 1 (0x02)
                if (offset + 8 < bytes.length) {
                    const flags = bytes[offset + 8];
                    const hasAnimation = (flags & 0x02) !== 0;
                    debug.log('VP8X flags:', flags.toString(16), 'hasAnimation:', hasAnimation);
                    return hasAnimation;
                }
            }
            
            // Check for ANIM chunk (animation parameters)
            if (chunkType === 'ANIM') {
                debug.log('Found ANIM chunk - WebP is animated');
                return true;
            }
            
            // Check for ANMF chunk (animation frame)
            if (chunkType === 'ANMF') {
                debug.log('Found ANMF chunk - WebP is animated');
                return true;
            }
            
            // Move to next chunk
            if (offset + 7 >= bytes.length) break;
            
            // Read chunk size (little-endian)
            const chunkSize = bytes[offset + 4] | 
                            (bytes[offset + 5] << 8) | 
                            (bytes[offset + 6] << 16) | 
                            (bytes[offset + 7] << 24);
            
            // Move to next chunk (8 bytes header + chunk size, padded to even)
            offset += 8 + Math.ceil(chunkSize / 2) * 2;
            
            // Safety check to prevent infinite loop
            if (chunkSize === 0 || offset >= bytes.length) break;
        }
        
        // If we didn't find animation indicators, it's likely a static WebP
        debug.log('No animation chunks found - WebP appears to be static');
        return false;
        
    } catch (error) {
        debug.warn('Error checking WebP animation status:', error);
        // Return null to indicate we couldn't determine the status
        return null;
    }
}

// Fetch image and convert to data URL (bypasses CORS)
async function fetchImageAsDataUrl(url) {
    try {
        debug.log('Fetching image for conversion (background):', url);
        
        const response = await fetch(url);
        
        if (!response.ok) {
            debug.warn('Failed to fetch image:', response.status);
            return null;
        }
        
        const blob = await response.blob();
        
        // Convert blob to data URL
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = () => {
                debug.error('Failed to convert blob to data URL');
                resolve(null);
            };
            reader.readAsDataURL(blob);
        });
        
    } catch (error) {
        debug.warn('Error fetching image as data URL:', error);
        return null;
    }
}

// Download link directly to default directory
async function downloadLinkDirectly(url) {
    try {
        debug.log('Downloading link directly:', url);
        
        // Generate clean filename using shared function
        const cleanFilename = generateCleanFilename(url, 'download', '-file');
        
        // Download using Chrome downloads API
        const downloadId = await chrome.downloads.download({
            url: url,
            filename: cleanFilename,
            saveAs: false // Don't prompt for save location, use default directory
        });
        
        debug.log('Link download started with ID:', downloadId);
        
    } catch (error) {
        debug.error('Error downloading link:', error);
    }
}

// Download video directly to default directory
async function downloadVideoDirectly(videoUrl, tab, info) {
    try {
        debug.log('Downloading video directly:', videoUrl);
        const referer = info?.frameUrl || info?.pageUrl || tab?.url || '';
        const filename = IHSMediaUtils.buildMediaFilename(
            videoUrl,
            'video/mp4',
            'mp4',
            '',
            referer
        );
        const result = await downloadMedia({
            url: videoUrl,
            filename,
            mimeType: 'video/mp4',
            mediaKind: 'video',
            referer
        }, {
            tab,
            frameId: info?.frameId,
            documentId: info?.documentId,
            url: referer
        });

        debug.log('Video download started with ID:', result.downloadId, 'Filename:', result.filename);
    } catch (error) {
        debug.error('Error downloading video:', error);
    }
}

// Download image directly to default directory
async function downloadImageDirectly(imageUrl, tab) {
    try {
        debug.log('Downloading image directly:', imageUrl);
        
        // Generate clean filename using shared function
        let cleanFilename = generateCleanFilename(imageUrl, 'image', '.jpg');
        
        // Ensure it has an image extension if none present
        const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp', '.tiff', '.ico'];
        const hasImageExtension = imageExtensions.some(ext => 
            cleanFilename.toLowerCase().endsWith(ext.toLowerCase())
        );
        
        if (!hasImageExtension) {
            // Try to detect extension from URL or default to .jpg
            const urlLower = imageUrl.toLowerCase();
            const detectedExt = imageExtensions.find(ext => urlLower.includes(ext.toLowerCase()));
            cleanFilename += detectedExt || '.maybe.jpg';
        }
        
        // Clean up URL - remove fragment identifiers
        let cleanUrl = imageUrl;
        if (cleanUrl.includes('#')) {
            cleanUrl = cleanUrl.split('#')[0];
        }
        
        // Download using Chrome downloads API
        const downloadId = await chrome.downloads.download({
            url: cleanUrl,
            filename: cleanFilename,
            saveAs: false // Don't prompt for save location, use default directory
        });
        
        debug.log('Image download started with ID:', downloadId, 'Filename:', cleanFilename);
        
    } catch (error) {
        debug.error('Error downloading image:', error);
    }
}
