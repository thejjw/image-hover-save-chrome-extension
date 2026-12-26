const MAX_PIXELS = 16_000_000;

async function decodeImage(blob) {
    const type = blob.type.split(';', 1)[0].trim();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) {
        throw new Error('Unsupported image type');
    }

    // Supply the complete file so frameCount cannot describe only a partial stream.
    const decoder = new ImageDecoder({ type, data: await blob.arrayBuffer(), preferAnimation: true });
    try {
        await decoder.tracks.ready;
        const track = decoder.tracks.selectedTrack;
        if (!track || track.animated || track.frameCount !== 1) {
            throw new Error('Expected a static image');
        }

        const { image } = await decoder.decode();
        try {
            const { displayWidth: width, displayHeight: height } = image;
            if (width * height > MAX_PIXELS) throw new Error('Image exceeds the JPEG XL pixel limit');

            const canvas = new OffscreenCanvas(width, height);
            const context = canvas.getContext('2d', { colorSpace: 'srgb' });
            context.drawImage(image, 0, 0, width, height);
            return context.getImageData(0, 0, width, height);
        } finally {
            image.close();
        }
    } finally {
        decoder.close();
    }
}

async function loadEncoder() {
    const { default: createEncoder } = await import('./jxl.mjs');
    return createEncoder();
}

async function encodeImage({ data, width, height }) {
    const codec = await loadEncoder();
    const rgba = codec._malloc(data.byteLength);
    if (!rgba) throw new Error('Could not allocate pixel buffer');
    let sizeOut = 0;
    let output = 0;
    try {
        sizeOut = codec._malloc(4);
        if (!sizeOut) throw new Error('Could not allocate size buffer');
        codec.HEAPU8.set(data, rgba);
        output = codec._encode(rgba, width, height, sizeOut);
        if (!output) throw new Error('JPEG XL encoding failed');

        // Encoding can grow WASM memory. Read the new heap and snapshot it before freeing.
        const heap = codec.HEAPU8;
        const size = new DataView(heap.buffer).getUint32(sizeOut, true);
        if (!size || output + size > heap.byteLength) throw new Error('Invalid JPEG XL output');
        return new Blob([heap.subarray(output, output + size)], { type: 'image/jxl' });
    } finally {
        if (output) codec._free(output);
        if (sizeOut) codec._free(sizeOut);
        codec._free(rgba);
    }
}

self.onmessage = async ({ data }) => {
    try {
        const pixels = await decodeImage(data);
        self.postMessage({ blob: await encodeImage(pixels) });
    } catch (error) {
        self.postMessage({ error: error.message });
    }
};
