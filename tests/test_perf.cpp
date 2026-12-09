// Performance smoke test (SRS-MOV-005): 300 units pathing on a 128 x 128
// map with obstacles. Prints ticks per second; fails below the floor.
#include <chrono>
#include <algorithm>
#include <cstdio>

#include "rts/rng.h"
#include "test.h"

using namespace rts;

namespace {

constexpr int UNITS = 300;
constexpr double FLOOR_TPS = 200.0;

MapDef perfMap() {
    std::vector<std::string> rows(128, std::string(128, '.'));
    Rng r(2026);
    // Scattered 2x2..4x4 rocks, kept away from the spawn and goal areas.
    for (int i = 0; i < 260; ++i) {
        int x = 24 + int(r.below(80)), y = int(r.below(124));
        int s = 2 + int(r.below(3));
        for (int yy = y; yy < y + s && yy < 128; ++yy)
            for (int xx = x; xx < x + s && xx < 128; ++xx) rows[size_t(yy)][size_t(xx)] = '#';
    }
    // Two long walls with gaps force real detours.
    for (int y = 0; y < 128; ++y) {
        if (y < 60 || y > 66) rows[size_t(y)][50] = '#';
        if (y < 10 || y > 16) rows[size_t(y)][80] = '#';
    }
    return t::mapFromRows(rows, 1);
}

struct Result {
    double tps = 0;
    double worstMs = 0;
    int arrived = 0;
    int inWall = 0;
    int32_t closest = 0;
    uint32_t ticks = 0;
    uint32_t allArrivedTick = 0;
    uint64_t searches = 0;
    uint64_t flows = 0;
};

Result run(bool group) {
    World w = t::makeWorld(perfMap(), 9);
    std::vector<EntityId> ids;
    for (int i = 0; i < UNITS; ++i)
        ids.push_back(w.spawnForSetup(t::kind("melee_a"), 1, 2 + (i % 15), 20 + (i / 15) * 4 % 88 + (i / 15) % 4));
    if (group) {
        Command c;
        c.player = 1;
        c.type = CmdType::Move;
        c.units = ids;
        c.x = 118;
        c.y = 64;
        w.submit(c);
    } else {
        // Every unit its own command and its own goal: 300 A* searches.
        for (size_t i = 0; i < ids.size(); ++i) {
            Command c;
            c.player = 1;
            c.seq = uint32_t(i);
            c.type = CmdType::Move;
            c.units = {ids[i]};
            c.x = 108 + int(i % 18);
            c.y = 8 + int(i / 18) * 6 % 112;
            w.submit(c);
        }
    }
    const uint32_t N = 8000;  // 400 simulated seconds
    Result r{};
    double worstMs = 0;
    auto t0 = std::chrono::steady_clock::now();
    for (uint32_t i = 0; i < N; ++i) {
        auto s0 = std::chrono::steady_clock::now();
        w.step();
        double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - s0).count();
        if (ms > worstMs) worstMs = ms;
        if (!r.allArrivedTick && i % 20 == 0) {
            bool all = true;
            for (auto id : ids) all &= w.find(id)->order.type == OrderType::Idle;
            if (all) r.allArrivedTick = w.tick();
        }
    }
    double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
    r.tps = N / secs;
    r.worstMs = worstMs;
    r.ticks = N;
    for (auto id : ids) r.arrived += w.find(id)->order.type == OrderType::Idle;
    for (auto& e : w.entities())
        r.inWall += !w.grid().passable(tileOf(e.pos.x), tileOf(e.pos.y));
    int64_t closest = INT64_MAX;
    for (size_t a = 0; a < ids.size(); ++a)
        for (size_t b = a + 1; b < ids.size(); ++b)
            closest = std::min(closest, dist2(w.find(ids[a])->pos, w.find(ids[b])->pos));
    r.closest = isqrt32(closest);
    r.searches = w.pathfinder().searches;
    r.flows = w.pathfinder().flowBuilds;
    return r;
}

void report(const char* what, const Result& r) {
    std::printf("    %s: %d units, %u ticks in %.2f s wall = %.0f ticks/s (%.0fx real time), "
                "worst tick %.2f ms\n",
                what, UNITS, r.ticks, r.ticks / r.tps, r.tps, r.tps / TICKS_PER_SEC, r.worstMs);
    std::printf("      arrived %d/%d (all by sim second %u), units in walls %d, "
                "closest pair %d sub-units, A* searches %llu, flow fields %llu\n",
                r.arrived, UNITS, r.allArrivedTick / TICKS_PER_SEC, r.inWall, r.closest,
                (unsigned long long)r.searches, (unsigned long long)r.flows);
}

}  // namespace

PERF_TEST(perf_300_units_group_move_flow_field) {  // SRS-MOV-005
    Result r = run(true);
    report("group move (shared flow field)", r);
    CHECK_MSG(r.tps >= FLOOR_TPS, "below floor");
    CHECK(r.arrived == UNITS);
    CHECK(r.inWall == 0);
}

PERF_TEST(perf_300_units_individual_astar) {  // SRS-MOV-005
    Result r = run(false);
    report("individual moves (A* each)", r);
    CHECK_MSG(r.tps >= FLOOR_TPS, "below floor");
    CHECK(r.arrived == UNITS);
    CHECK(r.inWall == 0);
}
