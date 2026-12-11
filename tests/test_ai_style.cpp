// AI personalities (SRS-AI-008): rusher, boomer and turtle for easy and
// hard. The win-rate tables are tools/ai_levels.sh ("3/rusher 2"); these
// tests pin the picking rules and that each style plays its own plan.
#include <fstream>
#include <sstream>

#include "rts/ai.h"
#include "rts/fixed.h"
#include "test.h"

using namespace rts;

namespace {

World worldOn(const std::string& spec, uint64_t seed) {
    MapDef m;
    std::string err;
    if (!MapDef::loadFile(spec, m, err)) {
        std::printf("%s\n", err.c_str());
        std::exit(2);
    }
    return t::makeWorld(m, seed);
}

std::string readFile(const std::string& path) {
    std::ifstream f(path);
    std::stringstream ss;
    ss << f.rdbuf();
    return ss.str();
}

// The skirmish map with one more line after the player lines.
bool skirmishWith(const std::string& extra, MapDef& m, std::string& err) {
    std::string text = readFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt");
    size_t at = text.rfind("\nplayer ");
    if (at == std::string::npos) return false;
    at = text.find('\n', at + 1);
    text.insert(at + 1, extra + "\n");
    return MapDef::parse(text, "skirmish+", m, err);
}

struct Plan {
    int workers = 0, shelters = 0, trainers = 0, soldiers = 0;
    int forward = 0;  // shelters 5+ tiles from the HQ toward the map centre
    uint32_t firstSoldier = 0;  // tick a soldier first existed (0 = never)
};

// One AI alone on a random map for `minutes` (no rival: the economy and
// build plan only).
Plan playAlone(int level, int style, int minutes) {
    World w = worldOn("random:basin:9", 9);
    AiConfig cfg;
    cfg.level = level;
    cfg.style = style;
    BasicAi a(1, 9, cfg);
    Plan p;
    const GameData& D = w.data();
    for (int i = 0; i < minutes * 60 * TICKS_PER_SEC; ++i) {
        for (auto& c : a.think(w)) w.submit(c);
        w.step();
        if (!p.firstSoldier)
            for (auto& e : w.entities())
                if (e.owner == 1 && D.kinds[e.kind].isUnit() && D.kinds[e.kind].carry == 0)
                    p.firstSoldier = w.tick();
    }
    Vec2 home{0, 0};
    for (auto& e : w.entities())
        if (e.owner == 1 && D.kinds[e.kind].isBuilding() && !D.kinds[e.kind].trains.empty() &&
            D.kinds[D.kinds[e.kind].trains[0]].carry > 0)
            home = e.pos;
    const int64_t mx = w.grid().w * TILE_SUB / 2 - home.x, my = w.grid().h * TILE_SUB / 2 - home.y;
    const int64_t len = isqrt32(mx * mx + my * my);
    for (auto& e : w.entities()) {
        if (e.owner != 1) continue;
        const KindDef& k = D.kinds[e.kind];
        if (k.isBuilding() && k.trains.empty() && k.popProvided > 0 && len > 0 &&
            ((e.pos.x - home.x) * mx + (e.pos.y - home.y) * my) / len >= 5 * TILE_SUB)
            ++p.forward;
        if (k.isUnit()) (k.carry > 0 ? p.workers : p.soldiers)++;
        else if (k.isBuilding() && k.trains.empty() && k.popProvided > 0) ++p.shelters;
        else if (k.isBuilding() && !k.trains.empty() && D.kinds[k.trains[0]].carry == 0) ++p.trainers;
    }
    return p;
}

std::string str(const Plan& p) {
    return "wk=" + std::to_string(p.workers) + " shelters=" + std::to_string(p.shelters) +
           " forward=" + std::to_string(p.forward) + " trainers=" + std::to_string(p.trainers) + " soldiers=" + std::to_string(p.soldiers) +
           " first=" + std::to_string(p.firstSoldier);
}

}  // namespace

TEST(ai_style_pick_and_resolve) {  // SRS-AI-008
    CHECK(aiStyleFromText("rusher") == AI_STYLE_RUSHER);
    CHECK(aiStyleFromText("turtle") == AI_STYLE_TURTLE);
    CHECK(aiStyleFromText("2") == AI_STYLE_BOOMER);
    CHECK(aiStyleFromText("plain") == AI_STYLE_PLAIN);
    CHECK(aiStyleFromText("auto") == -1 && aiStyleFromText("") == -1);
    CHECK(aiStyleFromText("dancer") == -2);
    for (int s = 1; s < AI_STYLE_COUNT; ++s) {
        const AiStyleInfo& i = aiStyleInfo(s);
        CHECK(std::string(i.name).size() > 3 && std::string(i.text).size() > 20);
        CHECK(aiStyleFromText(i.id) == s);
    }
    // The seed's pick: the same every time, never plain, and every style
    // comes up over a few seeds, for each player.
    for (int p = 2; p <= 4; ++p) {
        int seen[AI_STYLE_COUNT] = {};
        for (uint64_t seed = 1; seed <= 60; ++seed) {
            const int s = pickAiStyle(seed, p);
            CHECK(s >= 1 && s <= 3 && s == pickAiStyle(seed, p));
            ++seen[s];
        }
        CHECK_MSG(seen[1] >= 8 && seen[2] >= 8 && seen[3] >= 8,
                  std::to_string(seen[1]) + " " + std::to_string(seen[2]) + " " +
                      std::to_string(seen[3]));
    }
    // Skirmish map: easy and hard pick from the seed; a forced style wins;
    // normal never has one.
    World w = worldOn("random:basin:9", 33);
    CHECK(resolveAiStyle(w, 2, 3, 33) == pickAiStyle(33, 2));
    CHECK(resolveAiStyle(w, 2, 1, 33) == pickAiStyle(33, 2));
    CHECK(resolveAiStyle(w, 2, 3, 33, AI_STYLE_TURTLE) == AI_STYLE_TURTLE);
    CHECK(resolveAiStyle(w, 2, 3, 33, AI_STYLE_PLAIN) == AI_STYLE_PLAIN);
    CHECK(resolveAiStyle(w, 2, 2, 33) == AI_STYLE_PLAIN);
    CHECK(resolveAiStyle(w, 2, 2, 33, AI_STYLE_RUSHER) == AI_STYLE_PLAIN);
    // Missions keep their AI unless the map opts in.
    for (int n = 1; n <= 10; ++n) {
        World m = worldOn(std::string(RTS_SOURCE_DIR) + "/maps/campaign_" + std::to_string(n) + ".txt", 5);
        for (int p = 2; p <= m.numPlayers(); ++p)
            CHECK_MSG(resolveAiStyle(m, p, m.aiLevel(p), 5) == AI_STYLE_PLAIN, "campaign " + std::to_string(n));
    }
    MapDef md;
    std::string err;
    REQUIRE(skirmishWith("title A test\nplayer 2 style turtle", md, err));
    World t = t::makeWorld(md, 5);
    CHECK(t.hasScenario() && t.aiStyleName(2) == "turtle");
    CHECK(resolveAiStyle(t, 2, 3, 5) == AI_STYLE_TURTLE);
    CHECK(resolveAiStyle(t, 2, 3, 5, AI_STYLE_BOOMER) == AI_STYLE_BOOMER);
    CHECK(resolveAiStyle(t, 2, 2, 5) == AI_STYLE_PLAIN);
    CHECK(!skirmishWith("player 2 style dancer", md, err));
    CHECK_MSG(err.find("style must be") != std::string::npos, err);
    CHECK(!skirmishWith("player 1 style rusher", md, err));
}

TEST(ai_style_normal_is_untouched) {  // SRS-AI-008, AI-007: normal is frozen
    // A style given to a normal AI is dropped: the same commands, tick for
    // tick, as a normal AI without one.
    World a = worldOn(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", 12345);
    World b = worldOn(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", 12345);
    AiConfig cfg;
    cfg.style = AI_STYLE_TURTLE;
    BasicAi a1(1, 12345), a2(2, 12345), b1(1, 12345, cfg), b2(2, 12345, cfg);
    CHECK(b1.style() == AI_STYLE_PLAIN && b2.style() == AI_STYLE_PLAIN);
    for (int i = 0; i < 3 * 60 * TICKS_PER_SEC; ++i) {
        for (auto& c : a1.think(a)) a.submit(c);
        for (auto& c : a2.think(a)) a.submit(c);
        for (auto& c : b1.think(b)) b.submit(c);
        for (auto& c : b2.think(b)) b.submit(c);
        a.step();
        b.step();
    }
    CHECK(a.hash() == b.hash());
}

TEST(ai_styles_play_their_plans) {  // SRS-AI-008
    for (int level : {1, 3}) {
        const Plan plain = playAlone(level, AI_STYLE_PLAIN, 8);
        const Plan rush = playAlone(level, AI_STYLE_RUSHER, 8);
        const Plan boom = playAlone(level, AI_STYLE_BOOMER, 8);
        const Plan turtle = playAlone(level, AI_STYLE_TURTLE, 8);
        const std::string all = "level " + std::to_string(level) + ": plain " + str(plain) +
                                " | rusher " + str(rush) + " | boomer " + str(boom) +
                                " | turtle " + str(turtle);
        // Rusher: soldiers first, on a small economy. Boomer: the most
        // workers. Turtle: a line of lean-tos out toward the enemy.
        CHECK_MSG(rush.firstSoldier > 0 && rush.firstSoldier < boom.firstSoldier, all);
        CHECK_MSG(rush.firstSoldier <= plain.firstSoldier, all);
        CHECK_MSG(boom.workers > plain.workers && boom.workers > rush.workers, all);
        CHECK_MSG(rush.workers <= plain.workers, all);
        CHECK_MSG(turtle.forward >= (level == 3 ? 5 : 1) && turtle.forward > plain.forward, all);
    }
}

TEST(mop_up_concedes_a_lost_match_only_when_asked) {
    // Option (c): a beaten AI (no hall, no soldiers, nothing to train
    // one with) concedes when its mop-up is on, so a won match ends.
    // Off (the default, and normal's frozen play) it waits as before.
    for (int on = 0; on <= 1; ++on) {
        World w = t::makeWorld(t::mapFromRows(std::vector<std::string>(20, std::string(30, '.')), 2));
        w.spawnForSetup(t::kind("hq"), 1, 3, 3);
        w.spawnForSetup(t::kind("shelter"), 2, 24, 15);
        w.spawnForSetup(t::kind("worker"), 2, 22, 15);
        AiConfig cfg;
        cfg.level = 2;
        cfg.mopUp = on != 0;
        BasicAi ai(2, 1, cfg);
        std::string said;  // round 6 (Bill): the concede is told
        bool tagged = false;
        for (int i = 0; i < 60 * TICKS_PER_SEC && w.winner() < 0; ++i) {
            for (auto& c : ai.think(w)) w.submit(c);
            w.step();
            for (auto& l : w.story()) {
                if (l.type == StoryType::Message) said += l.text;
                if (l.type == StoryType::Conceded && l.id == "2") tagged = true;
            }
        }
        CHECK_MSG((w.winner() == 1) == (on != 0),
                  std::string(on ? "on" : "off") + ": winner " + std::to_string(w.winner()));
        // Listed, tagged and told (the AI's concede was seen nowhere).
        CHECK(w.concededText() == (on ? " conceded=2" : ""));
        CHECK(tagged == (on != 0));
        CHECK_MSG((said.find("concede: with their hall gone they cannot rebuild.") !=
                   std::string::npos) == (on != 0),
                  said);
    }
}
