// 64-bit FNV-1a, fed with fixed-width little-endian integers so the
// result does not depend on struct padding or host layout.
#pragma once
#include <cstddef>
#include <cstdint>

namespace rts {

class Hasher {
public:
    void u8(uint8_t v) {
        h_ ^= v;
        h_ *= 1099511628211ULL;
    }
    void u32(uint32_t v) {
        for (int i = 0; i < 4; ++i) u8(uint8_t(v >> (8 * i)));
    }
    void i32(int32_t v) { u32(uint32_t(v)); }
    void u64(uint64_t v) {
        for (int i = 0; i < 8; ++i) u8(uint8_t(v >> (8 * i)));
    }
    void bytes(const uint8_t* p, size_t n) {
        for (size_t i = 0; i < n; ++i) u8(p[i]);
    }
    uint64_t value() const { return h_; }

private:
    uint64_t h_ = 14695981039346656037ULL;
};

}  // namespace rts
