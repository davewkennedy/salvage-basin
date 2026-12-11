// The tutorial and campaign missions (maps/tutorial_*.txt,
// maps/campaign_*.txt) load, and a scripted player following the
// objectives wins each one (SRS-TUT-001..004).
#include <functional>

#include "rts/ai.h"
#include "rts/scenario.h"
#include "test.h"

using namespace rts;

namespace {

struct Bot {
    World w;
    uint32_t seq = 0;
    std::vector<std::string> said;  // every message, in order

    explicit Bot(const char* file, std::vector<std::string> flags = {}) {
        MapDef m;
        std::string err;
        bool ok = MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/" + file, m, err);
        m.scenario.flags = std::move(flags);
        if (!ok ||
            !World::create(t::data(), m, 7, w, err)) {
            std::printf("%s: %s\n", file, err.c_str());
            std::exit(2);
        }
    }
    int objective(const std::string& id) const {  // -1 not given yet
        for (auto& o : w.objectives())
            if (o.id == id) return o.state;
        return -1;
    }
    std::vector<EntityId> mine(const char* what) const {
        std::vector<EntityId> v;
        for (auto& e : w.entities()) {
            if (e.owner != 1) continue;
            const KindDef& k = w.data().kinds[e.kind];
            bool ok = std::string(what) == "worker" ? k.isUnit() && k.carry > 0
                      : std::string(what) == "army" ? k.isUnit() && k.carry == 0
                                                    : e.kind == t::kind(what);
            if (ok) v.push_back(e.id);
        }
        return v;
    }
    EntityId nearestNode(const char* kind, EntityId from) const {
        const Entity* f = w.find(from);
        EntityId best = 0;
        int64_t bd = INT64_MAX;
        for (auto& e : w.entities())
            if (e.kind == t::kind(kind) && f) {
                int64_t d = dist2(e.pos, f->pos);
                if (d < bd) {
                    bd = d;
                    best = e.id;
                }
            }
        return best;
    }
    void cmd(CmdType type, std::vector<EntityId> units, int x, int y, EntityId target = 0,
             const char* kind = nullptr) {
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
    }
    // Runs until a winner or the limit; `act` is called once a second.
    int run(int seconds, const std::function<void()>& act) {
        for (int i = 0; i < seconds * TICKS_PER_SEC && w.winner() < 0; ++i) {
            if (i % TICKS_PER_SEC == 0) act();
            w.step();
            for (auto& l : w.story())
                if (l.type == StoryType::Message) said.push_back(l.text);
        }
        return w.winner();
    }
    bool idle(EntityId id) const {
        const Entity* e = w.find(id);
        return e && e->order.type == OrderType::Idle;
    }
};

}  // namespace

TEST(tutorial_1_select_move_scout) {
    Bot b("tutorial_1.txt");
    int phase = 0;
    int win = b.run(400, [&] {
        auto wk = b.mine("worker");
        if (phase == 0) {
            b.cmd(CmdType::Move, {wk[0]}, 19, 13);
            phase = 1;
        } else if (phase == 1 && b.objective("group") == 0) {
            b.cmd(CmdType::Move, wk, 31, 22);
            phase = 2;
        } else if (phase == 2 && b.objective("scout") == 0) {
            b.cmd(CmdType::Move, {wk[0]}, 35, 4);
            phase = 3;
        }
    });
    CHECK_MSG(win == 1, "winner " + std::to_string(win) + " phase " + std::to_string(phase));
    CHECK(b.objective("walk") == 1 && b.objective("group") == 1 && b.objective("scout") == 1);
    CHECK(b.said.size() >= 8);
}

TEST(tutorial_2_gather_and_train) {
    Bot b("tutorial_2.txt");
    int win = b.run(900, [&] {
        auto wk = b.mine("worker");
        auto hq = b.mine("hq");
        bool scrap = b.objective("scrap") == 0;
        for (EntityId id : wk)
            if (b.idle(id))
                b.cmd(CmdType::Gather, {id}, 0, 0, b.nearestNode(scrap ? "node_b" : "node_a", id));
        if (b.objective("train") == 0 && wk.size() < 4 && b.w.find(hq[0])->trainQ.empty())
            b.cmd(CmdType::Train, {}, 0, 0, hq[0], "worker");
        if (scrap && b.w.tick() % 200 == 0)  // move everyone to scrap
            for (EntityId id : wk) b.cmd(CmdType::Gather, {id}, 0, 0, b.nearestNode("node_b", id));
    });
    CHECK_MSG(win == 1, "winner " + std::to_string(win) + " water " +
                            std::to_string(b.objective("water")) + " train " +
                            std::to_string(b.objective("train")) + " scrap " +
                            std::to_string(b.objective("scrap")));
}

TEST(tutorial_3_build_camp) {
    Bot b("tutorial_3.txt");
    bool shelter = false, depot = false, trainer = false;
    int win = b.run(900, [&] {
        auto wk = b.mine("worker");
        if (!shelter) {
            b.cmd(CmdType::Build, {wk[0], wk[1]}, 9, 16, 0, "shelter");
            shelter = true;
        } else if (!depot && b.objective("depot") == 0) {
            b.cmd(CmdType::Build, {wk[0], wk[1], wk[2]}, 25, 12, 0, "depot");
            depot = true;
        } else if (!trainer && b.objective("muster") == 0) {
            b.cmd(CmdType::Build, wk, 10, 9, 0, "trainer_a");
            trainer = true;
        }
    });
    CHECK_MSG(win == 1, "winner " + std::to_string(win) + " shelter " +
                            std::to_string(b.objective("shelter")) + " depot " +
                            std::to_string(b.objective("depot")) + " muster " +
                            std::to_string(b.objective("muster")));
}

TEST(tutorial_4_fight) {
    Bot b("tutorial_4.txt");
    int win = b.run(1200, [&] {
        auto army = b.mine("army");
        auto tr = b.mine("trainer_a");
        if (tr.empty()) return;
        const Entity* t = b.w.find(tr[0]);
        if (t->trainQ.size() < 2 && army.size() < 6)
            b.cmd(CmdType::Train, {}, 0, 0, tr[0], army.size() % 2 ? "ranged_a" : "melee_a");
        if (b.objective("hold") == 0 && b.w.tick() % 200 == 0) b.cmd(CmdType::Move, army, 18, 14);
        if (b.objective("camp") == 0 && b.w.tick() % 100 == 0) {
            // The nearest enemy building.
            for (auto& e : b.w.entities())
                if (e.owner == 2 && b.w.data().kinds[e.kind].isBuilding()) {
                    b.cmd(CmdType::Attack, army, 0, 0, e.id);
                    break;
                }
        }
    });
    CHECK_MSG(win == 1, "winner " + std::to_string(win) + " army " +
                            std::to_string(b.objective("army")) + " hold " +
                            std::to_string(b.objective("hold")) + " camp " +
                            std::to_string(b.objective("camp")));
}

TEST(campaign_1_story_storm_and_raids) {
    Bot b("campaign_1.txt");
    CHECK(b.w.title() == "Mission 1: The Dry Season" && b.w.aiLevel(2) == 1);
    // Five people walk to the Hollow; the scripted storm comes at 2:00.
    int stormOn = -1, raiders = 0;
    bool sent = false;
    b.run(8 * 60, [&] {
        if (!sent) {
            auto wk = b.mine("worker");
            b.cmd(CmdType::Move, wk, 26, 24);
            b.cmd(CmdType::Train, {}, 0, 0, b.mine("hq")[0], "worker");
            sent = true;
        }
        if (stormOn < 0 && b.w.stormPhase() == 2) stormOn = int(b.w.tick());
        if (b.objective("hollow") != 1 && b.w.tick() > 60 * TICKS_PER_SEC && b.w.tick() % 400 == 0)
            b.cmd(CmdType::Move, b.mine("worker"), 30, 24);
    });
    CHECK_MSG(stormOn >= 120 * TICKS_PER_SEC && stormOn <= 121 * TICKS_PER_SEC,
              std::to_string(stormOn));
    CHECK(b.objective("hollow") == 1 && b.objective("water") == 0);
    for (auto& e : b.w.entities())
        if (e.owner == 2 && e.kind == t::kind("ranged_a")) ++raiders;
    CHECK(raiders >= 1 || b.w.lost(2, t::kind("ranged_a")) >= 1);
}

TEST(campaign_1_winnable) {
    // A hard computer player in our seat wins it (by razing the Rust
    // Gate's HQ; the objectives are not needed for that).
    Bot b("campaign_1.txt");
    AiConfig cfg;
    cfg.level = 3;
    BasicAi me(1, 7, cfg), rival(2, 7, AiConfig{1});
    int win = -1;
    for (int i = 0; i < 45 * 60 * TICKS_PER_SEC && b.w.winner() < 0; ++i) {
        for (auto& c : me.think(b.w)) b.w.submit(c);
        for (auto& c : rival.think(b.w)) b.w.submit(c);
        b.w.step();
    }
    win = b.w.winner();
    CHECK_MSG(win == 1, "winner " + std::to_string(win) + " at tick " + std::to_string(b.w.tick()));
}

TEST(campaign_2_idle_player_loses) {
    // Doing nothing is not enough: the raiders burn the camp.
    Bot b("campaign_2.txt");
    CHECK(b.w.title() == "Mission 2: The Salt Road");
    b.run(9 * 60, [] {});
    CHECK_MSG(b.w.winner() == 2, "winner " + std::to_string(b.w.winner()) + " at tick " +
                                     std::to_string(b.w.tick()));
}

TEST(campaign_2_winnable) {
    // A hard computer player in our seat builds up and holds.
    Bot b("campaign_2.txt");
    AiConfig cfg;
    cfg.level = 3;
    BasicAi me(1, 7, cfg);
    for (int i = 0; i < 9 * 60 * TICKS_PER_SEC && b.w.winner() < 0; ++i) {
        for (auto& c : me.think(b.w)) b.w.submit(c);
        b.w.step();
    }
    CHECK_MSG(b.w.winner() == 1 && b.objective("hold") == 1,
              "winner " + std::to_string(b.w.winner()) + " at tick " + std::to_string(b.w.tick()));
}

TEST(campaign_carry_over_flags) {  // SRS-CMP-003
    // Mission 2 sends veterans after mission 1; mission 3 pays out after
    // mission 2 (and sends veterans after mission 1).
    Bot plain("campaign_2.txt"), vet("campaign_2.txt", {"won_campaign_1"});
    plain.run(1, [] {});
    vet.run(1, [] {});
    CHECK(vet.mine("ranged_a").size() == plain.mine("ranged_a").size() + 2);
    Bot p3("campaign_3.txt"), v3("campaign_3.txt", {"won_campaign_1", "won_campaign_2"});
    int32_t w0 = p3.w.player(1).stock[0];
    p3.run(1, [] {});
    v3.run(1, [] {});
    CHECK(v3.w.player(1).stock[0] >= w0 + 200 && v3.w.player(1).stock[0] >= p3.w.player(1).stock[0] + 200);
    CHECK(v3.mine("melee_a").size() == p3.mine("melee_a").size() + 2);
}

TEST(campaign_3_springs_hold) {
    // Units on all three springs (the rival AI not running): the first
    // watch counts and the Rust Gate counterattacks.
    Bot b("campaign_3.txt");
    b.run(1, [] {});
    CHECK(b.w.title() == "Mission 3: Three Springs" && b.objective("springs") == 0);
    auto wk = b.mine("worker");
    auto army = b.mine("army");
    REQUIRE(wk.size() >= 5 && army.size() >= 2);
    b.cmd(CmdType::Move, {wk[0], wk[1]}, 16, 12);
    b.cmd(CmdType::Move, {wk[2], wk[3]}, 32, 24);
    b.cmd(CmdType::Move, army, 48, 36);
    b.run(150, [] {});
    bool held = false, horns = false;
    for (auto& m : b.said) {
        held |= m.find("(1 of 3)") != std::string::npos;
        horns |= m.find("war horns") != std::string::npos;
    }
    CHECK(held && horns);
}

TEST(campaign_3_winnable) {
    // A hard computer player in our seat wins against the normal rival.
    Bot b("campaign_3.txt");
    AiConfig cfg;
    cfg.level = 3;
    BasicAi me(1, 7, cfg), rival(2, 7, AiConfig{2});
    for (int i = 0; i < 45 * 60 * TICKS_PER_SEC && b.w.winner() < 0; ++i) {
        for (auto& c : me.think(b.w)) b.w.submit(c);
        for (auto& c : rival.think(b.w)) b.w.submit(c);
        b.w.step();
    }
    CHECK_MSG(b.w.winner() == 1, "winner " + std::to_string(b.w.winner()) + " at tick " +
                                     std::to_string(b.w.tick()));
}
