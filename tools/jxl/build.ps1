param(
    [ValidateRange(1, 16)] [int] $Jobs = 4
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path (Split-Path $PSScriptRoot)
$libjxl = Join-Path (Split-Path $repo) 'libjxl'
$output = Join-Path $repo 'extension'
$revision = '5a7da83447212fe4900fc29ce97430b881caa67e'
$image = 'emscripten/emsdk@sha256:b65cf3fb6a6737d45401458342164e1e5a1f20b5917bc4dc6c445bae6a0f10c1'

$head = git -C $libjxl rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $head -ne $revision) {
    throw "Expected libjxl v0.13.0 ($revision) at $libjxl"
}
$deps = git -C $libjxl submodule status -- third_party/brotli third_party/highway third_party/skcms
if ($LASTEXITCODE -ne 0 -or $deps -match '^[-+U]') {
    throw "Initialize the pinned brotli, highway and skcms submodules in $libjxl"
}

# Compile on the container filesystem, not across the Windows bind mounts.
$build = @'
set -eo pipefail
cd /tmp
mkdir libjxl
tar -C /source --exclude=.git -cf - . | tar -C libjxl -xf -
cp -r /wrapper encoder
emcmake cmake -S encoder -B build -DLIBJXL_SOURCE_DIR=/tmp/libjxl -DCMAKE_BUILD_TYPE=MinSizeRel
cmake --build build --target encoder --parallel $JOBS
cp build/jxl.mjs build/jxl.wasm /output/
'@

docker run --rm --env "JOBS=$Jobs" --env "EMCC_CORES=$Jobs" `
    --mount "type=bind,src=$libjxl,dst=/source,readonly" `
    --mount "type=bind,src=$PSScriptRoot,dst=/wrapper,readonly" `
    --mount "type=bind,src=$output,dst=/output" `
    $image bash -c ($build.Replace("`r", ''))
if ($LASTEXITCODE -ne 0) { throw 'JPEG XL build failed' }
