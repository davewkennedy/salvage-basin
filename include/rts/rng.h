// Seeded random numbers (PCG32, O'Neill 2014). The only randomness source
// allowed in the simulation (SDD rule D5).
#pragma once
#include <cstdint>

namespace rts {

class Rng {
public:
    explicit Rng(uint64_t seed = 0, uint64_t stream = 54) { reseed(seed, stream); }

    void reseed(uint64_t seed, uint64_t stream = 54) {
        state_ = 0;
        inc_ = (stream << 1u) | 1u;
        next();
        state_ += seed;
        next();
    }

    uint32_t next() {
        uint64_t old = state_;
        state_ = old * 6364136223846793005ULL + inc_;
        uint32_t xorshifted = uint32_t(((old >> 18u) ^ old) >> 27u);
        uint32_t rot = uint32_t(old >> 59u);
        return (xorshifted >> rot) | (xorshifted << ((-rot) & 31));
    }

    // Uniform in [0, bound) without modulo bias.
    uint32_t below(uint32_t bound) {
        if (bound == 0) return 0;
        uint32_t threshold = (0u - bound) % bound;
        for (;;) {
            uint32_t r = next();
            if (r >= threshold) return r % bound;
        }
    }

    uint64_t state() const { return state_; }
    uint64_t inc() const { return inc_; }

private:
    uint64_t state_ = 0;
    uint64_t inc_ = 0;
};

}  // namespace rts
