# Image Hover Save Chrome Extension

A Chrome extension that allows you to quickly save images by hovering over them (and more). When you hover over an image for a configurable amount of time, a download button appears that lets you save the image directly to your default downloads folder.

## Features

- **Hover to start**: Hover over any image to show a download button
- **Configurable delay**: Adjust how long to hover before the button appears (0.5s to 3s)
- **Smart filtering**: Only shows download button for images larger than predefined dimensions
- **No save dialog**: Downloads directly to your default downloads folder
- **Enable/disable**: Toggle the extension on/off from the popup
- **Visual feedback**: Optional green border highlighting around targetable images (advanced option)
- and more..

## Installation

1. Download or clone this repository
2. Open Chrome and go to `chrome://extensions/`
3. Enable "Developer mode" (top right)
4. Click "Load unpacked" and select the `extension` folder

**Alternatively, install from the [Chrome Web Store](https://chromewebstore.google.com/detail/image-hover-save/lhmljebjlhdafkminimimaokjliabegg)**  
_(Note: The Chrome Web Store version may not always have the latest updates.)_

## Usage

1. Navigate to any webpage with images
2. Hover your mouse over an image for the configured delay (default: 1.5 seconds)
3. A download button (💾) will appear in the top-right corner of the image
4. Click the button to download the image to your default downloads folder
5. Click the extension icon to adjust settings or disable the extension

### Experimental JPEG XL saves

Enable **Advanced → Save as JPEG XL (experimental)** to save static JPEG, PNG and WebP images up to 16 megapixels (16,000,000 pixels) as `.jxl`. This option is off by default and takes effect immediately.

For HTTP(S) images saved with the hover button, JPEG XL takes precedence over WebP to PNG, fetch-based downloads and canvas extraction. Animated, unsupported or oversized images and conversion errors fall back to downloading the original. ZIP downloads and context-menu saves are unchanged.

Conversion runs locally without uploading images. JPEG XL preserves the browser’s decoded 8-bit sRGB canvas pixels losslessly, not the original file bytes. Metadata is discarded, and the result may be larger than the original. Inputs over 64 MiB or conversions taking more than 22 seconds (including fetch) fall back to the original.

The encoder is bundled. To rebuild it with PowerShell and Docker (Linux containers), run from the repository root with a clean sibling checkout of [libjxl v0.13.0](https://github.com/libjxl/libjxl/releases/tag/v0.13.0):

```powershell
git clone --branch v0.13.0 https://github.com/libjxl/libjxl.git ..\libjxl
git -C ..\libjxl submodule update --init third_party/brotli third_party/highway third_party/skcms
.\tools\jxl\build.ps1
```

## Permissions

- `downloads`: Required to save images to your downloads folder
- `offscreen`: Required for optional JPEG XL conversion and fetch-based video downloads
- `storage`: Required to save your preferences and settings
- `tabs`: Required for cross-tab preference communication and badge indicators
- `activeTab`: Required to interact with the current webpage
- `declarativeNetRequest`: Required to modify network request headers for reliable cross-origin downloads
- `declarativeNetRequestWithHostAccess`: Required to apply network modifications dynamically on accessed hosts
- `<all_urls>`: Required to work on all websites
- `contextMenus`: Required to add a link-only right-click menu entry

## Privacy

This extension:
- Does not collect any personal data
- Does not send any usage information to external servers
- Settings are saved using Chrome's sync storage feature that syncs to your own Google account when available.

## License

See [LICENSE](LICENSE).

  ### Third-Party Libraries

  This extension uses the following open-source libraries:
  
  - **[libjxl](https://github.com/libjxl/libjxl)** 0.13.0 - For local JPEG XL encoding. See [licenses and notices](extension/jxl-notices.txt).
  - **[JSZip](https://stuk.github.io/jszip/)** v3.10.1 - For creating ZIP archives of bulk downloads
    - License: MIT
    - Copyright (c) 2009-2016 Stuart Knightley, David Duponchel, Franz Buchinger, António Afonso

## Author

- Jaewoo Jeon [@thejjw](https://github.com/thejjw)

If you find this extension helpful, consider supporting its development via GitHub Sponsors (one-time or monthly), or Buy Me a Coffee:

[![Buy Me A Coffee](https://cdn.buymeacoffee.com/buttons/default-yellow.png)](https://buymeacoffee.com/thejjw)
