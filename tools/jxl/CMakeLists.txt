cmake_minimum_required(VERSION 3.16)
project(hover_encoder LANGUAGES C CXX)

set(BUILD_SHARED_LIBS OFF CACHE BOOL "")
set(BUILD_TESTING OFF CACHE BOOL "")
set(JPEGXL_ENABLE_SKCMS ON CACHE BOOL "")
set(JPEGXL_BUNDLE_LIBPNG OFF CACHE BOOL "")
foreach(feature IN ITEMS TOOLS DOXYGEN MANPAGES BENCHMARK EXAMPLES JNI SJPEG
                         OPENEXR TCMALLOC TRANSCODE_JPEG BOXES WASM_THREADS)
  set(JPEGXL_ENABLE_${feature} OFF CACHE BOOL "")
endforeach()
add_subdirectory("${LIBJXL_SOURCE_DIR}" libjxl EXCLUDE_FROM_ALL)

add_executable(encoder encoder.cc)
set_target_properties(encoder PROPERTIES OUTPUT_NAME jxl SUFFIX .mjs)
target_link_libraries(encoder PRIVATE jxl)
target_link_options(encoder PRIVATE
  --no-entry
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sENVIRONMENT=web,worker
  -sDYNAMIC_EXECUTION=0
  # Leave headroom above libjxl's 128 KiB test stack limit.
  -sSTACK_SIZE=1048576
  -sALLOW_MEMORY_GROWTH=1
  -sABORTING_MALLOC=0
  -sFILESYSTEM=0
  -sEXPORTED_FUNCTIONS=_malloc,_free,_encode
  -sEXPORTED_RUNTIME_METHODS=HEAPU8
)
