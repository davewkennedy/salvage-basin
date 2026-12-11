// Determinism (SRS-SIM-003, SIM-005, SIM-006, AI-003) and the basic AI
// (SRS-AI-001, AI-002).
#include <cstdio>

#include "rts/ai.h"
#include "test.h"

using namespace rts;

namespace {

struct RunResult {
    std::vector<uint64_t> hashes;
    uint64_t finalHash = 0;
    int winner = -1;
    uint32_t ticks = 0;
    int32_t stock[3][NUM_RES] = {};
    size_t entities = 0;
};

// Two AIs play the hand-made map. Optionally inject one extra human-style
// command at tick 100 to prove a changed input changes the result.
RunResult runSkirmish(uint64_t seed, uint32_t ticks, bool extraCommand) {
    MapDef m;
    std::string err;
    if (!MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err)) {
        std::printf("%s\n", err.c_str());
        std::exit(2);
    }
    World w = t::makeWorld(m, seed);
    BasicAi ai1(1, seed), ai2(2, seed);
    RunResult r;
    r.hashes.reserve(ticks + 1);
    r.hashes.push_back(w.hash());
    for (uint32_t i = 0; i < ticks && w.winner() < 0; ++i) {
        for (auto& c : ai1.think(w)) w.submit(c);
        for (auto& c : ai2.think(w)) w.submit(c);
        if (extraCommand && w.tick() == 100) {
            Command c;
            c.tick = w.tick();
            c.player = 1;
            c.seq = 1000000;
            c.type = CmdType::Stop;
            for (auto& e : w.entities())
                if (e.owner == 1 && w.data().kinds[e.kind].isUnit()) {
                    c.units.push_back(e.id);
                    break;
                }
            w.submit(c);
        }
        w.step();
        r.hashes.push_back(w.hash());
    }
    r.finalHash = w.hash();
    r.winner = w.winner();
    r.ticks = w.tick();
    for (int p = 1; p <= 2; ++p)
        for (int k = 0; k < NUM_RES; ++k) r.stock[p][k] = w.player(p).stock[k];
    r.entities = w.entities().size();
    return r;
}

}  // namespace

TEST(determinism_same_seed_same_hash_every_tick) {  // SRS-SIM-003, SIM-005
    const uint32_t N = 6000;  // 5 simulated minutes, two AIs
    RunResult a = runSkirmish(12345, N, false);
    RunResult b = runSkirmish(12345, N, false);
    REQUIRE(a.hashes.size() == b.hashes.size());
    size_t firstDiff = a.hashes.size();
    for (size_t i = 0; i < a.hashes.size(); ++i)
        if (a.hashes[i] != b.hashes[i]) {
            firstDiff = i;
            break;
        }
    CHECK_MSG(firstDiff == a.hashes.size(), "first differing tick " + std::to_string(firstDiff));
    std::printf("    ticks=%u final_hash=%016llx entities=%zu\n", a.ticks,
                (unsigned long long)a.finalHash, a.entities);
    // Normal is frozen (old replays verify): this game's hash is fixed.
    // A change to the sim or to normal's play moves it, on purpose or by
    // mistake; either way, say so here (Peggy's review, 12-11). Saved
    // real matches are checked too (tools/test_saved_matches.sh).
    // The fair engine (dale-fair, merged on David's go 2026-12-11) moved
    // every hash on purpose; before it this was a3477cae2c731791.
    CHECK_MSG(a.finalHash == 0xe32895540d78856aull, "the normal hash moved");
}

TEST(determinism_different_input_differs) {  // SRS-SIM-006
    const uint32_t N = 1500;
    RunResult a = runSkirmish(12345, N, false);
    RunResult s = runSkirmish(54321, N, false);
    RunResult c = runSkirmish(12345, N, true);
    CHECK(a.finalHash != s.finalHash);
    CHECK(a.finalHash != c.finalHash);
    // Identical up to the injected command at tick 100, different after.
    CHECK(a.hashes[100] == c.hashes[100]);
    CHECK(a.hashes[101] != c.hashes[101]);
}

TEST(basic_ai_builds_economy_and_army) {  // SRS-AI-001, AI-002
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err));
    World w = t::makeWorld(m, 7);
    BasicAi ai(1, 7);
    for (int i = 0; i < 20 * 60 * 8 && w.winner() < 0; ++i) {  // 8 minutes
        for (auto& c : ai.think(w)) w.submit(c);
        w.step();
    }
    int workers = 0, army = 0, trainers = 0;
    for (auto& e : w.entities()) {
        if (e.owner != 1) continue;
        const KindDef& k = w.data().kinds[e.kind];
        if (k.isUnit() && k.carry > 0) ++workers;
        if (k.isUnit() && k.carry == 0) ++army;
        if (k.isBuilding() && !k.trains.empty() && k.name != "hq" && e.built) ++trainers;
    }
    std::printf("    after 8 min: workers=%d army=%d trainers=%d stock=%d/%d/%d/%d "
                "deliveries=%llu pop=%d/%d\n",
                workers, army, trainers, w.player(1).stock[0], w.player(1).stock[1],
                w.player(1).stock[2], w.player(1).stock[3],
                (unsigned long long)w.stats().deliveries, w.player(1).pop, w.player(1).popCap);
    CHECK(workers >= 10);
    CHECK(trainers >= 1);
    CHECK(army >= 1);
    CHECK(w.stats().deliveries >= 50);
}

// Slot fairness (SRS-AI-006), regression for the 2026-12-07 slot bias:
// player 1 won 57% of mirrored matches because its AI thought one tick
// after player 2's (it saw player 2's orders at once; player 2 saw player
// 1's nine ticks late). Every player's AI must think on the same ticks.
TEST(ai_players_think_on_the_same_ticks) {  // SRS-AI-006
    BasicAi a1(1, 99), a2(2, 99), a3(3, 99), a8(8, 99);
    int thinks = 0;
    for (uint32_t tick = 0; tick < 200; ++tick) {
        CHECK_MSG(a1.thinksAt(tick) == a2.thinksAt(tick), "tick " + std::to_string(tick));
        CHECK(a1.thinksAt(tick) == a3.thinksAt(tick));
        CHECK(a1.thinksAt(tick) == a8.thinksAt(tick));
        thinks += a1.thinksAt(tick);
    }
    CHECK(thinks == 20);
    // And on the real map: both AIs issue their first orders on the same
    // tick.
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err));
    World w = t::makeWorld(m, 5);
    BasicAi b1(1, 5), b2(2, 5);
    int first1 = -1, first2 = -1;
    for (int i = 0; i < 100; ++i) {
        auto c1 = b1.think(w);
        auto c2 = b2.think(w);
        if (first1 < 0 && !c1.empty()) first1 = int(w.tick());
        if (first2 < 0 && !c2.empty()) first2 = int(w.tick());
        for (auto& c : c1) w.submit(c);
        for (auto& c : c2) w.submit(c);
        w.step();
    }
    CHECK(first1 >= 0);
    CHECK_MSG(first1 == first2, std::to_string(first1) + " vs " + std::to_string(first2));
}

// Same-tick contests: commands apply by (player, seq), whatever order
// they arrive in, so the lower player number wins an exact tie on every
// tick (SRS-CMD-002). Round 2 removed a per-tick rotation (STATUS Q12).
TEST(same_tick_contest_lower_player_first) {  // SRS-CMD-002
    auto winnerOfContest = [](int extraTicks) {
        std::vector<std::string> rows(32, std::string(32, '.'));
        World w = t::makeWorld(t::mapFromRows(rows, 2));
        EntityId u1 = w.spawnForSetup(t::kind("worker"), 1, 12, 14);
        EntityId u2 = w.spawnForSetup(t::kind("worker"), 2, 19, 14);
        for (int i = 0; i < extraTicks; ++i) w.step();
        const uint16_t shelter = t::kind("shelter");
        // Both players have explored the contested 2x2 at (15, 14).
        if (!w.canPlace(1, shelter, 15, 14) || !w.canPlace(2, shelter, 15, 14)) return -1;
        for (int p = 2; p >= 1; --p) {  // submit order must not matter
            Command c;
            c.tick = w.tick();
            c.player = uint8_t(p);
            c.seq = 0;
            c.type = CmdType::Build;
            c.units = {p == 1 ? u1 : u2};
            c.kind = shelter;
            c.x = 15;
            c.y = 14;
            w.submit(c);
        }
        w.step();
        for (auto& e : w.entities())
            if (e.kind == shelter) return int(e.owner);
        return 0;
    };
    for (int t = 0; t < 4; ++t) CHECK_MSG(winnerOfContest(t) == 1, "tick " + std::to_string(t));
}
