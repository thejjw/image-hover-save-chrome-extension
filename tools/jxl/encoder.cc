#include <cstddef>
#include <cstdint>
#include <cstdlib>

#include <jxl/encode.h>
#include <jxl/encode_cxx.h>

namespace {

// Grow the caller-owned buffer only when the encoder exhausts it.
uint8_t* DrainOutput(JxlEncoder* encoder, uint32_t* size_out) {
  size_t capacity = 64 * 1024;
  size_t used = 0;
  uint8_t* output = nullptr;
  for (;;) {
    auto* buffer = static_cast<uint8_t*>(std::realloc(output, capacity));
    if (!buffer) break;
    output = buffer;
    uint8_t* next = output + used;
    size_t available = capacity - used;
    const auto status = JxlEncoderProcessOutput(encoder, &next, &available);
    used = capacity - available;
    if (status == JXL_ENC_SUCCESS) {
      *size_out = static_cast<uint32_t>(used);
      return output;
    }
    if (status != JXL_ENC_NEED_MORE_OUTPUT || capacity > UINT32_MAX / 2) break;
    capacity *= 2;
  }
  std::free(output);
  return nullptr;
}

}  // namespace

// Borrows packed straight-alpha sRGB pixels. Free the result with _free.
extern "C" uint8_t* encode(const uint8_t* rgba, uint32_t width, uint32_t height,
                           uint32_t* size_out) {
  if (!size_out) return nullptr;
  *size_out = 0;
  if (!rgba || !width || !height || width > UINT32_MAX / 4 / height) {
    return nullptr;
  }

  auto encoder = JxlEncoderMake(nullptr);
  if (!encoder) return nullptr;
  JxlBasicInfo info;
  JxlEncoderInitBasicInfo(&info);
  info.xsize = width;
  info.ysize = height;
  info.bits_per_sample = 8;
  info.num_extra_channels = 1;
  info.alpha_bits = 8;
  info.uses_original_profile = JXL_TRUE;
  JxlColorEncoding color;
  JxlColorEncodingSetToSRGB(&color, JXL_FALSE);
  if (JxlEncoderSetBasicInfo(encoder.get(), &info) != JXL_ENC_SUCCESS ||
      JxlEncoderSetColorEncoding(encoder.get(), &color) != JXL_ENC_SUCCESS) {
    return nullptr;
  }

  auto* frame = JxlEncoderFrameSettingsCreate(encoder.get(), nullptr);
  const JxlPixelFormat format = {4, JXL_TYPE_UINT8, JXL_NATIVE_ENDIAN, 0};
  if (!frame || JxlEncoderSetFrameLossless(frame, JXL_TRUE) != JXL_ENC_SUCCESS ||
      JxlEncoderFrameSettingsSetOption(frame, JXL_ENC_FRAME_SETTING_EFFORT, 3) !=
          JXL_ENC_SUCCESS ||
      JxlEncoderAddImageFrame(frame, &format, rgba, width * height * 4) !=
          JXL_ENC_SUCCESS) {
    return nullptr;
  }
  JxlEncoderCloseInput(encoder.get());
  return DrainOutput(encoder.get(), size_out);
}
