const test = require('node:test');
const assert = require('node:assert/strict');

const {
    buildMediaFilename,
    buildRefererRule,
    findAvailableRuleId,
    resolveElementMedia
} = require('../extension/media-utils.js');

function source(src, type = '') {
    return {
        src,
        type,
        getAttribute(name) {
            return name === 'type' ? type : null;
        }
    };
}

test('resolves the browser-selected video source before the src attribute', () => {
    const selectedUrl = 'https://media.example/video.mp4';
    const result = resolveElementMedia({
        tagName: 'VIDEO',
        currentSrc: selectedUrl,
        src: 'https://media.example/wrapper.m3u8',
        dataset: {},
        querySelectorAll: () => [source(selectedUrl, 'video/mp4')],
        getAttribute: () => null
    }, 'https://example.com/page');

    assert.equal(result.url, selectedUrl);
    assert.equal(result.mimeType, 'video/mp4');
    assert.equal(result.filename, 'video.mp4');
});

test('resolves a source-only video and uses data-no for a generic filename', () => {
    const mediaUrl = 'https://media.example/viewmovie.php?code=abc&type=mp4';
    const result = resolveElementMedia({
        tagName: 'VIDEO',
        currentSrc: '',
        src: '',
        dataset: { no: '6843512' },
        querySelectorAll: () => [source(mediaUrl, 'video/mp4')],
        getAttribute: () => null
    }, 'https://example.com/frame?no=6843512');

    assert.equal(result.url, mediaUrl);
    assert.equal(result.filename, 'media-6843512.mp4');
});

test('ignores page-specific download fields and uses the selected video source', () => {
    const playbackUrl = 'https://media.example/viewmovie.php?code=abc&type=mp4';
    const result = resolveElementMedia({
        tagName: 'VIDEO',
        currentSrc: playbackUrl,
        src: '',
        dataset: { no: '6843512' },
        ownerDocument: {
            querySelector: () => ({ value: 'https://media.example/download.php?file=clip.mp4' })
        },
        querySelectorAll: () => [source(playbackUrl, 'video/mp4')],
        getAttribute: () => null
    }, 'https://example.com/frame?no=6843512');

    assert.equal(result.url, playbackUrl);
    assert.equal(result.filename, 'media-6843512.mp4');
});

test('does not borrow MIME metadata from an unrelated source', () => {
    const directUrl = 'https://media.example/direct.mp4';
    const result = resolveElementMedia({
        tagName: 'VIDEO',
        currentSrc: directUrl,
        src: directUrl,
        dataset: {},
        querySelectorAll: () => [source('https://media.example/fallback.webm', 'video/webm')],
        getAttribute: () => null
    }, 'https://example.com/page');

    assert.equal(result.url, directUrl);
    assert.equal(result.mimeType, 'video/mp4');
    assert.equal(result.filename, 'direct.mp4');
});

test('uses wrapper data-no when the video does not own the attribute', () => {
    const mediaUrl = 'https://media.example/viewmovie.php?type=mp4';
    const result = resolveElementMedia({
        tagName: 'VIDEO',
        currentSrc: mediaUrl,
        src: '',
        dataset: {},
        querySelectorAll: () => [source(mediaUrl, 'video/mp4')],
        getAttribute: () => null,
        closest: () => ({ dataset: { no: '12345' } })
    }, 'https://example.com/frame?no=12345');

    assert.equal(result.filename, 'media-12345.mp4');
});

test('infers an endpoint extension from its type query parameter', () => {
    assert.equal(
        buildMediaFilename(
            'https://media.example/viewmovie.php?type=webm',
            '',
            'mp4',
            '',
            'https://example.com/page'
        ),
        'viewmovie.webm'
    );
});

test('builds an exact, request-only Referer rule', () => {
    const mediaUrl = 'https://media.example/video.php?key=a+b&type=mp4';
    const rule = buildRefererRule(
        1000000,
        mediaUrl,
        'https://example.com/frame?id=7'
    );

    assert.equal(rule.action.requestHeaders[0].value, 'https://example.com/frame?id=7');
    assert.equal(rule.action.responseHeaders, undefined);
    assert.equal(rule.condition.initiatorDomains, undefined);
    assert.deepEqual(rule.condition.requestMethods, ['get']);
    assert.equal(rule.condition.isUrlFilterCaseSensitive, true);
    assert.match(mediaUrl, new RegExp(rule.condition.regexFilter));
    assert.doesNotMatch(`${mediaUrl}&extra=1`, new RegExp(rule.condition.regexFilter));
});

test('rejects non-HTTP Referer rules', () => {
    assert.throws(() => buildRefererRule(
        1000000,
        'blob:https://example.com/id',
        'https://example.com/page'
    ), /HTTP or HTTPS/);
});

test('allocates after IDs restored from an existing browser session', () => {
    assert.equal(findAvailableRuleId([
        { id: 1000000 },
        { id: 1000001 }
    ]), 1000002);
});
