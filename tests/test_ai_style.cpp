// AI personalities (SRS-AI-008): rusher, boomer and turtle for easy and
// hard. The win-rate tables are tools/ai_levels.sh ("3/rusher 2"); these
// tests pin the picking rules and that each style plays its own plan.
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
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

// A person's plan against one AI (Bill round 6, CHECK 6-2), as player 1
// on a two-player map. Both plans grow an economy (16 workers, lean-tos
// as needed, a trainer at 5 workers and a second at 10, soldiers in
// turn). Plan HIT is the Builders' plan line: at 5:40 every soldier
// attack-moves on their hall, and from then on every idle soldier
// follows. Plan GUARD is the Raiders' plan line: soldiers stay home and
// fight what comes within 14 tiles of a building; from 8:00, with 12,
// they push as HIT does. The script knows where their hall is (a person
// scouts it).
enum { PLAN_HIT, PLAN_GUARD };
struct Outcome {
    int winner = -1, secs = 0;
    int lost = 0, workersLost = 0, killed = 0;  // units
    int theirArmyAtHit = -1;  // their soldiers when the hit set out
};
Outcome playPlan(const std::string& spec, uint64_t seed, int plan, int style, int minutes) {
    World w = worldOn(spec, seed);
    const GameData& D = w.data();
    AiConfig cfg;
    cfg.level = 3;
    cfg.style = style;
    BasicAi ai(2, seed, cfg);
    uint32_t seq = 0;
    auto cmd = [&](CmdType type, std::vector<EntityId> units, int x, int y, EntityId target,
                   const char* kind) {
        Command c;
        c.tick = w.tick();
        c.player = 1;
        c.seq = seq++;
        c.type = type;
        c.units = std::move(units);
        c.x = x;
        c.y = y;
        c.target = target;
        if (kind) c.kind = t::kind(kind);
        w.submit(c);
    };
    Vec2 hall{0, 0}, theirs{0, 0};
    for (auto& e : w.entities())
        if (e.kind == t::kind("hq")) (e.owner == 1 ? hall : theirs) = e.pos;
    const int hx = tileOf(hall.x), hy = tileOf(hall.y);
    auto spot = [&](const char* kind, int size, int r0, int& ox, int& oy) {
        const uint16_t k = t::kind(kind);
        for (int r = r0; r <= 12; ++r)
            for (int y = hy - r; y <= hy + r; ++y)
                for (int x = hx - r; x <= hx + r; ++x) {
                    if (std::max(std::abs(x - hx), std::abs(y - hy)) != r) continue;
                    bool ok = true;
                    for (int yy = y - 1; yy <= y + size && ok; ++yy)
                        for (int xx = x - 1; xx <= x + size && ok; ++xx)
                            ok = w.grid().passable(xx, yy);
                    if (ok && w.canPlace(1, k, x, y)) {
                        ox = x;
                        oy = y;
                        return true;
                    }
                }
        return false;
    };
    auto nearestNode = [&](const char* kind, Vec2 from) {
        EntityId best = 0;
        int64_t bd = INT64_MAX;
        for (auto& e : w.entities())
            if (e.kind == t::kind(kind) && dist2(e.pos, from) < bd) {
                bd = dist2(e.pos, from);
                best = e.id;
            }
        return best;
    };
    std::vector<EntityId> seen[3], seenWk;
    int lastShelter = -100, trainersOrdered = 0, n = 0;
    bool pushing = false;
    Outcome o;
    for (int i = 0; i < minutes * 60 * TICKS_PER_SEC && w.winner() < 0; ++i) {
        if (i % TICKS_PER_SEC == 0) {
            const int sec = i / TICKS_PER_SEC;
            const Player& me = w.player(1);
            if (std::getenv("RTS_PLAN_DEBUG") && sec % 30 == 0) {
                int c[3][2] = {{0, 0}, {0, 0}, {0, 0}};
                for (auto& e : w.entities())
                    if (e.alive && e.owner >= 1 && e.owner <= 2 && D.kinds[e.kind].isUnit())
                        ++c[e.owner][D.kinds[e.kind].carry > 0 ? 0 : 1];
                const Player& p2 = w.player(2);
                std::printf("      %2d:%02d me wk %d army %d | ai wk %d army %d stock %d/%d/%d/%d\n", sec / 60,
                            sec % 60, c[1][0], c[1][1], c[2][0], c[2][1], p2.stock[0], p2.stock[1], p2.stock[2],
                            p2.stock[3]);
            }
            std::vector<EntityId> wk, army, hqs, trainers;
            for (auto& e : w.entities()) {
                if (!e.alive) continue;
                const KindDef& k = D.kinds[e.kind];
                if (k.isUnit() && e.owner >= 1 && e.owner <= 2 &&
                    std::find(seen[e.owner].begin(), seen[e.owner].end(), e.id) == seen[e.owner].end())
                    seen[e.owner].push_back(e.id);
                if (e.owner != 1) continue;
                if (k.isUnit()) (k.carry > 0 ? wk : army).push_back(e.id);
                if (k.isUnit() && k.carry > 0 && std::find(seenWk.begin(), seenWk.end(), e.id) == seenWk.end())
                    seenWk.push_back(e.id);
                else if (e.kind == t::kind("hq")) hqs.push_back(e.id);
                else if (e.kind == t::kind("trainer_a") && e.built) trainers.push_back(e.id);
            }
            if (sec % 4 == 0 && wk.size() < 16 && !hqs.empty() && w.find(hqs[0])->trainQ.empty())
                cmd(CmdType::Train, {}, 0, 0, hqs[0], "worker");
            int x, y;
            if (me.pop + 2 >= me.popCap && me.popCap < 200 && me.stock[1] >= 30 && sec - lastShelter > 20 &&
                wk.size() > 3 && spot("shelter", 2, 3 + n % 3, x, y)) {
                cmd(CmdType::Build, {wk.back()}, x, y, 0, "shelter");
                lastShelter = sec;
                ++n;
            } else if (me.stock[1] >= 150 && int(wk.size()) >= (trainersOrdered ? 10 : 5) &&
                       trainersOrdered < 2 && sec - lastShelter > 20 && spot("trainer_a", 3, 5, x, y)) {
                cmd(CmdType::Build, {wk[0]}, x, y, 0, "trainer_a");
                ++trainersOrdered;
                lastShelter = sec;
            }
            for (auto tr : trainers)
                if (w.find(tr)->trainQ.empty())
                    cmd(CmdType::Train, {}, 0, 0, tr, (sec / 7) % 2 ? "melee_a" : "ranged_a");
            if (sec % 5 == 0) {  // foundations nobody works on, then idle workers
                for (auto& f : w.entities()) {
                    if (!f.alive || f.owner != 1 || f.built || !D.kinds[f.kind].isBuilding()) continue;
                    bool worked = false;
                    for (auto id : wk)
                        worked |= w.find(id)->order.type == OrderType::Construct && w.find(id)->order.target == f.id;
                    if (!worked && !wk.empty()) cmd(CmdType::Build, {wk[0]}, 0, 0, f.id, nullptr);
                }
                for (size_t k = 1; k < wk.size(); ++k)
                    if (w.find(wk[k])->order.type == OrderType::Idle && sec - lastShelter > 1)
                        cmd(CmdType::Gather, {wk[k]}, 0, 0, nearestNode(k % 2 ? "node_b" : "node_a", hall), nullptr);
            }
            if (!pushing && (plan == PLAN_HIT ? sec >= 340 && army.size() >= 5
                                              : sec >= 480 && army.size() >= 12)) {
                pushing = true;
                o.theirArmyAtHit = 0;
                for (auto& e : w.entities())
                    o.theirArmyAtHit += e.alive && e.owner == 2 && D.kinds[e.kind].isUnit() && D.kinds[e.kind].carry == 0;
                cmd(CmdType::AttackMove, army, tileOf(theirs.x), tileOf(theirs.y), 0, nullptr);
            } else if (pushing && sec % 5 == 0) {
                // Every idle soldier goes on: their hall, then their
                // nearest building.
                std::vector<EntityId> idle;
                for (auto id : army)
                    if (w.find(id)->order.type == OrderType::Idle) idle.push_back(id);
                const Entity* t = nullptr;
                for (auto& e : w.entities())
                    if (e.alive && e.owner == 2 && D.kinds[e.kind].isBuilding() &&
                        (!t || dist2(e.pos, hall) < dist2(t->pos, hall)))
                        t = &e;
                for (auto& e : w.entities())
                    if (e.alive && e.owner == 2 && e.kind == t::kind("hq")) t = &e;
                if (!idle.empty() && t) cmd(CmdType::AttackMove, idle, tileOf(t->pos.x), tileOf(t->pos.y), 0, nullptr);
            } else if (!pushing && sec % 2 == 0) {
                // Home guard: the nearest raider within 14 tiles of a building.
                const Entity* r = nullptr;
                const int64_t near = int64_t(14) * TILE_SUB;
                for (auto& e : w.entities()) {
                    if (!e.alive || e.owner != 2 || !D.kinds[e.kind].isUnit()) continue;
                    if (!w.visible(1, tileOf(e.pos.x), tileOf(e.pos.y))) continue;
                    for (auto& b : w.entities())
                        if (b.alive && b.owner == 1 && D.kinds[b.kind].isBuilding() && dist2(b.pos, e.pos) <= near * near &&
                            (!r || dist2(e.pos, hall) < dist2(r->pos, hall))) {
                            r = &e;
                            break;
                        }
                }
                std::vector<EntityId> free;
                for (auto id : army) {
                    const Entity* a = w.find(id);
                    if (a->order.type == OrderType::Idle || (!r && dist2(a->pos, hall) > near * near)) free.push_back(id);
                }
                if (r && !free.empty()) cmd(CmdType::Attack, free, 0, 0, r->id, nullptr);
                else if (!r && !free.empty() && sec % 10 == 0) cmd(CmdType::Move, free, hx + 2, hy + 2, 0, nullptr);
            }
        }
        for (auto& c : ai.think(w)) w.submit(c);
        w.step();
    }
    o.winner = w.winner();
    o.secs = int(w.tick() / TICKS_PER_SEC);
    for (int p = 1; p <= 2; ++p)
        for (auto id : seen[p]) {
            if (w.find(id) && w.find(id)->alive) continue;
            if (p == 1) ++o.lost;
            else ++o.killed;
        }
    for (auto id : seenWk) o.workersLost += !w.find(id) || !w.find(id)->alive;
    return o;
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

// Sweep (not a check): RTS_PLAN_SWEEP=1 prints both plans against each
// hard style on RTS_PLAN_SEEDS seeds (default 3) of four maps.
TEST(ai_plan_sweep) {
    if (!std::getenv("RTS_PLAN_SWEEP")) return;
    const int seeds = std::getenv("RTS_PLAN_SEEDS") ? std::atoi(std::getenv("RTS_PLAN_SEEDS")) : 3;
    for (int plan : {PLAN_HIT, PLAN_GUARD})
        for (int style : {AI_STYLE_RUSHER, AI_STYLE_BOOMER, AI_STYLE_TURTLE}) {
            if (std::getenv("RTS_PLAN_STYLES") && !std::strstr(std::getenv("RTS_PLAN_STYLES"), aiStyleInfo(style).id)) continue;
            int wins = 0, n = 0, early = 0;
            std::string line;
            for (int s = 1; s <= seeds; ++s)
                for (std::string m : {std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt",
                                      "random:basin:" + std::to_string(s), "random:canyon:" + std::to_string(s),
                                      "random:lakes:" + std::to_string(s)}) {
                    Outcome o = playPlan(m, uint64_t(s), plan, style, 30);
                    ++n;
                    wins += o.winner == 1;
                    early += o.winner == 1 && o.secs < 15 * 60;
                    char buf[96];
                    std::snprintf(buf, sizeof buf, " %c%d:%02d(%d/%d,w%d,a%d)", o.winner == 1 ? 'W' : o.winner == 2 ? 'L' : 'D',
                                  o.secs / 60, o.secs % 60, o.lost, o.killed, o.workersLost, o.theirArmyAtHit);
                    line += buf;
                }
            std::printf("    %s v hard %s: won %d of %d (%d before 15:00)\n     %s\n", plan == PLAN_HIT ? "HIT  " : "GUARD",
                        aiStyleInfo(style).id, wins, n, early, line.c_str());
        }
}

TEST(ai_hard_builders_answer_an_early_hit) {  // Bill round 6, CHECK 6-2
    // Plan HIT (5 or more soldiers attack-move on their hall at 5:40,
    // every idle soldier follows) against hard Builders on seed 1 of the
    // four skirmish maps. Before round 6 it won three of the four
    // outright: before 15:00, losing 2-4 units. Now an alarm lifts the
    // lean cap and workers take up tools, so none is won that way.
    std::string out;
    int outright = 0;
    for (std::string m : {std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", std::string("random:basin:1"),
                          std::string("random:canyon:1"), std::string("random:lakes:1")}) {
        const Outcome o = playPlan(m, 1, PLAN_HIT, AI_STYLE_BOOMER, 30);
        const bool clean = o.winner == 1 && o.secs < 15 * 60 && o.lost <= 5;
        outright += clean;
        char buf[80];
        std::snprintf(buf, sizeof buf, " %s %d:%02d lost %d", o.winner == 1 ? "won" : o.winner == 2 ? "lost" : "none",
                      o.secs / 60, o.secs % 60, o.lost);
        out += buf;
    }
    std::printf("    early hit v hard Builders:%s\n", out.c_str());
    CHECK_MSG(outright == 0, out);
}
