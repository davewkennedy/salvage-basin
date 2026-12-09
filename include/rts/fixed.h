// Integer and fixed-point helpers for the simulation.
// Rule D2 (SDD): no floating point anywhere in the sim.
#pragma once
#include <cstdint>

namespace rts {

constexpr int32_t TILE_SUB = 256;      // sub-units per tile edge
constexpr int32_t TICKS_PER_SEC = 20;  // fixed simulation rate

struct Vec2 {
    int32_t x = 0;
    int32_t y = 0;
    friend bool operator==(Vec2 a, Vec2 b) { return a.x == b.x && a.y == b.y; }
    friend bool operator!=(Vec2 a, Vec2 b) { return !(a == b); }
};

inline int64_t dist2(Vec2 a, Vec2 b) {
    int64_t dx = int64_t(a.x) - b.x;
    int64_t dy = int64_t(a.y) - b.y;
    return dx * dx + dy * dy;
}

// Deterministic integer square root: floor(sqrt(v)).
inline uint64_t isqrt64(uint64_t v) {
    uint64_t res = 0;
    uint64_t bit = uint64_t(1) << 62;
    while (bit > v) bit >>= 2;
    while (bit != 0) {
        if (v >= res + bit) {
            v -= res + bit;
            res = (res >> 1) + bit;
        } else {
            res >>= 1;
        }
        bit >>= 2;
    }
    return res;
}

inline int32_t isqrt32(int64_t v) { return v <= 0 ? 0 : int32_t(isqrt64(uint64_t(v))); }

inline int32_t tileOf(int32_t sub) { return sub >= 0 ? sub / TILE_SUB : -1; }
inline int32_t tileCenter(int32_t t) { return t * TILE_SUB + TILE_SUB / 2; }
inline Vec2 tileCenterVec(int32_t tx, int32_t ty) { return {tileCenter(tx), tileCenter(ty)}; }

// Octile distance in path cost units (10 straight, 14 diagonal).
inline int32_t octile(int32_t dx, int32_t dy) {
    if (dx < 0) dx = -dx;
    if (dy < 0) dy = -dy;
    int32_t lo = dx < dy ? dx : dy;
    int32_t hi = dx < dy ? dy : dx;
    return 14 * lo + 10 * (hi - lo);
}

}  // namespace rts
