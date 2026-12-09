// Mirror-divergence check (SRS-AI-006 diagnostics). On a map whose two
// starts are 180-degree rotations of each other, runs two identical AIs
// (same think tick, same random stream) and compares, every tick,
// player 1's units and buildings with player 2's rotated through the map
// centre. Prints the first tick where they stop mirroring and what
// differs. A perfectly side-neutral sim never diverges.
//
//   mirror_check [--map F] [--data F] [--seed N] [--ticks N]
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <tuple>
#include <vector>

#include "rts/ai.h"
#include "rts/world.h"

using namespace rts;

namespace {

struct Key {
    int kind, x, y, hp, order, carry;
    bool operator<(const Key& o) const {
        return std::tie(kind, x, y, hp, order, carry) <
               std::tie(o.kind, o.x, o.y, o.hp, o.order, o.carry);
    }
    bool operator==(const Key& o) const {
        return std::tie(kind, x, y, hp, order, carry) ==
               std::tie(o.kind, o.x, o.y, o.hp, o.order, o.carry);
    }
};

std::vector<Key> sideOf(const World& w, int p, bool rotate) {
    const int32_t W = w.grid().w * TILE_SUB, H = w.grid().h * TILE_SUB;
    std::vector<Key> out;
    for (auto& e : w.entities()) {
        if (e.owner != p) continue;
        int x = rotate ? W - e.pos.x : e.pos.x;
        int y = rotate ? H - e.pos.y : e.pos.y;
        out.push_back({int(e.kind), x, y, e.hp, int(e.order.type), e.carry});
    }
    std::sort(out.begin(), out.end());
    return out;
}

void dump(const char* who, const std::vector<Key>& v, const std::vector<Key>& other) {
    int shown = 0;
    for (auto& k : v) {
        if (std::binary_search(other.begin(), other.end(), k)) continue;
        std::printf("    %s only: kind=%d pos=(%d,%d) tile=(%d,%d) hp=%d order=%d carry=%d\n",
                    who, k.kind, k.x, k.y, k.x / TILE_SUB, k.y / TILE_SUB, k.hp, k.order,
                    k.carry);
        if (++shown == 6) break;
    }
}

}  // namespace

int main(int argc, char** argv) {
    std::string mapPath = "maps/skirmish_01.txt", dataPath = "data/kinds.txt";
    uint64_t seed = 1;
    uint32_t ticks = 20 * 60 * 20;
    for (int i = 1; i + 1 < argc; i += 2) {
        if (!std::strcmp(argv[i], "--map")) mapPath = argv[i + 1];
        else if (!std::strcmp(argv[i], "--data")) dataPath = argv[i + 1];
        else if (!std::strcmp(argv[i], "--seed")) seed = std::strtoull(argv[i + 1], nullptr, 10);
        else if (!std::strcmp(argv[i], "--ticks")) ticks = uint32_t(std::atoi(argv[i + 1]));
    }
    auto data = std::make_shared<GameData>();
    MapDef map;
    std::string err;
    World w;
    if (!GameData::loadFile(dataPath, *data, err) || !MapDef::loadFile(mapPath, map, err) ||
        !World::create(data, map, seed, w, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }
    AiConfig cfg;
    cfg.thinkPhase = 0;
    cfg.sharedRng = true;
    BasicAi a1(1, seed, cfg), a2(2, seed, cfg);
    for (uint32_t t = 0; t <= ticks; ++t) {
        auto s1 = sideOf(w, 1, false), s2 = sideOf(w, 2, true);
        if (!(s1 == s2)) {
            std::printf("seed %llu: diverged at tick %u (%u s): P1 %zu entities, P2 %zu\n",
                        (unsigned long long)seed, w.tick(), w.tick() / TICKS_PER_SEC, s1.size(),
                        s2.size());
            dump("P1", s1, s2);
            dump("P2(rotated)", s2, s1);
            return 1;
        }
        if (w.winner() >= 0) break;
        for (auto& c : a1.think(w)) w.submit(c);
        for (auto& c : a2.think(w)) w.submit(c);
        w.step();
    }
    std::printf("seed %llu: mirrored for all %u ticks\n", (unsigned long long)seed, w.tick());
    return 0;
}
