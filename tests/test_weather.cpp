// Weather: dust storms and springs that refill (SRS-WTH-001..006).
#include "rts/mapgen.h"
#include "rts/scenario.h"
#include "test.h"

using namespace rts;

namespace {

MapDef openMap(bool storms, bool refill, int hqx = 2) {
    std::vector<std::string> rows(32, std::string(32, '.'));
    MapDef m = t::mapFromRows(rows, 2);
    m.storms = storms;
    m.refill = refill;
    m.entities.push_back({"hq", 1, hqx, 2, 1});
    m.entities.push_back({"hq", 2, 27, 27, 2});
    m.entities.push_back({"worker", 1, 10, 10, 3});
    m.entities.push_back({"node_a", 0, 20, 4, 4});
    m.entities.push_back({"node_b", 0, 21, 4, 5});
    return m;
}

struct Phases {
    int warn = -1, on = -1, off = -1;
};

// Steps until the first storm ends (or the limit); notes the ticks.
Phases firstStorm(World& w, int limit) {
    Phases p;
    for (int i = 0; i < limit && p.off < 0; ++i) {
        uint32_t t = w.tick();
        w.step();
        for (auto& l : w.story()) {
            if (l.type != StoryType::Weather) continue;
            if (l.id == "warn") p.warn = int(t);
            if (l.id == "on") p.on = int(t);
            if (l.id == "off") p.off = int(t);
        }
    }
    return p;
}

const Entity* worker(const World& w) {
    for (auto& e : w.entities())
        if (e.kind == t::kind("worker")) return &e;
    return nullptr;
}

}  // namespace

TEST(weather_off_by_default) {  // SRS-WTH-001
    World w = t::makeWorld(openMap(false, false));
    for (int i = 0; i < 8 * 60 * TICKS_PER_SEC; ++i) {
        w.step();
        REQUIRE(w.story().empty());
    }
    CHECK(!w.hasWeather() && w.stormPhase() == 0);
    // The hand-made map has no weather either.
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err));
    CHECK(!m.storms && !m.refill);
}

TEST(weather_storm_schedule_warned_and_seeded) {  // SRS-WTH-002
    World a = t::makeWorld(openMap(true, false), 5);
    Phases p = firstStorm(a, 10 * 60 * TICKS_PER_SEC);
    CHECK_MSG(p.warn >= int(World::FIRST_STORM_MIN) &&
                  p.warn < int(World::FIRST_STORM_MIN + World::FIRST_STORM_SPREAD),
              std::to_string(p.warn));
    CHECK(p.on == p.warn + int(World::STORM_WARN));
    CHECK(p.off - p.on >= int(World::STORM_LEN_MIN) &&
          p.off - p.on < int(World::STORM_LEN_MIN + World::STORM_LEN_SPREAD));
    // Same seed, same weather; the next storm is scheduled.
    World b = t::makeWorld(openMap(true, false), 5);
    Phases q = firstStorm(b, 10 * 60 * TICKS_PER_SEC);
    CHECK(q.warn == p.warn && q.on == p.on && q.off == p.off && a.hash() == b.hash());
    CHECK(a.stormChange() >= uint32_t(p.off) + World::STORM_GAP_MIN);
    // Some seed gives other weather.
    bool differs = false;
    for (uint64_t s = 6; s < 12 && !differs; ++s) {
        World c = t::makeWorld(openMap(true, false), s);
        differs = firstStorm(c, 10 * 60 * TICKS_PER_SEC).warn != p.warn;
    }
    CHECK(differs);
}

TEST(weather_storm_cuts_sight_and_speed) {  // SRS-WTH-003
    World w = t::makeWorld(openMap(true, false), 5);
    const KindDef& wk = w.data().kinds[t::kind("worker")];
    // Before the storm: full sight, a tile 4 away is seen.
    CHECK(w.sightOf(wk) == wk.sight && w.speedOf(wk) == wk.speed);
    CHECK(w.visible(1, 14, 10));
    while (w.stormPhase() != 2) w.step();
    w.step();
    CHECK(w.sightOf(wk) == 2);
    CHECK(w.speedOf(wk) == wk.speed * World::STORM_SPEED_PCT / 100);
    CHECK(!w.visible(1, 14, 10) && w.visible(1, 11, 10) && w.explored(1, 14, 10));
    // Units really walk slower: 20 ticks of a straight walk.
    Command c;
    c.tick = w.tick();
    c.player = 1;
    c.type = CmdType::Move;
    c.units = {worker(w)->id};
    c.x = 10;
    c.y = 25;
    w.submit(c);
    for (int i = 0; i < 5; ++i) w.step();
    int32_t y0 = worker(w)->pos.y;
    for (int i = 0; i < 20; ++i) w.step();
    int32_t slow = worker(w)->pos.y - y0;
    CHECK(w.stormPhase() == 2);
    while (w.stormPhase() == 2) w.step();
    // After the storm: walk back north and time the same 20 ticks.
    c.tick = w.tick();
    c.seq = 1;
    c.y = 0;
    w.submit(c);
    for (int i = 0; i < 5; ++i) w.step();
    y0 = worker(w)->pos.y;
    for (int i = 0; i < 20; ++i) w.step();
    int32_t fast = y0 - worker(w)->pos.y;
    CHECK_MSG(slow * 100 <= fast * (World::STORM_SPEED_PCT + 5) && slow > 0,
              std::to_string(slow) + " vs " + std::to_string(fast));
}

TEST(weather_springs_refill) {  // SRS-WTH-004
    MapDef m = openMap(false, true, 16);
    for (int i = 0; i < 3; ++i) m.entities.push_back({"worker", 1, 18, 8 + i, 10 + i});
    World w = t::makeWorld(m);
    REQUIRE(w.hasWeather());
    // Drain the spring and the wreck heap a little by gathering.
    EntityId spring = 0, heap = 0;
    for (auto& e : w.entities()) {
        if (e.kind == t::kind("node_a")) spring = e.id;
        if (e.kind == t::kind("node_b")) heap = e.id;
    }
    Command c;
    c.tick = 0;
    c.player = 1;
    c.type = CmdType::Gather;
    for (auto& e : w.entities())
        if (e.kind == t::kind("worker")) c.units.push_back(e.id);
    c.target = spring;
    w.submit(c);
    for (int i = 0; i < 60 * TICKS_PER_SEC; ++i) w.step();
    int32_t used = 600 - w.find(spring)->amount;
    REQUIRE(used > 10);
    c.tick = w.tick();
    c.seq = 1;
    c.target = heap;
    w.submit(c);
    for (int i = 0; i < 40 * TICKS_PER_SEC; ++i) w.step();
    int32_t heapLeft = w.find(heap) ? w.find(heap)->amount : 0;
    int32_t a0 = w.find(spring)->amount;
    for (int i = 0; i < 30 * TICKS_PER_SEC; ++i) w.step();
    // Three refills of 5 while nobody draws water; scrap does not grow.
    CHECK_MSG(w.find(spring)->amount == std::min(600, a0 + 15),
              std::to_string(a0) + " -> " + std::to_string(w.find(spring)->amount));
    CHECK(!w.find(heap) || w.find(heap)->amount <= heapLeft);
    for (int i = 0; i < 20 * 60 * TICKS_PER_SEC; ++i) w.step();
    CHECK(w.find(spring)->amount == 600);
}

TEST(weather_scenario_storm_and_story_lines) {  // SRS-WTH-005
    MapDef m = openMap(false, false);
    bool known;
    std::string err;
    std::string raw1 = "trigger s", raw2 = "when time >= 2", raw3 = "do storm 3 4";
    REQUIRE(parseScenarioLine({"trigger", "s"}, raw1, 1, m.scenario, err, known));
    REQUIRE(parseScenarioLine({"when", "time", ">=", "2"}, raw2, 2, m.scenario, err, known));
    REQUIRE(parseScenarioLine({"do", "storm", "3", "4"}, raw3, 3, m.scenario, err, known));
    World w = t::makeWorld(m);
    Phases p = firstStorm(w, 20 * TICKS_PER_SEC);
    CHECK(p.warn == 2 * TICKS_PER_SEC && p.on == 5 * TICKS_PER_SEC && p.off == 9 * TICKS_PER_SEC);
    CHECK(w.stormChange() == 0);  // no weather rule: no next storm
}

TEST(weather_random_maps_have_it) {  // SRS-WTH-006
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile("random:basin:4", m, err));
    CHECK(m.storms && m.refill);
    CHECK(mapToText(m, "").find("weather storms\nsprings refill\n") != std::string::npos);
    MapDef back;
    REQUIRE(MapDef::parse(mapToText(m, "x"), "x", back, err));
    CHECK(back.storms && back.refill);
}
