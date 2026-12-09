// Data and map loading (SRS-DAT-001..003, SRS-MAP-001..004).
#include "test.h"

using namespace rts;

namespace {
bool contains(const std::string& s, const std::string& sub) { return s.find(sub) != std::string::npos; }

const char* kMinimalData =
    "[classes]\n"
    "names = a b\n"
    "[unit u]\n"
    "class = a\n"
    "hp = 10\n"
    "sight = 3\n"
    "radius = 20\n"
    "speed = 100\n"
    "cost = 1 0 0 0\n"
    "train_time = 5\n";
}  // namespace

TEST(data_loads_repo_file) {  // SRS-DAT-001, DAT-002
    auto d = t::data();
    CHECK(d->find("worker") >= 0);
    CHECK(d->find("hq") >= 0);
    const KindDef& w = d->kinds[size_t(d->find("worker"))];
    CHECK(w.isUnit());
    CHECK(w.speed == 110 * TILE_SUB / 2000);  // 1.1 tiles/s
    CHECK(w.trainTicks == 12 * TICKS_PER_SEC);
    CHECK(w.carry == 10);
    const KindDef& hq = d->kinds[size_t(d->find("hq"))];
    CHECK(hq.isBuilding() && hq.size == 3 && hq.dropoffMask == 0xF);
    CHECK(hq.trains.size() == 1 && hq.trains[0] == d->find("worker"));
    int melee = -1, fast = -1;
    for (size_t i = 0; i < d->classes.size(); ++i) {
        if (d->classes[i] == "melee") melee = int(i);
        if (d->classes[i] == "fast") fast = int(i);
    }
    CHECK(d->counter(melee, fast) == 200);
    CHECK(d->counter(fast, melee) == 100);
}

TEST(data_minimal_parses) {
    GameData d;
    std::string err;
    CHECK_MSG(GameData::parse(kMinimalData, "mem", d, err), err);
}

TEST(data_rejects_missing_field) {  // SRS-DAT-003
    std::string text = kMinimalData;
    text.replace(text.find("hp = 10\n"), 8, "");
    GameData d;
    std::string err;
    CHECK(!GameData::parse(text, "k.txt", d, err));
    CHECK_MSG(contains(err, "k.txt:3:") && contains(err, "missing field 'hp'"), err);
}

TEST(data_rejects_out_of_range) {  // SRS-DAT-003
    std::string text = kMinimalData;
    text.replace(text.find("speed = 100"), 11, "speed = 5000");
    GameData d;
    std::string err;
    CHECK(!GameData::parse(text, "k.txt", d, err));
    CHECK_MSG(contains(err, "k.txt:8:") && contains(err, "'speed'") && contains(err, "out of range"), err);
}

TEST(data_rejects_unknown_field_and_bad_trains) {  // SRS-DAT-003
    GameData d;
    std::string err;
    CHECK(!GameData::parse(std::string(kMinimalData) + "speling = 3\n", "k.txt", d, err));
    CHECK_MSG(contains(err, "k.txt:11:") && contains(err, "speling"), err);
    std::string b = std::string(kMinimalData) +
                    "[building b]\nclass = b\nhp = 5\nsight = 1\nsize = 2\n"
                    "cost = 0 0 0 0\nbuild_time = 1\ntrains = nothing\n";
    CHECK(!GameData::parse(b, "k.txt", d, err));
    CHECK_MSG(contains(err, "k.txt:18:") && contains(err, "'nothing'"), err);
}

TEST(map_loads_repo_file) {  // SRS-MAP-001, MAP-003, MAP-004
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err));
    CHECK(m.w == 64 && m.h == 48);
    CHECK(m.players.size() == 2);
    CHECK(m.entities.size() > 20);
    CHECK(m.terrain[size_t(10) * 64 + 31] == T_BLOCKED);
    World w = t::makeWorld(m);
    CHECK(w.numPlayers() == 2);
    CHECK(w.entities().size() == m.entities.size());
}

TEST(map_rejects_malformed_with_line) {  // SRS-MAP-002
    auto rows = [](int n, const std::string& row) {
        std::string s;
        for (int i = 0; i < n; ++i) s += row + "\n";
        return s;
    };
    std::string row(32, '.');
    MapDef m;
    std::string err;
    std::string good = "map 1\nsize 32 32\nrows\n" + rows(32, row) + "end\nplayer 1 stock 0 0 0 0\n";
    CHECK_MSG(MapDef::parse(good, "m.txt", m, err), err);

    std::string shortRow = "map 1\nsize 32 32\nrows\n" + rows(5, row) + std::string(31, '.') + "\n" +
                           rows(26, row) + "end\n";
    CHECK(!MapDef::parse(shortRow, "m.txt", m, err));
    CHECK_MSG(contains(err, "m.txt:9:") && contains(err, "31 tiles"), err);

    std::string badChar = "map 1\nsize 32 32\nrows\n" + std::string(31, '.') + "X\n" + rows(31, row) + "end\n";
    CHECK(!MapDef::parse(badChar, "m.txt", m, err));
    CHECK_MSG(contains(err, "m.txt:4:") && contains(err, "'X'"), err);

    std::string noEnd = "map 1\nsize 32 32\nrows\n" + rows(32, row);
    CHECK(!MapDef::parse(noEnd, "m.txt", m, err));
    CHECK_MSG(contains(err, "missing 'end'"), err);

    std::string tooSmall = "map 1\nsize 16 16\n";
    CHECK(!MapDef::parse(tooSmall, "m.txt", m, err));
    CHECK_MSG(contains(err, "m.txt:2:"), err);

    std::string badOwner = good + "entity hq 3 4 4\n";
    CHECK(!MapDef::parse(badOwner, "m.txt", m, err));
    CHECK_MSG(contains(err, "m.txt:38:") && contains(err, "owner 3"), err);
}

TEST(world_rejects_entity_on_wall) {  // SRS-MAP-002
    std::vector<std::string> rows(32, std::string(32, '.'));
    rows[5][5] = '#';
    MapDef m = t::mapFromRows(rows, 1);
    m.entities.push_back({"hq", 1, 4, 4, 7});
    World w;
    std::string err;
    CHECK(!World::create(t::data(), m, 1, w, err));
    CHECK_MSG(contains(err, "line 7") && contains(err, "blocked"), err);
}
