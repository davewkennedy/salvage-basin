// Mirror-divergence check (SRS-AI-006 diagnostics). On a map whose two
// starts are 180-degree rotations of each other, runs two identical AIs
// (same think tick, same random stream) and compares, every tick,
// player 1's units and buildings with player 2's rotated through the map
// centre. Prints the first tick where they stop mirroring and what
// differs. A perfectly side-neutral sim never diverges.
//
//   mirror_check [--map F] [--data F] [--seed N] [--ticks N]
//                [--pair A,B --flip rot|x|y]
// --pair: on a free-for-all map (random:<style>:<seed>:ffa4), compare
// players A and B under the flip that maps one start onto the other
// (1,2 rot; 3,4 rot; 1,3 x; 1,4 y); every player has an AI.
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
    EntityId id = 0;  // reported, not compared
    bool operator<(const Key& o) const {
        return std::tie(kind, x, y, hp, order, carry) <
               std::tie(o.kind, o.x, o.y, o.hp, o.order, o.carry);
    }
    bool operator==(const Key& o) const {
        return std::tie(kind, x, y, hp, order, carry) ==
               std::tie(o.kind, o.x, o.y, o.hp, o.order, o.carry);
    }
};

// flip: 0 none, 1 rotate 180, 2 mirror x (left-right), 3 mirror y.
std::vector<Key> sideOf(const World& w, int p, int flip) {
    const int32_t W = w.grid().w * TILE_SUB, H = w.grid().h * TILE_SUB;
    std::vector<Key> out;
    for (auto& e : w.entities()) {
        if (e.owner != p) continue;
        int x = flip == 1 || flip == 2 ? W - e.pos.x : e.pos.x;
        int y = flip == 1 || flip == 3 ? H - e.pos.y : e.pos.y;
        out.push_back({int(e.kind), x, y, e.hp, int(e.order.type), e.carry, e.id});
    }
    std::sort(out.begin(), out.end());
    return out;
}

void dump(const char* who, const std::vector<Key>& v, const std::vector<Key>& other) {
    int shown = 0;
    for (auto& k : v) {
        if (std::binary_search(other.begin(), other.end(), k)) continue;
        std::printf("    %s only: id=%u kind=%d pos=(%d,%d) tile=(%d,%d) hp=%d order=%d carry=%d\n",
                    who, k.id, k.kind, k.x, k.y, k.x / TILE_SUB, k.y / TILE_SUB, k.hp, k.order,
                    k.carry);
        if (++shown == 6) break;
    }
}

// One line for a watched entity (positions flipped for the B side).
void trace(const World& w, EntityId id, int flip, const char* who) {
    const Entity* e = w.find(id);
    if (!e) {
        std::printf("  %s %u gone\n", who, id);
        return;
    }
    const int32_t W = w.grid().w * TILE_SUB, H = w.grid().h * TILE_SUB;
    auto fx = [&](int32_t x) { return flip == 1 || flip == 2 ? W - x : x; };
    auto fy = [&](int32_t y) { return flip == 1 || flip == 3 ? H - y : y; };
    std::printf("  %s %u pos=(%d,%d) mv=%d flow=%d slot=%d(%d,%d) steer=(%d,%d) path=%u/%zu", who,
                id, fx(e->pos.x), fy(e->pos.y), e->moving, e->useFlow, e->hasSlot, fx(e->slot.x),
                fy(e->slot.y), fx(e->steer.x), fy(e->steer.y), unsigned(e->pathIdx), e->path.size());
    if (e->pathIdx < e->path.size())
        std::printf(" wp=(%d,%d)", fx(e->path[e->pathIdx].x), fy(e->path[e->pathIdx].y));
    std::printf(" need=%d ord=%d tgt=%u hp=%d carry=%d\n", e->needPath, int(e->order.type),
                e->order.target, e->hp, e->carry);
    // Neighbours within 1.5 tiles (they push, block or get chosen).
    for (auto& b : w.entities()) {
        if (!b.alive || b.id == id) continue;
        int64_t dx = b.pos.x - e->pos.x, dy = b.pos.y - e->pos.y;
        if (dx * dx + dy * dy > int64_t(384) * 384) continue;
        std::printf("      near %u owner=%d kind=%d pos=(%d,%d) mv=%d ord=%d\n", b.id, b.owner, b.kind,
                    fx(b.pos.x), fy(b.pos.y), b.moving, int(b.order.type));
    }
}

}  // namespace

int main(int argc, char** argv) {
    std::string mapPath = "maps/skirmish_01.txt", dataPath = "data/kinds.txt";
    uint64_t seed = 1;
    uint32_t ticks = 20 * 60 * 20;
    int pa = 1, pb = 2, flip = 1;
    EntityId wa = 0, wb = 0;
    uint32_t from = 0;
    for (int i = 1; i + 1 < argc; i += 2) {
        if (!std::strcmp(argv[i], "--map")) mapPath = argv[i + 1];
        else if (!std::strcmp(argv[i], "--data")) dataPath = argv[i + 1];
        else if (!std::strcmp(argv[i], "--seed")) seed = std::strtoull(argv[i + 1], nullptr, 10);
        else if (!std::strcmp(argv[i], "--ticks")) ticks = uint32_t(std::atoi(argv[i + 1]));
        else if (!std::strcmp(argv[i], "--pair")) std::sscanf(argv[i + 1], "%d,%d", &pa, &pb);
        else if (!std::strcmp(argv[i], "--watch")) std::sscanf(argv[i + 1], "%u,%u", &wa, &wb);
        else if (!std::strcmp(argv[i], "--from")) from = uint32_t(std::atoi(argv[i + 1]));
        else if (!std::strcmp(argv[i], "--flip"))
            flip = !std::strcmp(argv[i + 1], "x") ? 2 : !std::strcmp(argv[i + 1], "y") ? 3 : 1;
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
    std::vector<BasicAi> ais;
    for (int p = 1; p <= w.numPlayers(); ++p) ais.emplace_back(p, seed, cfg);
    for (uint32_t t = 0; t <= ticks; ++t) {
        if (wa && w.tick() >= from) {
            std::printf("tick %u\n", w.tick());
            trace(w, wa, 0, "A");
            trace(w, wb, flip, "B");
        }
        auto s1 = sideOf(w, pa, 0), s2 = sideOf(w, pb, flip);
        if (!(s1 == s2)) {
            std::printf("seed %llu: P%d vs P%d diverged at tick %u (%u s): %zu vs %zu\n",
                        (unsigned long long)seed, pa, pb, w.tick(), w.tick() / TICKS_PER_SEC, s1.size(),
                        s2.size());
            dump("A", s1, s2);
            dump("B(flipped)", s2, s1);
            return 1;
        }
        if (w.winner() >= 0) break;
        for (auto& a : ais)
            for (auto& c : a.think(w)) {
                if (wa && w.tick() >= from)
                    std::printf("  cmd P%d type=%d units=%zu x=%d y=%d target=%u kind=%d\n", c.player,
                                int(c.type), c.units.size(), c.x, c.y, c.target, int(c.kind));
                w.submit(c);
            }
        w.step();
    }
    std::printf("seed %llu: mirrored for all %u ticks\n", (unsigned long long)seed, w.tick());
    return 0;
}
