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
