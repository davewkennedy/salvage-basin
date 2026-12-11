// Random maps (SRS-RMG-001..008). The wide sweep over many seeds is
// tools/rts_mapgen --check (CTest mapgen_check) and tools/mapgen_fair.sh.
#include "rts/ai.h"
#include "rts/mapgen.h"
#include "test.h"

using namespace rts;

namespace {

bool sameMap(const MapDef& a, const MapDef& b) {
    if (a.w != b.w || a.h != b.h || a.terrain != b.terrain) return false;
    if (a.entities.size() != b.entities.size()) return false;
    for (size_t i = 0; i < a.entities.size(); ++i)
        if (a.entities[i].kind != b.entities[i].kind || a.entities[i].x != b.entities[i].x ||
            a.entities[i].y != b.entities[i].y || a.entities[i].owner != b.entities[i].owner)
            return false;
    return true;
}

}  // namespace

TEST(mapgen_spec_parses) {  // SRS-RMG-001
    MapGenParams p;
    CHECK(parseMapSpec("random:canyon:42", p));
    CHECK(p.style == MapStyle::Canyon && p.seed == 42 && p.sym == MapSym::Rotate);
    CHECK(parseMapSpec("maps/random:lakes:4294967295:mirror", p));
    CHECK(p.style == MapStyle::Lakes && p.seed == 4294967295u && p.sym == MapSym::Mirror);
    CHECK(mapSpecName(p) == "random:lakes:4294967295:mirror");
    CHECK(!parseMapSpec("random:swamp:1", p));
    CHECK(!parseMapSpec("random:basin:4294967296", p));
    CHECK(!parseMapSpec("random:basin:-1", p));
    CHECK(!parseMapSpec("random:basin:1:spin", p));
    CHECK(!parseMapSpec("random:basin", p));
    CHECK(!parseMapSpec("skirmish_01.txt", p));
}

TEST(mapgen_same_spec_same_map) {  // SRS-RMG-002
    for (const char* spec : {"random:basin:7", "random:canyon:7:mirror", "random:lakes:99"}) {
        MapDef a, b;
        std::string err;
        REQUIRE(MapDef::loadFile(spec, a, err));
        REQUIRE(MapDef::loadFile(spec, b, err));
        CHECK_MSG(sameMap(a, b), spec);
    }
    MapDef a, b;
    std::string err;
    REQUIRE(MapDef::loadFile("random:basin:7", a, err));
    REQUIRE(MapDef::loadFile("random:basin:8", b, err));
    CHECK(!sameMap(a, b));
    REQUIRE(MapDef::loadFile("random:canyon:7", b, err));
    CHECK(!sameMap(a, b));
}

TEST(mapgen_symmetric_reachable_fair) {  // SRS-RMG-003..005
    for (int st = 0; st < 3; ++st)
        for (int sy = 0; sy < 2; ++sy)
            for (uint32_t s = 1; s <= 10; ++s) {
                MapGenParams p;
                p.style = MapStyle(st);
                p.sym = MapSym(sy);
                p.seed = s;
                MapDef m;
                MapGenReport r;
                std::string err, why;
                REQUIRE(generateMap(p, m, err, &r));
                CHECK_MSG(checkMapReachable(m, why), mapSpecName(p) + ": " + why);
                CHECK_MSG(r.nearAmount[0] == r.nearAmount[1], mapSpecName(p));
                for (int y = 0; y < m.h; ++y)
                    for (int x = 0; x < m.w; ++x) {
                        int ix = m.w - 1 - x, iy = p.sym == MapSym::Rotate ? m.h - 1 - y : y;
                        if (m.terrain[size_t(y * m.w + x)] != m.terrain[size_t(iy * m.w + ix)]) {
                            CHECK_MSG(false, mapSpecName(p) + " terrain not symmetric");
                            return;
                        }
                    }
                // Two players, an HQ and three workers each.
                int hq = 0, wk = 0;
                for (auto& e : m.entities) {
                    hq += e.kind == "hq";
                    wk += e.kind == "worker";
                }
                CHECK(m.players.size() == 2 && hq == 2 && wk == 6);
            }
}

TEST(mapgen_hand_map_passes_reach_check) {
    MapDef m;
    std::string err, why;
    REQUIRE(MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err));
    CHECK_MSG(checkMapReachable(m, why), why);
    // A worker sealed in by rock fails it.
    auto sealed = t::mapFromRows({"................................",
                                  ".###............................",
                                  ".#.#............................",
                                  ".###............................"}, 1);
    sealed.h = 32;
    sealed.terrain.resize(size_t(32) * 32, T_OPEN);
    sealed.entities.push_back({"hq", 1, 10, 10, 1});
    sealed.entities.push_back({"worker", 1, 2, 2, 2});
    CHECK(!checkMapReachable(sealed, why));
}

TEST(mapgen_world_plays) {  // SRS-RMG-007: a random map plays like any map
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile("random:canyon:3", m, err));
    World w;
    REQUIRE(World::create(t::data(), m, 3, w, err));
    BasicAi a(1, 3), b(2, 3);
    for (int i = 0; i < 2400; ++i) {
        for (auto& c : a.think(w)) w.submit(c);
        for (auto& c : b.think(w)) w.submit(c);
        w.step();
    }
    // Both economies got going: workers trained, resources delivered.
    CHECK(w.player(1).pop > 3 && w.player(2).pop > 3);
    CHECK(w.stats().deliveries > 50);
}

TEST(mapgen_trained_units_appear_on_image_tiles) {  // SRS-RMG-004
    for (const char* spec : {"random:basin:11:mirror", "random:lakes:12:mirror",
                             "random:canyon:13"}) {
        MapDef m;
        std::string err;
        REQUIRE(MapDef::loadFile(spec, m, err));
        bool mirror = std::string(spec).find("mirror") != std::string::npos;
        World w;
        REQUIRE(World::create(t::data(), m, 1, w, err));
        int t1x = -1, t1y = -1, t2x = -1, t2y = -1;
        for (auto& e : w.entities()) {
            if (e.kind != t::kind("hq")) continue;
            int ox, oy;
            REQUIRE(trainSpawnTile(w.grid(), e.tx, e.ty, 3, ox, oy));
            if (e.owner == 1) { t1x = ox; t1y = oy; }
            else { t2x = ox; t2y = oy; }
        }
        CHECK_MSG(t2x == m.w - 1 - t1x && t2y == (mirror ? t1y : m.h - 1 - t1y), spec);
    }
}

TEST(ai_levels_differ) {  // SRS-AI-007: easy < normal < hard economies
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile("random:basin:9", m, err));
    int workers[4] = {0, 0, 0, 0};
    for (int lv = 1; lv <= 3; ++lv) {
        World w;
        REQUIRE(World::create(t::data(), m, 9, w, err));
        AiConfig cfg;
        cfg.level = lv;
        BasicAi a(1, 9, cfg);
        for (int i = 0; i < 8 * 60 * TICKS_PER_SEC; ++i) {
            for (auto& c : a.think(w)) w.submit(c);
            w.step();
        }
        for (auto& e : w.entities())
            if (e.owner == 1 && w.data().kinds[e.kind].carry > 0) ++workers[lv];
    }
    CHECK_MSG(workers[1] < workers[2] && workers[2] < workers[3],
              std::to_string(workers[1]) + " " + std::to_string(workers[2]) + " " +
                  std::to_string(workers[3]));
}

TEST(mapgen_ffa_layouts) {  // SRS-FFA-001..003: 3-4 players, 4-way symmetry
    MapGenParams p;
    CHECK(parseMapSpec("random:basin:5:ffa4", p));
    CHECK(p.sym == MapSym::Quad && p.players == 4 && mapSpecName(p) == "random:basin:5:ffa4");
    CHECK(parseMapSpec("random:lakes:5:ffa3", p));
    CHECK(p.sym == MapSym::Quad && p.players == 3 && mapSpecName(p) == "random:lakes:5:ffa3");
    CHECK(!parseMapSpec("random:lakes:5:ffa5", p));
    for (int st = 0; st < 3; ++st)
        for (int np = 3; np <= 4; ++np)
            for (uint32_t s = 1; s <= 6; ++s) {
                p = MapGenParams();
                p.style = MapStyle(st);
                p.sym = MapSym::Quad;
                p.players = np;
                p.seed = s;
                MapDef m;
                MapGenReport r;
                std::string err, why;
                REQUIRE(generateMap(p, m, err, &r));
                std::string name = mapSpecName(p);
                CHECK_MSG(checkMapReachable(m, why), name + ": " + why);
                for (int q = 1; q < np; ++q) CHECK_MSG(r.nearAmount[q] == r.nearAmount[0], name);
                // Terrain is the same under both flips (so under all four
                // corner images).
                bool sym = true;
                for (int y = 0; y < m.h && sym; ++y)
                    for (int x = 0; x < m.w && sym; ++x) {
                        auto t = m.terrain[size_t(y * m.w + x)];
                        sym = t == m.terrain[size_t(y * m.w + m.w - 1 - x)] &&
                              t == m.terrain[size_t((m.h - 1 - y) * m.w + x)];
                    }
                CHECK_MSG(sym, name + " terrain not symmetric");
                int hq[5] = {}, wk[5] = {};
                for (auto& e : m.entities) {
                    if (e.owner < 0 || e.owner > 4) continue;
                    hq[e.owner] += e.kind == "hq";
                    wk[e.owner] += e.kind == "worker";
                }
                CHECK_MSG(int(m.players.size()) == np, name);
                for (int q = 1; q <= 4; ++q)
                    CHECK_MSG(hq[q] == (q <= np) && wk[q] == (q <= np ? 3 : 0), name);
            }
}

TEST(mapgen_ffa_world_plays) {  // SRS-FFA-004: four AIs, each its own skill
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile("random:basin:4:ffa4", m, err));
    World w;
    REQUIRE(World::create(t::data(), m, 4, w, err));
    REQUIRE(w.numPlayers() == 4);
    std::vector<BasicAi> ais;
    for (int p = 1; p <= 4; ++p) {
        AiConfig cfg;
        cfg.level = p == 1 ? 2 : p - 1;  // normal, easy, normal, hard
        ais.emplace_back(p, 4, cfg);
    }
    for (int i = 0; i < 3600; ++i) {
        for (auto& a : ais)
            for (auto& c : a.think(w)) w.submit(c);
        w.step();
    }
    for (int p = 1; p <= 4; ++p) CHECK_MSG(w.player(p).pop > 5, "player " + std::to_string(p));
}

TEST(ffa_always_ends) {  // Bill CHECK 2-2: a watched FFA ran 447 minutes
    // Player 1 concedes at once (the human knocked out) and the computer
    // players fight it out. Every match must end, by elimination (the
    // hunt mode sends the last soldiers after the last stragglers) or,
    // failing that, by the stalemate rule; well inside 3 game hours.
    const char* specs[] = {"random:canyon:5:ffa3", "random:basin:3:ffa4", "random:lakes:8:ffa3",
                           "random:canyon:12:ffa4"};
    std::string out;
    for (const char* spec : specs) {
        MapDef m;
        std::string err;
        REQUIRE(MapDef::loadFile(spec, m, err));
        World w;
        REQUIRE(World::create(t::data(), m, 5, w, err));
        std::vector<BasicAi> ais;
        for (int p = 2; p <= w.numPlayers(); ++p) ais.emplace_back(p, 5, AiConfig{1 + p % 3});
        Command c;
        c.player = 1;
        c.type = CmdType::Concede;
        w.submit(c);
        const uint32_t limit = 3 * 3600 * TICKS_PER_SEC;
        while (w.winner() < 0 && w.tick() < limit) {
            for (auto& a : ais)
                for (auto& cmd : a.think(w)) w.submit(cmd);
            w.step();
        }
        if (w.winner() < 0)
            for (int p = 1; p <= w.numPlayers(); ++p) {
                int b = 0, u = 0, wk = 0;
                for (auto& e : w.entities())
                    if (e.alive && e.owner == p) {
                        if (w.data().kinds[e.kind].isBuilding()) ++b;
                        else if (w.data().kinds[e.kind].carry) ++wk;
                        else ++u;
                    }
                std::printf("      DBG p%d def=%d b=%d army=%d wk=%d stock=%d/%d pop=%d/%d\n", p, int(w.player(p).defeated), b, u, wk, w.player(p).stock[0], w.player(p).stock[1], w.player(p).pop, w.player(p).popCap);
            }
        CHECK_MSG(w.winner() >= 0, std::string(spec) + ": still running at 3 hours");
        out += std::string(" ") + spec + "=" + std::to_string(w.winner()) + (w.stalemate() ? "s" : "") +
               "@" + std::to_string(w.tick() / TICKS_PER_SEC / 60) + "m";
    }
    std::printf("    winner@minutes (s = stalemate rule):%s\n", out.c_str());
}

TEST(ffa_stalemate_rule) {
    // Three players; player 3 has no buildings, only a soldier in a far
    // corner, and nobody fights. Five quiet minutes end the match: the
    // player worth the most wins (player 2 has an extra trainer). A
    // two-player match never ends this way.
    auto make = [](int players) {
        std::string s = "map 1\nsize 40 40\nrows\n";
        for (int y = 0; y < 40; ++y) s += std::string(40, '.') + "\n";
        s += "end\n";
        for (int p = 1; p <= players; ++p) s += "player " + std::to_string(p) + " stock 0 0 0 0\n";
        s += "entity hq 1 3 3\nentity hq 2 35 35\nentity trainer_a 2 30 35\n";
        if (players == 3) s += "entity melee_a 3 37 2\n";
        else s += "entity melee_a 2 37 2\n";
        MapDef m;
        std::string err;
        World w;
        if (!MapDef::parse(s, "t.txt", m, err) || !World::create(t::data(), m, 1, w, err)) {
            std::printf("%s\n", err.c_str());
            std::exit(2);
        }
        return w;
    };
    World w = make(3);
    for (uint32_t i = 0; i <= World::STALEMATE_TICKS + 2 && w.winner() < 0; ++i) w.step();
    CHECK(w.winner() == 2 && w.stalemate());
    CHECK(w.tick() >= World::STALEMATE_TICKS);
    World two = make(2);
    for (uint32_t i = 0; i <= World::STALEMATE_TICKS + 100; ++i) two.step();
    CHECK(two.winner() < 0 && !two.stalemate());
}

TEST(mapgen_daily_mods) {  // SRS-RMG-009: the daily challenge's twists
    MapGenParams p;
    CHECK(!parseMapSpec("random:basin:7:rot:swamp", p));
    CHECK(!parseMapSpec("random:basin:7:rot:calm:x", p));
    MapDef base;
    std::string err;
    REQUIRE(MapDef::loadFile("random:canyon:20261211:mirror", base, err));
    for (const std::string& mod : mapMods()) {
        std::string spec = "random:canyon:20261211:mirror:" + mod;
        REQUIRE(parseMapSpec(spec, p));
        CHECK_MSG(p.mod == mod && mapSpecName(p) == spec, spec);
        MapDef m;
        REQUIRE(MapDef::loadFile(spec, m, err));
        CHECK_MSG(m.terrain == base.terrain, spec + ": same layout");
        CHECK(m.storms == (mod != "calm") && m.squalls == (mod == "squalls"));
        CHECK(m.refill == (mod != "drought"));
        const auto& st = m.players[1].stock;
        CHECK_MSG(st[0] == (mod == "lean" ? 100 : 200) && st[1] == (mod == "lean" ? 100 : mod == "rich" ? 400 : 200) &&
                      st[2] == (mod == "lean" ? 50 : mod == "rich" ? 200 : 100),
                  spec + ": stock");
        int melee[3] = {0, 0, 0}, ranged[3] = {0, 0, 0}, sheds[3] = {0, 0, 0};
        for (auto& e : m.entities) {
            if (e.kind == "melee_a") ++melee[e.owner];
            if (e.kind == "ranged_a") ++ranged[e.owner];
            if (e.kind == "shelter") ++sheds[e.owner];
        }
        // "armed" brings a lean-to for its soldiers' room (Peggy, 12-11).
        CHECK_MSG(sheds[1] == (mod == "armed" ? 1 : 0) && sheds[2] == sheds[1], spec + ": lean-tos");
        bool armed = mod == "armed";
        CHECK_MSG(melee[1] == (armed ? 2 : 0) && melee[2] == melee[1] && ranged[1] == (armed ? 1 : 0) &&
                      ranged[2] == ranged[1],
                  spec + ": soldiers");
        CHECK_MSG(checkMapReachable(m, err), spec + ": " + err);
        World w;
        REQUIRE(World::create(t::data(), m, 5, w, err));
        if (mod == "squalls") CHECK(w.stormChange() < 3 * 60 * 20);
        if (mod == "calm") CHECK(w.stormChange() == 0);
    }
    // A 4-player map takes one too.
    MapDef q;
    REQUIRE(MapDef::loadFile("random:lakes:3:ffa4:armed", q, err));
    int soldiers = 0;
    for (auto& e : q.entities) soldiers += e.kind == "melee_a" || e.kind == "ranged_a";
    CHECK(soldiers == 12);
}
