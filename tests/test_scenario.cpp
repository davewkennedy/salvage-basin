// Scenario triggers (SRS-TRG-001..010, rts/scenario.h).
#include <algorithm>

#include "rts/scenario.h"
#include "test.h"

using namespace rts;

namespace {

bool has(const std::string& s, const std::string& sub) { return s.find(sub) != std::string::npos; }

// A 32 x 32 open map with player 1 (HQ at 2,2, a worker at 6,2) and
// player 2 (HQ at 27,27), plus the given scenario lines.
std::string mapText(const std::string& scenario, const std::string& extra = "") {
    std::string s = "map 1\nsize 32 32\nrows\n";
    for (int y = 0; y < 32; ++y) s += std::string(32, '.') + "\n";
    s += "end\nplayer 1 stock 100 100 0 0\nplayer 2 stock 100 100 0 0 ai none\n";
    s += "entity hq 1 2 2\nentity worker 1 6 2\nentity hq 2 27 27\n" + extra;
    return s + scenario;
}

World load(const std::string& scenario, const std::string& extra = "") {
    MapDef m;
    std::string err;
    if (!MapDef::parse(mapText(scenario, extra), "t.txt", m, err)) {
        std::printf("parse: %s\n", err.c_str());
        std::exit(2);
    }
    World w;
    if (!World::create(t::data(), m, 1, w, err)) {
        std::printf("create: %s\n", err.c_str());
        std::exit(2);
    }
    return w;
}

// Steps until a story line of the type appears; returns its tick or -1.
int stepUntil(World& w, StoryType type, const std::string& text, int maxTicks,
              StoryLine* got = nullptr) {
    for (int i = 0; i < maxTicks; ++i) {
        uint32_t t = w.tick();
        w.step();
        for (auto& l : w.story())
            if (l.type == type && (text.empty() || l.text == text)) {
                if (got) *got = l;
                return int(t);
            }
    }
    return -1;
}

const Entity* firstOf(const World& w, int owner, const char* kind) {
    for (auto& e : w.entities())
        if (e.alive && e.owner == owner && e.kind == t::kind(kind)) return &e;
    return nullptr;
}

void move(World& w, EntityId id, int x, int y) {
    Command c;
    c.tick = w.tick();
    c.player = 1;
    c.type = CmdType::Move;
    c.units = {id};
    c.x = x;
    c.y = y;
    w.submit(c);
}

}  // namespace

TEST(scenario_parses_every_line) {  // SRS-TRG-001
    std::string sc =
        "title First steps\n"
        "victory none\n"
        "trigger a every 5\n"
        "when time >= 3\n"
        "when units 1 worker >= 1\n"
        "when buildings 1 hq == 1\n"
        "when area 1 any 0 0 10 10\n"
        "when stock 1 res_a >= 50\n"
        "when lost 2 army < 3\n"
        "trigger b\n"
        "when fired a 2\n"
        "do message Hello, #1 salvager: well done!\n"
        "do objective gather Bring back 100 water\n"
        "do complete gather\n"
        "do fail gather\n"
        "do spawn melee_a 2 20 20 3\n"
        "do reveal 1 10 10 20 20 5\n"
        "do give 1 2 50\n"
        "do send 2 5 5\n"
        "do mark flag 12 12 Walk here\n"
        "do unmark flag\n"
        "do win 1\n"
        "do lose 2\n";
    MapDef m;
    std::string err;
    REQUIRE(MapDef::parse(mapText(sc), "t.txt", m, err));
    CHECK(m.scenario.present && m.scenario.title == "First steps" && !m.scenario.standardVictory);
    REQUIRE(m.scenario.triggers.size() == 2);
    CHECK(m.scenario.triggers[0].everyTicks == 5 * TICKS_PER_SEC);
    CHECK(m.scenario.triggers[0].when.size() == 6);
    CHECK(m.scenario.triggers[1].acts.size() == 12);
    CHECK(m.scenario.triggers[1].acts[0].text == "Hello, #1 salvager: well done!");
    CHECK(m.scenario.triggers[1].acts[1].id == "gather" &&
          m.scenario.triggers[1].acts[1].text == "Bring back 100 water");
    CHECK(m.players[1].ai == 0 && m.players[0].ai == 2);
    World w;
    CHECK_MSG(World::create(t::data(), m, 1, w, err), err);
}

TEST(scenario_bad_lines_name_the_line) {  // SRS-TRG-002
    struct Bad {
        const char* text;
        const char* want;
    } bad[] = {
        {"when time >= 3\n", "'when' before any 'trigger'"},
        {"trigger a\nwhen time about 3\n", "when time"},
        {"trigger a\nwhen weather 3\n", "unknown condition 'weather'"},
        {"trigger a\ndo dance\n", "unknown action 'dance'"},
        {"trigger a\ntrigger a\n", "duplicate trigger id"},
        {"trigger a\ndo spawn melee_a 2 20\n", "do spawn"},
        {"victory sometimes\n", "victory"},
    };
    for (auto& b : bad) {
        MapDef m;
        std::string err;
        CHECK_MSG(!MapDef::parse(mapText(b.text), "t.txt", m, err), b.text);
        CHECK_MSG(has(err, "t.txt:") && has(err, b.want), err);
    }
    // Kinds and players are checked when the world is made.
    for (const char* text : {"trigger a\nwhen units 1 dragon >= 1\n", "trigger a\ndo win 5\n",
                             "trigger a\nwhen fired nope\n", "trigger a\ndo spawn node_a 1 5 5\n"}) {
        MapDef m;
        std::string err;
        REQUIRE(MapDef::parse(mapText(text), "t.txt", m, err));
        World w;
        CHECK_MSG(!World::create(t::data(), m, 1, w, err) && has(err, "trigger 'a'"), err);
    }
}

TEST(scenario_time_message_and_title) {  // SRS-TRG-003
    World w = load("title Lesson\ntrigger hi\nwhen time >= 2\ndo message Two seconds in\n");
    StoryLine l;
    CHECK(stepUntil(w, StoryType::Title, "", 1, &l) == 0 && l.text == "Lesson");
    int at = stepUntil(w, StoryType::Message, "Two seconds in", 100);
    CHECK_MSG(at == 2 * TICKS_PER_SEC, std::to_string(at));
    // Fires once.
    CHECK(stepUntil(w, StoryType::Message, "", 200) < 0);
}

TEST(scenario_area_objective_and_markers) {  // SRS-TRG-004
    World w = load(
        "trigger start\n"
        "do objective walk Walk to the flag\n"
        "do mark flag 14 3 Walk here\n"
        "trigger there\n"
        "when area 1 worker 13 2 15 4\n"
        "do complete walk\n"
        "do unmark flag\n");
    w.step();
    REQUIRE(w.objectives().size() == 1 && w.objectives()[0].state == 0);
    REQUIRE(w.marks().size() == 1 && w.marks()[0].x == 14);
    const Entity* wk = firstOf(w, 1, "worker");
    REQUIRE(wk);
    move(w, wk->id, 14, 3);
    StoryLine l;
    int at = stepUntil(w, StoryType::Objective, "", 400, &l);
    CHECK(at > 0 && l.id == "walk" && l.state == 1);
    CHECK(w.objectives()[0].state == 1 && w.marks().empty());
}

TEST(scenario_units_buildings_stock_give) {  // SRS-TRG-005
    World w = load(
        "trigger rich\n"
        "when stock 1 res_a >= 150\n"
        "when units 1 worker >= 1\n"
        "when buildings 1 hq == 1\n"
        "do message rich\n"
        "trigger gift\n"
        "when time >= 1\n"
        "do give 1 res_a 60\n");
    // Triggers run in file order: "rich" sees the gift one tick later.
    CHECK(stepUntil(w, StoryType::Message, "rich", 100) == TICKS_PER_SEC + 1);
    CHECK(w.player(1).stock[0] == 160);
    // A foundation is not a finished building.
    World f = load("trigger dep\nwhen buildings 1 depot >= 1\ndo message depot\n");
    Command c;
    c.tick = f.tick();
    c.player = 1;
    c.type = CmdType::Build;
    c.units = {firstOf(f, 1, "worker")->id};
    c.x = 8;
    c.y = 6;
    c.kind = t::kind("depot");
    f.submit(c);
    for (int i = 0; i < 40; ++i) f.step();
    bool foundation = false;
    for (auto& e : f.entities()) foundation |= e.kind == t::kind("depot") && !e.built;
    CHECK(foundation);
    int at = stepUntil(f, StoryType::Message, "depot", 2000);
    CHECK(at > 40);
}

TEST(scenario_spawn_send_and_lost) {  // SRS-TRG-006
    World w = load(
        "trigger wave\n"
        "when time >= 1\n"
        "do spawn melee_a 2 20 20 4\n"
        "do send 2 4 4\n"
        "trigger dead\n"
        "when lost 1 any >= 1\n"
        "do message ouch\n");
    for (int i = 0; i < TICKS_PER_SEC + 1; ++i) w.step();
    int n = 0;
    std::vector<std::pair<int, int>> tiles;
    for (auto& e : w.entities())
        if (e.owner == 2 && e.kind == t::kind("melee_a")) {
            ++n;
            CHECK(e.order.type == OrderType::Move);
            tiles.push_back({e.tx, e.ty});
        }
    CHECK(n == 4);
    for (size_t i = 0; i < tiles.size(); ++i)
        for (size_t j = i + 1; j < tiles.size(); ++j) CHECK(tiles[i] != tiles[j]);
    // The raiders reach the base and kill the worker.
    CHECK(stepUntil(w, StoryType::Message, "ouch", 120 * TICKS_PER_SEC) > 0);
    CHECK(w.lost(1, t::kind("worker")) >= 1);
}

TEST(scenario_reveal_lasts_its_time) {  // SRS-TRG-007
    World w = load("trigger r\nwhen time >= 1\ndo reveal 1 20 20 24 24 2\n");
    CHECK(!w.explored(1, 22, 22));
    for (int i = 0; i < TICKS_PER_SEC + 1; ++i) w.step();
    CHECK(w.visible(1, 22, 22) && w.visible(1, 24, 24) && !w.visible(1, 25, 25));
    for (int i = 0; i < 2 * TICKS_PER_SEC; ++i) w.step();
    CHECK(!w.visible(1, 22, 22) && w.explored(1, 22, 22));
}

TEST(scenario_win_lose_and_victory_none) {  // SRS-TRG-008
    World w = load("trigger w\nwhen time >= 1\ndo win 1\n");
    for (int i = 0; i < TICKS_PER_SEC + 2 && w.winner() < 0; ++i) w.step();
    CHECK(w.winner() == 1);
    World l = load("trigger l\nwhen time >= 1\ndo lose 1\n");
    for (int i = 0; i < TICKS_PER_SEC + 2 && l.winner() < 0; ++i) l.step();
    CHECK(l.winner() == 2);
    // victory none: player 2 with nothing left is not beaten by that.
    World n = load("victory none\n", "");
    std::string text = mapText("victory none\n");
    text.replace(text.find("entity hq 2 27 27\n"), 18, "");
    MapDef m;
    std::string err;
    REQUIRE(MapDef::parse(text, "t.txt", m, err));
    World e;
    REQUIRE(World::create(t::data(), m, 1, e, err));
    for (int i = 0; i < 40; ++i) e.step();
    CHECK(e.winner() < 0 && !e.player(2).defeated);
    // ...while a standard map ends.
    text = mapText("");
    text.replace(text.find("entity hq 2 27 27\n"), 18, "");
    REQUIRE(MapDef::parse(text, "t.txt", m, err));
    REQUIRE(World::create(t::data(), m, 1, e, err));
    e.step();
    CHECK(e.winner() == 1);
}

TEST(scenario_fired_delay_and_repeat) {  // SRS-TRG-009
    World w = load(
        "trigger a\nwhen time >= 1\n"
        "trigger b\nwhen fired a 3\ndo message b\n"
        "trigger tick every 2\nwhen fired a\ndo message tock\n");
    CHECK(stepUntil(w, StoryType::Message, "b", 200) == 4 * TICKS_PER_SEC);
    // "tock" fired at 1 s, then every 2 s: 3 s, 5 s ...
    World r = load(
        "trigger a\nwhen time >= 1\n"
        "trigger tick every 2\nwhen fired a\ndo message tock\n");
    std::vector<int> at;
    for (int i = 0; i < 6 * TICKS_PER_SEC; ++i) {
        r.step();
        for (auto& l : r.story())
            if (l.text == "tock") at.push_back(int(r.tick()) - 1);
    }
    CHECK(at.size() == 3 && at[0] == TICKS_PER_SEC && at[1] == 3 * TICKS_PER_SEC &&
          at[2] == 5 * TICKS_PER_SEC);
}

TEST(scenario_deterministic_and_snapshot) {  // SRS-TRG-010
    std::string sc =
        "trigger wave every 6\nwhen time >= 2\ndo spawn melee_a 2 25 25 2\ndo send 2 4 4\n"
        "trigger peek\nwhen lost 2 army >= 1\ndo reveal 1 0 0 31 31 3\n";
    World a = load(sc), b = load(sc);
    for (int i = 0; i < 300; ++i) {
        a.step();
        b.step();
    }
    CHECK(a.hash() == b.hash());
    World c = a;  // snapshot
    for (int i = 0; i < 900; ++i) {
        a.step();
        c.step();
    }
    CHECK(a.hash() == c.hash());
    // Trigger state is in the hash: the same world without the wave
    // differs.
    World d = load("trigger peek\nwhen lost 2 army >= 1\ndo reveal 1 0 0 31 31 3\n");
    for (int i = 0; i < 300; ++i) d.step();
    CHECK(d.hash() != b.hash());
}

TEST(scenario_match_flags) {  // SRS-CMP-003: carry-over by match flags
    const char* text =
        "trigger vet\nwhen flag won_campaign_1\ndo give 1 0 100\n"
        "trigger fresh\nwhen flag !won_campaign_1\ndo give 1 1 100\n";
    for (int withFlag = 0; withFlag < 2; ++withFlag) {
        MapDef m;
        std::string perr;
        REQUIRE(MapDef::parse(mapText(text), "t.txt", m, perr));
        if (withFlag) m.scenario.flags = {"won_tutorial_1", "won_campaign_1"};
        World w;
        std::string err;
        REQUIRE(World::create(t::data(), m, 1, w, err));
        int32_t a0 = w.player(1).stock[0], b0 = w.player(1).stock[1];
        w.step();
        CHECK(w.player(1).stock[0] - a0 == (withFlag ? 100 : 0));
        CHECK(w.player(1).stock[1] - b0 == (withFlag ? 0 : 100));
    }
    ScenarioDef sc;
    std::string err;
    bool known;
    sc.triggers.push_back({});
    CHECK(!parseScenarioLine({"when", "flag"}, "when flag", 1, sc, err, known));
    CHECK(!parseScenarioLine({"when", "flag", "!"}, "when flag !", 1, sc, err, known));
}

TEST(scenario_leash) {  // mission 1: the Rust Gate does not chase home
    ScenarioDef sc;
    std::string err;
    bool known = false;
    CHECK(parseScenarioLine({"leash", "2", "22", "0", "63", "31"}, "leash 2 22 0 63 31", 1, sc, err,
                            known));
    CHECK(sc.leashes.size() == 1 && sc.leashes[0].player == 2 && sc.leashes[0].x1 == 63 &&
          sc.leashes[0].y1 == 31);
    CHECK(!parseScenarioLine({"leash", "2", "9", "0", "3", "31"}, "leash 2 9 0 3 31", 2, sc, err, known));
    CHECK(!parseScenarioLine({"leash", "0", "0", "0", "3", "3"}, "leash 0 0 0 3 3", 3, sc, err, known));
    CHECK(!parseScenarioLine({"leash", "2", "x", "0", "3", "3"}, "leash 2 x 0 3 3", 4, sc, err, known));
    CHECK(!parseScenarioLine({"leash", "2"}, "leash 2", 5, sc, err, known));
    World w = load("leash 2 1 1 4 4\n");
    CHECK(w.leash(2) && w.leash(2)->x1 == 4 && !w.leash(1));
}

// "when fired !<id> <s>": not in the last s seconds (or never). Mission
// 1 pauses its raids this way after the player loses an army.
TEST(scenario_not_fired_lately) {
    World w = load(
        "trigger a\nwhen time >= 2\n"
        "trigger quiet every 1\nwhen fired !a 3\ndo message q\n");
    std::vector<int> at;
    for (int i = 0; i < 7 * TICKS_PER_SEC; ++i) {
        w.step();
        for (auto& l : w.story())
            if (l.text == "q") at.push_back((int(w.tick()) - 1) / TICKS_PER_SEC);
    }
    CHECK(at == std::vector<int>({0, 1, 5, 6}));
}

// "trigger <id> hold <s>": the conditions must hold that long without a
// break (mission 1's "stranded" loss waits 30 s, so a worker in
// training still saves the match).
TEST(scenario_hold) {
    World w = load(
        "trigger g1\nwhen time >= 1\ndo give 1 res_a 1000\n"
        "trigger t1\nwhen time >= 2\ndo give 1 res_a -1000\n"
        "trigger g2\nwhen time >= 4\ndo give 1 res_a 1000\n"
        "trigger h hold 2\nwhen stock 1 res_a >= 1000\ndo message held\n");
    CHECK(stepUntil(w, StoryType::Message, "held", 10 * TICKS_PER_SEC) == 6 * TICKS_PER_SEC);
    ScenarioDef sc;
    std::string err;
    bool known = false;
    CHECK(parseScenarioLine({"trigger", "x", "every", "5", "hold", "3"}, "", 1, sc, err, known));
    CHECK(sc.triggers.back().everyTicks == 5 * TICKS_PER_SEC &&
          sc.triggers.back().holdTicks == 3 * TICKS_PER_SEC);
    CHECK(!parseScenarioLine({"trigger", "y", "hold", "0"}, "", 2, sc, err, known));
    CHECK(!parseScenarioLine({"trigger", "z", "hold", "3", "hold", "4"}, "", 3, sc, err, known));
    CHECK(!parseScenarioLine({"trigger", "v", "wait", "3"}, "", 4, sc, err, known));
    sc.triggers.push_back({});
    CHECK(!parseScenarioLine({"when", "fired", "!"}, "", 5, sc, err, known));
}

// Mission 4's caravan: "do send <p> <x> <y> worker" walks the workers
// (not the army), "do stop <p> worker" halts them, a repeated send does
// not restart a walk already under way, and "when fired !<id>" alone
// means never fired.
TEST(scenario_send_what_stop_and_never_fired) {
    World w = load(
        "trigger go\nwhen time >= 1\ndo send 1 20 2 worker\n"
        "trigger again every 1\nwhen fired go 1\nwhen fired !halt\ndo send 1 20 2 worker\n"
        "trigger halt\nwhen time >= 4\ndo stop 1 worker\n"
        "trigger never every 1\nwhen fired !halt\ndo message n\n",
        "entity melee_a 1 4 6\n");
    int nevers = 0;
    uint32_t path = 0;
    for (int i = 0; i < 6 * TICKS_PER_SEC; ++i) {
        w.step();
        for (auto& l : w.story()) nevers += l.text == "n";
        const Entity* wk = firstOf(w, 1, "worker");
        if (w.tick() == 2 * TICKS_PER_SEC + 1) {
            CHECK(wk->order.type == OrderType::Move && wk->order.x == 20);
            CHECK(firstOf(w, 1, "melee_a")->order.type == OrderType::Idle);
            path = uint32_t(wk->pos.x);
        }
        // Still walking (not restarted) after the second send.
        if (w.tick() == 3 * TICKS_PER_SEC + 1) CHECK(uint32_t(wk->pos.x) > path);
    }
    CHECK(firstOf(w, 1, "worker")->order.type == OrderType::Idle);
    CHECK(nevers == 4);  // seconds 0..3, then halt has fired
    ScenarioDef sc;
    std::string err;
    bool known = false;
    sc.triggers.push_back({});
    CHECK(parseScenarioLine({"do", "stop", "2"}, "do stop 2", 1, sc, err, known));
    CHECK(sc.triggers.back().acts.back().kind == "army");
    CHECK(!parseScenarioLine({"do", "stop"}, "do stop", 2, sc, err, known));
    CHECK(!parseScenarioLine({"do", "send", "1", "2", "3", "x", "y"}, "", 3, sc, err, known));
    MapDef m;
    World bad;
    CHECK(!MapDef::parse(mapText("trigger s\ndo send 1 2 2 nothing\n"), "t.txt", m, err) ||
          !World::create(t::data(), m, 1, bad, err));
}

// Bill, playtest 4: at night raiders flicker in and out of sight, and
// the caravan halted four times in 12 s, each a new message and a new
// countdown. Now "go" waits for 4 s clear ("hold 4"), a halt within 30 s
// (10 s until round 5) of the last "go" takes up the old countdown silently, and "when convoy
// due" says when that countdown is up.
TEST(scenario_convoy_halt_flicker) {
    World w = load(
        "convoy 1 worker\n"
        "trigger halt every 1\nwhen stock 2 0 >= 90000\ndo halt 1 worker 30 raiders near\n"
        "trigger go every 1 hold 4\nwhen stock 2 0 < 90000\nwhen time >= 1\ndo go 1 20 2 worker\n"
        "trigger due\nwhen convoy due\ndo message due now\n"
        "trigger on1\nwhen time >= 1\ndo give 2 0 90000\n"
        "trigger off1\nwhen time >= 2\ndo give 2 0 -90000\n"
        "trigger on2\nwhen time >= 7\ndo give 2 0 90000\n"
        "trigger off2\nwhen time >= 8\ndo give 2 0 -90000\n"
        "trigger on3\nwhen time >= 45\ndo give 2 0 90000\n",
        "entity worker 1 7 2\n");
    std::vector<std::string> convoy, msgs;
    for (int i = 0; i < 77 * TICKS_PER_SEC; ++i) {
        w.step();
        for (auto& l : w.story()) {
            if (l.type == StoryType::Convoy && l.text.rfind("halted", 0) == 0) convoy.push_back(l.text);
            if (l.type == StoryType::Message) msgs.push_back(l.text);
        }
    }
    REQUIRE(convoy.size() == 3);
    // 1 s (a tick after the give): halt; 7 s (1 s after the go at 6 s):
    // the same countdown.
    CHECK_MSG(has(convoy[0], "since=21 press=621"), convoy[0]);
    CHECK_MSG(has(convoy[1], "since=21 press=621"), convoy[1]);
    // 45 s, 33 s after the go at 12 s (past the 30 s window of round 5;
    // it was 10 s): a new halt and countdown.
    CHECK_MSG(has(convoy[2], "since=901 press=1501"), convoy[2]);
    int told = 0, due = 0;
    for (auto& m : msgs) told += has(m, "They press on in 30 s"), due += m == "due now";
    CHECK_MSG(told == 2, std::to_string(told) + " halt messages");
    CHECK(due == 1 && w.convoyStateText().rfind("halted", 0) == 0);
}

// Mission 4 after Bill's playtest 3: "convoy" names the bearers (ids
// said at the start and when one dies), "do halt" stops them once and
// says why at once (a player's order given while halted stands), "do
// go" walks only idle members on, "when seen" ignores units in the fog,
// and "night" + "dawn" tell the view when the night ends.
TEST(scenario_convoy_halt_go_seen_dawn) {
    World w = load(
        "night\ndawn 300\nconvoy 1 worker\n"
        "trigger halt every 1\nwhen time >= 1\nwhen fired !free\n"
        "do halt 1 worker 30 raiders near the well\n"
        "trigger free\nwhen time >= 6\n"
        "trigger go every 1\nwhen fired free\ndo go 1 20 2 worker\n",
        "entity worker 1 7 2\n");
    std::vector<std::string> night, convoy, msgs;
    const Entity* a = firstOf(w, 1, "worker");
    const EntityId aId = a->id;
    move(w, aId, 6, 12);
    bool ordered = false;
    for (int i = 0; i < 9 * TICKS_PER_SEC; ++i) {
        // While halted, the player sends one bearer south: it goes.
        if (w.tick() == 3 * TICKS_PER_SEC) {
            for (auto& e : w.entities())
                if (e.alive && e.owner == 1 && e.kind == t::kind("worker") && e.id != aId) {
                    move(w, e.id, 7, 14);
                    ordered = true;
                    break;
                }
        }
        w.step();
        for (auto& l : w.story()) {
            if (l.type == StoryType::Night) night.push_back(l.text);
            if (l.type == StoryType::Convoy) convoy.push_back(l.text);
            if (l.type == StoryType::Message) msgs.push_back(l.text);
        }
        if (w.tick() == 4 * TICKS_PER_SEC) {
            int walking = 0;
            for (auto& e : w.entities())
                walking += e.alive && e.owner == 1 && e.kind == t::kind("worker") &&
                           e.order.type == OrderType::Move;
            CHECK_MSG(walking == 1, std::to_string(walking) + " walking while halted");
        }
    }
    CHECK(ordered);
    CHECK(night.size() == 1 && night[0] == "dawn=6000");
    CHECK(w.dawnTick() == 6000);
    REQUIRE(convoy.size() == 3);
    CHECK(has(convoy[0], "ids ") && std::count(convoy[0].begin(), convoy[0].end(), ',') == 1);
    CHECK(convoy[1] == "halted since=20 press=620 raiders near the well");
    CHECK(convoy[2] == "moving");
    int halts = 0;
    for (auto& m : msgs) halts += has(m, "halt: raiders near the well. They press on in 30 s");
    CHECK(halts == 1);  // said once, at once
    // After "go", the idle bearer walks to 20,2 (the other is under the
    // player's order, or idle again and sent too).
    CHECK(w.find(aId)->order.type == OrderType::Move && w.find(aId)->order.x == 20);
    CHECK(w.convoyStateText() == "moving");
    // "seen": the raider by our HQ is in view, the one by theirs is not.
    World v = load(
        "trigger far\nwhen seen 2 army 22 22 31 31 >= 1\ndo message seen far\n"
        "trigger near\nwhen seen 2 army 0 0 12 12 >= 1\ndo message seen near\n"
        "trigger farArea\nwhen area 2 army 22 22 31 31 >= 1\ndo message area far\n",
        "entity melee_a 2 28 24\nentity melee_a 2 5 5\n");
    std::string said;
    for (int i = 0; i < 2 * TICKS_PER_SEC; ++i) {
        v.step();
        for (auto& l : v.story()) said += l.text + "|";
    }
    CHECK_MSG(has(said, "seen near") && !has(said, "seen far") && has(said, "area far"), said);
    ScenarioDef sc;
    std::string err;
    bool known = false;
    sc.triggers.push_back({});
    CHECK(!parseScenarioLine({"do", "halt", "1", "worker", "30"}, "do halt 1 worker 30", 1, sc, err, known));
    CHECK(!parseScenarioLine({"dawn", "x"}, "dawn x", 2, sc, err, known));
}

// "player <id> name <text>": a clan name for the view (Bill 3-7); not
// hashed, so a name does not change a match.
TEST(map_player_names) {
    World a = load("", "player 2 name Ash Wind  \n");
    World b = load("");
    CHECK(a.playerName(2) == "Ash Wind" && a.playerName(1).empty() && b.playerName(2).empty());
    for (int i = 0; i < 40; ++i) {
        a.step();
        b.step();
    }
    CHECK(a.hash() == b.hash());
    MapDef m;
    std::string err;
    CHECK(!MapDef::parse(mapText("", "player 3 name Nobody\n"), "t.txt", m, err));
}

// "night": sight 3/5 all match (2/5 in a storm), never under 2 tiles.
TEST(scenario_night) {
    World day = load("trigger x\nwhen time >= 1\n"), w = load("night\n");
    const KindDef& r = t::data()->kinds[size_t(t::kind("ranged_a"))];
    const KindDef& wk = t::data()->kinds[size_t(t::kind("worker"))];
    CHECK(!day.night() && day.sightOf(r) == r.sight);
    CHECK(w.night() && w.sightOf(r) == r.sight * 3 / 5 && w.sightOf(wk) == 3);
    ScenarioDef sc;
    std::string err;
    bool known = false;
    CHECK(!parseScenarioLine({"night", "on"}, "night on", 1, sc, err, known));
}

// "ford" and "tide" (mission 6): a warning 20 s ahead, then high water:
// the ford's open tiles turn to water, a unit standing in it is swept
// away (and player 1 told), nobody may build there; at low water the
// tiles open again. "when flooded" follows it; "when gathered" counts
// deliveries.
TEST(scenario_ford_tide_gathered) {
    World w = load(
        "ford f1 14 0 17 31 the Ford\n"
        "tide 30 30 30\n"
        "trigger up\nwhen flooded f1\ndo message up\n"
        "trigger down\nwhen fired up\nwhen flooded !f1\ndo message down\n"
        "trigger got\nwhen gathered 1 res_a >= 10\ndo message got\n",
        "entity node_a 0 8 2\n");
    REQUIRE(w.fordCount() == 1 && !w.fordFlooded(0));
    StoryLine first;
    w.step();
    bool said0 = false;
    for (auto& l : w.story())
        if (l.type == StoryType::Flood) {
            said0 = true;
            first = l;
        }
    CHECK_MSG(said0 && first.text == "f1 0 14 0 17 31 next=600 the Ford", first.text);
    const Entity* wk = firstOf(w, 1, "worker");
    REQUIRE(wk);
    const EntityId id = wk->id;
    move(w, id, 15, 10);
    int warn = stepUntil(w, StoryType::Message, "The river is rising: high water at the fords in 20 s. Get off them!", 600);
    CHECK_MSG(warn == 200, std::to_string(warn));
    const Entity* there = w.find(id);
    REQUIRE(there);
    CHECK_MSG(w.inFord(tileOf(there->pos.x), tileOf(there->pos.y)),
              std::to_string(tileOf(there->pos.x)) + "," + std::to_string(tileOf(there->pos.y)));
    CHECK(w.canPlace(1, t::kind("shelter"), 11, 10) && !w.canPlace(1, t::kind("shelter"), 13, 10));
    StoryLine fl;
    int up = stepUntil(w, StoryType::Flood, "", 600, &fl);
    CHECK_MSG(up == 600 && fl.text == "f1 1 14 0 17 31 next=1200 the Ford", fl.text);
    bool took = false, saidUp = false;
    std::string all;
    for (auto& l : w.story()) {
        took |= l.text == "The flood takes 1 of ours at the Ford.";
        saidUp |= l.text == "up";
        all += l.text + " | ";
    }
    const Entity* gone = w.find(id);
    CHECK_MSG(took && (!gone || !gone->alive) && w.fordFlooded(0), all);
    CHECK(saidUp || stepUntil(w, StoryType::Message, "up", 2) >= 0);
    CHECK(!w.grid().passable(15, 10) && w.grid().passable(13, 10));
    int down = stepUntil(w, StoryType::Message, "down", 700);
    CHECK_MSG(down >= 1200 && down <= 1202 && w.grid().passable(15, 10) && !w.fordFlooded(0),
              std::to_string(down));
    // A worker gathers 10 water: "when gathered" fires; spending keeps it.
    World g = load("trigger got\nwhen gathered 1 res_a >= 10\ndo message got\n", "entity node_a 0 8 2\n");
    const Entity* gw = firstOf(g, 1, "worker");
    REQUIRE(gw);
    Command c;
    c.tick = 0;
    c.player = 1;
    c.type = CmdType::Gather;
    c.units = {gw->id};
    c.target = firstOf(g, 0, "node_a")->id;
    g.submit(c);
    CHECK(stepUntil(g, StoryType::Message, "got", 2000) > 0);
    ScenarioDef sc;
    std::string err;
    bool known = false;
    CHECK(!parseScenarioLine({"tide", "10", "30", "30"}, "tide 10 30 30", 1, sc, err, known));
    CHECK(!parseScenarioLine({"ford", "a", "1", "2", "3"}, "ford a 1 2 3", 1, sc, err, known));
    MapDef m;
    CHECK(MapDef::parse(mapText("tide 30 30 30\n"), "t.txt", m, err));
    World bad;
    CHECK(!World::create(t::data(), m, 1, bad, err) && err.find("ford") != std::string::npos);
    CHECK(MapDef::parse(mapText("ford x 30 0 40 3 off\n"), "t.txt", m, err));
    CHECK(!World::create(t::data(), m, 1, bad, err) && err.find("off the map") != std::string::npos);
}

// "do convert" (mission 7): units of one side in a rectangle change
// sides, idle; whoever attacked them from their new side stops.
// "do flood" / "do drain": a ford with no tide, by trigger.
TEST(scenario_convert_flood_drain) {
    World w = load(
        "ford low 14 0 17 31 the Low Field\n"
        "trigger give\nwhen time >= 2\ndo convert 2 1 18 18 22 22 worker\n"
        "trigger wet\nwhen time >= 3\ndo flood low\n"
        "trigger dry\nwhen time >= 5\ndo drain low\n",
        "entity worker 2 20 20\nentity worker 2 21 20\nentity worker 2 25 20\nentity melee_a 2 20 19\n");
    int n2 = 0;
    for (auto& e : w.entities()) n2 += e.alive && e.owner == 2 && e.kind == t::kind("worker");
    REQUIRE(n2 == 3);
    for (int i = 0; i < 41; ++i) w.step();
    int mine = 0, theirs = 0, soldier = 0;
    for (auto& e : w.entities()) {
        if (!e.alive) continue;
        if (e.kind == t::kind("worker") && tileOf(e.pos.x) >= 18) (e.owner == 1 ? mine : theirs)++;
        if (e.kind == t::kind("melee_a")) soldier = e.owner;
    }
    CHECK_MSG(mine == 2 && theirs == 1 && soldier == 2,
              std::to_string(mine) + " " + std::to_string(theirs) + " " + std::to_string(soldier));
    StoryLine fl;
    CHECK(stepUntil(w, StoryType::Flood, "low 1 14 0 17 31 next=0 the Low Field", 40, &fl) == 60);
    CHECK(w.fordFlooded(0) && !w.grid().passable(15, 5));
    CHECK(stepUntil(w, StoryType::Flood, "low 0 14 0 17 31 next=0 the Low Field", 60) == 100);
    CHECK(!w.fordFlooded(0) && w.grid().passable(15, 5));
    ScenarioDef sc;
    std::string err;
    bool known = false;
    sc.triggers.push_back(TriggerDef{});
    CHECK(!parseScenarioLine({"do", "convert", "2", "1", "0", "0"}, "do convert 2 1 0 0", 1, sc, err, known));
    MapDef m;
    CHECK(MapDef::parse(mapText("trigger x\ndo convert 2 2 0 0 5 5\n"), "t.txt", m, err));
    World bad;
    CHECK(!World::create(t::data(), m, 1, bad, err));
    CHECK(MapDef::parse(mapText("trigger x\ndo flood nope\n"), "t.txt", m, err));
    CHECK(!World::create(t::data(), m, 1, bad, err) && err.find("no ford") != std::string::npos);
}
