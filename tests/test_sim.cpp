// Simulation behaviour: movement, economy, build/train, combat, fog,
// victory, commands.
#include <algorithm>
#include <cstdio>
#include <map>

#include "rts/ai.h"
#include "test.h"

using namespace rts;

namespace {

uint32_t g_seq = 0;

Command cmd(const World& w, int player, CmdType type) {
    Command c;
    c.tick = w.tick();
    c.player = uint8_t(player);
    c.seq = g_seq++;
    c.type = type;
    return c;
}

std::vector<std::string> openRows(int w, int h) { return std::vector<std::string>(size_t(h), std::string(size_t(w), '.')); }

bool unitInBlockedTile(const World& w) {
    for (auto& e : w.entities())
        if (w.data().kinds[e.kind].isUnit() && !w.grid().passable(tileOf(e.pos.x), tileOf(e.pos.y)))
            return true;
    return false;
}

}  // namespace

TEST(unit_moves_around_obstacle) {  // SRS-MOV-001, MOV-003
    auto rows = openRows(40, 32);
    for (int y = 0; y < 28; ++y) rows[size_t(y)][20] = '#';
    World w = t::makeWorld(t::mapFromRows(rows, 1));
    EntityId u = w.spawnForSetup(t::kind("melee_a"), 1, 5, 5);
    Command c = cmd(w, 1, CmdType::Move);
    c.units = {u};
    c.x = 35;
    c.y = 5;
    w.submit(c);
    bool everBlocked = false;
    int ticks = 0;
    for (; ticks < 2000; ++ticks) {
        w.step();
        everBlocked |= unitInBlockedTile(w);
        if (w.find(u)->order.type == OrderType::Idle) break;
    }
    const Entity* e = w.find(u);
    CHECK(!everBlocked);
    CHECK(e->order.type == OrderType::Idle);
    CHECK_MSG(dist2(e->pos, tileCenterVec(35, 5)) <= int64_t(TILE_SUB) * TILE_SUB,
              "ended at " + std::to_string(e->pos.x) + "," + std::to_string(e->pos.y));
    // Detour via the gap at y >= 28: about 2 x 23 tiles at 1 tile/s.
    CHECK_MSG(ticks > 40 * TICKS_PER_SEC && ticks < 70 * TICKS_PER_SEC, std::to_string(ticks));
}

TEST(unreachable_move_stops_at_nearest) {  // SRS-MOV-002
    auto rows = openRows(40, 32);
    for (int i = 18; i <= 24; ++i) {
        rows[18][size_t(i)] = rows[24][size_t(i)] = '#';
        rows[size_t(i)][18] = rows[size_t(i)][24] = '#';
    }
    World w = t::makeWorld(t::mapFromRows(rows, 1));
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 2, 21);
    Command c = cmd(w, 1, CmdType::Move);
    c.units = {u};
    c.x = 21;
    c.y = 21;
    w.submit(c);
    for (int i = 0; i < 1000; ++i) w.step();
    const Entity* e = w.find(u);
    CHECK(e->order.type == OrderType::Idle);
    int ex = tileOf(e->pos.x), ey = tileOf(e->pos.y);
    CHECK_MSG((ex - 21) * (ex - 21) + (ey - 21) * (ey - 21) <= 17,
              std::to_string(ex) + "," + std::to_string(ey));
}

TEST(group_move_spreads_without_stacking) {  // SRS-MOV-004, MOV-006
    World w = t::makeWorld(t::mapFromRows(openRows(48, 48), 1));
    std::vector<EntityId> ids;
    for (int i = 0; i < 25; ++i) ids.push_back(w.spawnForSetup(t::kind("melee_a"), 1, 3 + i % 5, 3 + i / 5));
    Command c = cmd(w, 1, CmdType::Move);
    c.units = ids;
    c.x = 36;
    c.y = 36;
    w.submit(c);
    int ticks = 0;
    for (; ticks < 3000; ++ticks) {
        w.step();
        bool allIdle = true;
        for (auto id : ids) allIdle &= w.find(id)->order.type == OrderType::Idle;
        if (allIdle) break;
    }
    CHECK_MSG(ticks < 1500, "group took " + std::to_string(ticks) + " ticks");
    // Let separation settle, then check overlap and spread.
    for (int i = 0; i < 40; ++i) w.step();
    int32_t r = w.data().kinds[t::kind("melee_a")].radius;
    int64_t worst = INT64_MAX;
    int near = 0;
    for (size_t a = 0; a < ids.size(); ++a) {
        const Entity* ea = w.find(ids[a]);
        if (dist2(ea->pos, tileCenterVec(36, 36)) <= int64_t(4 * TILE_SUB) * (4 * TILE_SUB)) ++near;
        for (size_t b = a + 1; b < ids.size(); ++b) worst = std::min(worst, dist2(ea->pos, w.find(ids[b])->pos));
    }
    // No pair closer than one radius (overlap at most half the radius sum).
    CHECK_MSG(isqrt32(worst) >= r, "closest pair " + std::to_string(isqrt32(worst)));
    CHECK_MSG(near == 25, std::to_string(near) + " of 25 within 4 tiles of goal");
}

TEST(gather_loop_delivers_exact_amounts) {  // SRS-ECO-002, ECO-003
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId node = w.spawnForSetup(t::kind("node_b"), 0, 14, 5);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 8, 8);
    int32_t start = w.player(1).stock[1];
    Command c = cmd(w, 1, CmdType::Gather);
    c.units = {u};
    c.target = node;
    w.submit(c);
    int32_t last = start;
    int deliveries = 0;
    bool exact = true;
    for (int i = 0; i < 20 * 180; ++i) {
        w.step();
        int32_t now = w.player(1).stock[1];
        if (now != last) {
            exact &= (now - last) == 10;
            ++deliveries;
            last = now;
        }
    }
    CHECK(exact);
    CHECK_MSG(deliveries >= 5, std::to_string(deliveries) + " deliveries in 180 s");
    const Entity* n = w.find(node);
    REQUIRE(n);
    const Entity* e = w.find(u);
    // Conservation: node lost exactly what was delivered plus what is carried.
    CHECK(w.data().kinds[t::kind("node_b")].amount - n->amount == (last - start) + e->carry);
    CHECK(w.stats().deliveries == uint64_t(deliveries));
}

TEST(exhausted_node_removed_and_worker_moves_on) {  // SRS-ECO-004, ECO-005
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId n1 = w.spawnForSetup(t::kind("node_b"), 0, 9, 5);
    EntityId n2 = w.spawnForSetup(t::kind("node_b"), 0, 12, 8);
    std::vector<EntityId> ws;
    for (int i = 0; i < 4; ++i) ws.push_back(w.spawnForSetup(t::kind("worker"), 1, 8, 9 + i));
    Command c = cmd(w, 1, CmdType::Gather);
    c.units = ws;
    c.target = n1;
    w.submit(c);
    int ticks = 0;
    while (w.find(n1) && ticks < 20 * 600) {
        w.step();
        ++ticks;
    }
    CHECK_MSG(!w.find(n1), "node 1 not exhausted after " + std::to_string(ticks) + " ticks");
    for (int i = 0; i < 200; ++i) w.step();
    int onSecond = 0;
    for (auto id : ws) {
        const Entity* e = w.find(id);
        if (e->order.type == OrderType::Gather && e->order.target == n2) ++onSecond;
        else if (e->order.type == OrderType::Return && e->lastNode == n2) ++onSecond;
        else
            std::printf("    worker %u: order %d target %u lastNode %u carry %d\n", id,
                        int(e->order.type), e->order.target, e->lastNode, e->carry);
    }
    CHECK_MSG(onSecond == 4, std::to_string(onSecond) + " of 4 moved to node 2");
}

TEST(train_charges_on_queue_and_spawns_outside) {  // SRS-BLD-003, BLD-005
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    EntityId hq = w.spawnForSetup(t::kind("hq"), 1, 10, 10);
    int32_t before = w.player(1).stock[0];
    Command c = cmd(w, 1, CmdType::Train);
    c.target = hq;
    c.kind = t::kind("worker");
    w.submit(c);
    w.step();
    CHECK(w.player(1).stock[0] == before - 50);
    const int trainTicks = w.data().kinds[t::kind("worker")].trainTicks;
    size_t n0 = w.entities().size();
    for (int i = 0; i < trainTicks - 2; ++i) w.step();
    CHECK(w.entities().size() == n0);
    for (int i = 0; i < 3; ++i) w.step();
    REQUIRE(w.entities().size() == n0 + 1);
    const Entity& u = w.entities().back();
    CHECK(u.kind == t::kind("worker") && u.owner == 1);
    CHECK(w.grid().passable(tileOf(u.pos.x), tileOf(u.pos.y)));
    CHECK(Goal::around(10, 10, 3).contains(tileOf(u.pos.x), tileOf(u.pos.y)));
}

TEST(conversion_depot_trades_resources) {  // SRS-TRD-001
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    EntityId depot = w.spawnForSetup(t::kind("conversion_depot"), 1, 10, 10);
    EntityId hall = w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    const GameData& D = w.data();
    REQUIRE(D.kinds[t::kind("conversion_depot")].canTrade);

    // Give 200 res_a for 56 res_b at values {2,5,3,3}, 30% fee, lot 100:
    // 200 * 2 * 70 / (5 * 100) = 56.
    const int from = 0, to = 1, lots = 2;
    const int32_t a0 = w.player(1).stock[from], b0 = w.player(1).stock[to];
    const int64_t inTot = int64_t(lots) * D.tradeLot;
    const int64_t want = inTot * D.tradeValue[from] * (100 - D.tradeFeePct) /
                         (int64_t(D.tradeValue[to]) * 100);
    Command c = cmd(w, 1, CmdType::Trade);
    c.target = depot; c.x = from; c.y = to; c.kind = uint16_t(lots);
    w.submit(c);
    w.step();
    CHECK(w.player(1).stock[from] == a0 - int32_t(inTot));
    CHECK(w.player(1).stock[to] == b0 + int32_t(want));

    // Same resource both ways is rejected (no change).
    const int32_t a1 = w.player(1).stock[from];
    Command same = cmd(w, 1, CmdType::Trade);
    same.target = depot; same.x = 0; same.y = 0; same.kind = 1;
    w.submit(same);
    w.step();
    CHECK(w.player(1).stock[0] == a1);

    // A building that is not a depot cannot trade (no change).
    const int32_t a2 = w.player(1).stock[0], b2 = w.player(1).stock[1];
    Command atHall = cmd(w, 1, CmdType::Trade);
    atHall.target = hall; atHall.x = 0; atHall.y = 1; atHall.kind = 1;
    w.submit(atHall);
    w.step();
    CHECK(w.player(1).stock[0] == a2 && w.player(1).stock[1] == b2);

    // More lots than the player can pay for is rejected whole (no change).
    const int32_t a3 = w.player(1).stock[0], b3 = w.player(1).stock[1];
    Command tooBig = cmd(w, 1, CmdType::Trade);
    tooBig.target = depot; tooBig.x = 0; tooBig.y = 1;
    tooBig.kind = uint16_t(w.player(1).stock[0] / D.tradeLot + 5);
    w.submit(tooBig);
    w.step();
    CHECK(w.player(1).stock[0] == a3 && w.player(1).stock[1] == b3);
}

TEST(train_queue_limit_and_population_cap) {  // SRS-BLD-004 (limit), ECO-007
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    EntityId hq = w.spawnForSetup(t::kind("hq"), 1, 10, 10);
    for (int i = 0; i < 4; ++i) w.spawnForSetup(t::kind("worker"), 1, 2, 2 + i);
    for (int i = 0; i < 6; ++i) {
        Command c = cmd(w, 1, CmdType::Train);
        c.target = hq;
        c.kind = t::kind("worker");
        w.submit(c);
    }
    w.step();
    CHECK(w.find(hq)->trainQ.size() == 5);
    CHECK(w.stats().commandsRejected == 1);
    for (int i = 0; i < 20 * 80; ++i) w.step();
    CHECK(w.player(1).popCap == 5);
    CHECK_MSG(w.player(1).pop == 5, std::to_string(w.player(1).pop));  // capped
    CHECK(w.find(hq)->trainQ.size() == 4);
}

TEST(build_needs_explored_ground_and_completes) {  // SRS-BLD-001, BLD-002
    World w = t::makeWorld(t::mapFromRows(openRows(48, 32), 1));
    w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 9, 5);
    const uint16_t shelter = t::kind("shelter");
    CHECK(!w.canPlace(1, shelter, 40, 20));  // unexplored
    CHECK(!w.canPlace(1, shelter, 4, 4));    // on the hq
    CHECK(w.canPlace(1, shelter, 10, 8));
    Command bad = cmd(w, 1, CmdType::Build);
    bad.units = {u};
    bad.kind = shelter;
    bad.x = 40;
    bad.y = 20;
    w.submit(bad);
    Command good = cmd(w, 1, CmdType::Build);
    good.units = {u};
    good.kind = shelter;
    good.x = 10;
    good.y = 8;
    w.submit(good);
    w.step();
    CHECK(w.stats().commandsRejected == 1);
    const Entity* f = nullptr;
    for (auto& e : w.entities())
        if (e.kind == shelter) f = &e;
    REQUIRE(f);
    EntityId fid = f->id;
    CHECK(!f->built);
    CHECK(w.player(1).stock[1] == 1000 - 30);
    int ticks = 0;
    while (!w.find(fid)->built && ticks < 2000) {
        w.step();
        ++ticks;
    }
    const int bt = w.data().kinds[shelter].buildTicks;
    CHECK(w.find(fid)->built);
    CHECK(w.find(fid)->hp == w.data().kinds[shelter].hp);
    CHECK_MSG(ticks >= bt && ticks < bt + 100, std::to_string(ticks));
    w.step();
    CHECK(w.player(1).popCap == 10);
    CHECK(w.find(u)->order.type == OrderType::Idle);
}

TEST(commands_validate_ownership) {  // SRS-CMD-003
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 2));
    EntityId mine = w.spawnForSetup(t::kind("melee_a"), 1, 5, 5);
    EntityId theirs = w.spawnForSetup(t::kind("melee_a"), 2, 20, 20);
    Command c = cmd(w, 1, CmdType::Move);
    c.units = {theirs};
    c.x = 1;
    c.y = 1;
    w.submit(c);
    Command dead = cmd(w, 1, CmdType::Move);
    dead.units = {9999};
    w.submit(dead);
    Command late = cmd(w, 1, CmdType::Stop);
    late.units = {mine};
    w.step();
    w.step();
    late.tick = 0;  // in the past
    w.submit(late);
    CHECK(w.stats().commandsRejected == 3);
    CHECK(w.find(theirs)->order.type == OrderType::Idle);
    CHECK(tileOf(w.find(theirs)->pos.x) == 20);
}

TEST(command_order_does_not_depend_on_arrival) {  // SRS-CMD-002
    auto run = [](bool reversed) {
        World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 2));
        EntityId a = w.spawnForSetup(t::kind("melee_a"), 1, 5, 5);
        EntityId b = w.spawnForSetup(t::kind("melee_a"), 2, 25, 25);
        std::vector<Command> cs;
        Command c1;
        c1.player = 1;
        c1.seq = 0;
        c1.type = CmdType::Move;
        c1.units = {a};
        c1.x = 15;
        c1.y = 15;
        Command c2 = c1;
        c2.seq = 1;
        c2.x = 3;
        Command c3 = c1;
        c3.player = 2;
        c3.units = {b};
        cs = {c1, c2, c3};
        if (reversed) std::reverse(cs.begin(), cs.end());
        for (auto& c : cs) w.submit(c);
        for (int i = 0; i < 300; ++i) w.step();
        return w.hash();
    };
    CHECK(run(false) == run(true));
}

TEST(combat_counters_and_death) {  // SRS-CBT-001..003
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 2));
    EntityId m = w.spawnForSetup(t::kind("melee_a"), 1, 5, 5);
    EntityId f = w.spawnForSetup(t::kind("fast_a"), 2, 12, 5);
    EntityId spare = w.spawnForSetup(t::kind("worker"), 2, 30, 30);
    (void)spare;
    Command c = cmd(w, 1, CmdType::Attack);
    c.units = {m};
    c.target = f;
    w.submit(c);
    int32_t hp0 = w.data().kinds[t::kind("fast_a")].hp;
    int32_t firstHit = -1;
    for (int i = 0; i < 2000 && w.find(f); ++i) {
        w.step();
        const Entity* fe = w.find(f);
        if (fe && firstHit < 0 && fe->hp < hp0) firstHit = hp0 - fe->hp;
    }
    // melee_a attack 7 vs armor 0, melee vs fast = 200%: 14 per hit.
    CHECK_MSG(firstHit == 14, std::to_string(firstHit));
    CHECK(w.find(f) == nullptr);  // removed after death
    CHECK(w.find(m)->hp > 0);     // fast_a fought back (auto) but lost
    CHECK(w.winner() == -1);      // player 2 still has a worker
}

TEST(fog_visible_explored_unexplored) {  // SRS-FOW-001..003
    World w = t::makeWorld(t::mapFromRows(openRows(64, 32), 1));
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 5, 5);
    CHECK(w.visible(1, 5, 5) && w.explored(1, 5, 5));
    CHECK(!w.explored(1, 60, 30));
    Command c = cmd(w, 1, CmdType::Move);
    c.units = {u};
    c.x = 40;
    c.y = 5;
    w.submit(c);
    for (int i = 0; i < 1000; ++i) w.step();
    CHECK(!w.visible(1, 5, 5));
    CHECK(w.explored(1, 5, 5));  // never returns to unexplored
    CHECK(w.visible(1, 40, 5));
    CHECK(!w.explored(1, 60, 30));
    int visible = 0;
    for (int y = 0; y < 32; ++y)
        for (int x = 0; x < 64; ++x) visible += w.visible(1, x, y);
    // Sight 5 disc: about 97 tiles.
    CHECK_MSG(visible > 60 && visible < 130, std::to_string(visible));
}

TEST(victory_when_last_entity_dies) {  // SRS-WIN-001, WIN-002
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 2));
    EntityId a = w.spawnForSetup(t::kind("ranged_a"), 1, 5, 5);
    EntityId b = w.spawnForSetup(t::kind("worker"), 2, 9, 5);
    Command c = cmd(w, 1, CmdType::Attack);
    c.units = {a};
    c.target = b;
    w.submit(c);
    for (int i = 0; i < 3000 && w.winner() < 0; ++i) w.step();
    CHECK(w.winner() == 1);
    CHECK(w.player(2).defeated);
    CHECK(!w.player(1).defeated);
}

TEST(wall_built_on_path_forces_replan) {  // SRS-MOV-008
    auto rows = openRows(40, 32);
    World w = t::makeWorld(t::mapFromRows(rows, 1));
    EntityId u = w.spawnForSetup(t::kind("melee_a"), 1, 2, 10);
    EntityId builder = w.spawnForSetup(t::kind("worker"), 1, 20, 6);
    // Reveal the build site for player 1 with the builder; then build a
    // trainer_a (3x3) right across the straight route.
    Command mv = cmd(w, 1, CmdType::Move);
    mv.units = {u};
    mv.x = 37;
    mv.y = 10;
    w.submit(mv);
    w.step();
    Command b = cmd(w, 1, CmdType::Build);
    b.units = {builder};
    b.kind = t::kind("trainer_a");
    b.x = 19;
    b.y = 9;
    w.submit(b);
    bool everBlocked = false;
    for (int i = 0; i < 1500 && w.find(u)->order.type != OrderType::Idle; ++i) {
        w.step();
        everBlocked |= unitInBlockedTile(w);
    }
    CHECK(!everBlocked);
    CHECK(w.find(u)->order.type == OrderType::Idle);
    CHECK(dist2(w.find(u)->pos, tileCenterVec(37, 10)) <= int64_t(TILE_SUB) * TILE_SUB);
}

TEST(snapshot_copy_continues_identically) {  // SRS-SIM-008 (in memory)
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err));
    World w = t::makeWorld(m, 42);
    std::vector<EntityId> workers;
    for (auto& e : w.entities())
        if (e.owner == 1 && w.data().kinds[e.kind].carry > 0) workers.push_back(e.id);
    EntityId node = 0;
    for (auto& e : w.entities())
        if (w.data().kinds[e.kind].isNode() && w.data().kinds[e.kind].resource == 1) {
            node = e.id;
            break;
        }
    Command c = cmd(w, 1, CmdType::Gather);
    c.units = workers;
    c.target = node;
    w.submit(c);
    for (int i = 0; i < 200; ++i) w.step();
    World copy = w;
    for (int i = 0; i < 400; ++i) {
        w.step();
        copy.step();
        if (w.hash() != copy.hash()) {
            CHECK_MSG(false, "diverged at tick " + std::to_string(w.tick()));
            return;
        }
    }
}

TEST(resume_stranded_foundation) {  // SRS-BLD-007
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 9, 5);
    const uint16_t shelter = t::kind("shelter");
    Command b = cmd(w, 1, CmdType::Build);
    b.units = {u};
    b.kind = shelter;
    b.x = 10;
    b.y = 8;
    w.submit(b);
    for (int i = 0; i < 200; ++i) w.step();
    EntityId fid = 0;
    for (auto& e : w.entities())
        if (e.kind == shelter) fid = e.id;
    REQUIRE(fid);
    int32_t partial = w.find(fid)->progress;
    CHECK(partial > 0 && !w.find(fid)->built);
    Command stop = cmd(w, 1, CmdType::Stop);
    stop.units = {u};
    w.submit(stop);
    for (int i = 0; i < 100; ++i) w.step();
    CHECK(w.find(fid)->progress == partial);  // stranded
    Command resume = cmd(w, 1, CmdType::Build);
    resume.units = {u};
    resume.target = fid;
    w.submit(resume);
    for (int i = 0; i < 1000 && !w.find(fid)->built; ++i) w.step();
    CHECK(w.find(fid)->built);
    CHECK(w.player(1).stock[1] == 1000 - 30);  // charged once
}

TEST(switching_resource_kind_drops_carry) {  // SRS-ECO-002 (rule)
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId b = w.spawnForSetup(t::kind("node_b"), 0, 12, 5);
    EntityId a = w.spawnForSetup(t::kind("node_a"), 0, 12, 9);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 11, 7);
    Command g = cmd(w, 1, CmdType::Gather);
    g.units = {u};
    g.target = b;
    w.submit(g);
    for (int i = 0; i < 20 * 5 && w.find(u)->carry < 2; ++i) w.step();
    REQUIRE(w.find(u)->carry >= 2);
    CHECK(w.find(u)->carryKind == 1);
    int32_t stockB = w.player(1).stock[1];
    Command g2 = cmd(w, 1, CmdType::Gather);
    g2.units = {u};
    g2.target = a;
    w.submit(g2);
    w.step();
    w.step();
    CHECK(w.find(u)->carry == 0);  // dropped, not delivered
    CHECK(w.find(u)->order.type == OrderType::Gather);
    CHECK(w.player(1).stock[1] == stockB);
}

TEST(queue_flag_appends_orders) {  // SRS-CMD-005
    World w = t::makeWorld(t::mapFromRows(openRows(40, 32), 1));
    EntityId u = w.spawnForSetup(t::kind("melee_a"), 1, 2, 2);
    Command a = cmd(w, 1, CmdType::Move);
    a.units = {u};
    a.x = 12;
    a.y = 2;
    Command b = cmd(w, 1, CmdType::Move);
    b.units = {u};
    b.x = 12;
    b.y = 14;
    b.queue = true;
    w.submit(a);
    w.submit(b);
    w.step();
    CHECK(w.find(u)->order.type == OrderType::Move && w.find(u)->order.x == 12 &&
          w.find(u)->order.y == 2);
    CHECK(w.find(u)->queue.size() == 1);
    bool visitedA = false;
    for (int i = 0; i < 2000 && w.find(u)->order.type != OrderType::Idle; ++i) {
        w.step();
        visitedA |= dist2(w.find(u)->pos, tileCenterVec(12, 2)) <= int64_t(TILE_SUB) * TILE_SUB;
    }
    CHECK(visitedA);  // went to A first...
    CHECK(dist2(w.find(u)->pos, tileCenterVec(12, 14)) <= int64_t(TILE_SUB) * TILE_SUB);  // ...then B
    CHECK(w.find(u)->queue.empty());
}

TEST(queue_flag_on_idle_unit_starts_now) {  // SRS-CMD-005
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    EntityId u = w.spawnForSetup(t::kind("melee_a"), 1, 2, 2);
    Command a = cmd(w, 1, CmdType::Move);
    a.units = {u};
    a.x = 10;
    a.y = 2;
    a.queue = true;
    w.submit(a);
    w.step();
    CHECK(w.find(u)->order.type == OrderType::Move);
    CHECK(w.find(u)->queue.empty());
}

TEST(unqueued_command_clears_queue) {  // SRS-CMD-005
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    EntityId u = w.spawnForSetup(t::kind("melee_a"), 1, 2, 2);
    for (int i = 0; i < 12; ++i) {
        Command c = cmd(w, 1, CmdType::Move);
        c.units = {u};
        c.x = 5 + i;
        c.y = 20;
        c.queue = i > 0;
        w.submit(c);
    }
    w.step();
    CHECK(w.find(u)->queue.size() == 8);  // capped at 8 follow-ups
    Command r = cmd(w, 1, CmdType::Move);
    r.units = {u};
    r.x = 3;
    r.y = 3;
    w.submit(r);
    w.step();
    CHECK(w.find(u)->queue.empty());
    CHECK(w.find(u)->order.x == 3 && w.find(u)->order.y == 3);
}

TEST(queued_gather_after_move) {  // SRS-CMD-005, ECO-002
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId node = w.spawnForSetup(t::kind("node_b"), 0, 14, 5);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 8, 8);
    Command m = cmd(w, 1, CmdType::Move);
    m.units = {u};
    m.x = 8;
    m.y = 20;
    Command g = cmd(w, 1, CmdType::Gather);
    g.units = {u};
    g.target = node;
    g.queue = true;
    w.submit(m);
    w.submit(g);
    int32_t start = w.player(1).stock[1];
    bool reachedFirst = false;
    for (int i = 0; i < 20 * 120; ++i) {
        w.step();
        reachedFirst |= tileOf(w.find(u)->pos.y) >= 19;
        if (!reachedFirst) CHECK(w.find(u)->carry == 0);
    }
    CHECK(reachedFirst);
    CHECK(w.player(1).stock[1] > start);
}

// Round 2, Peggy F1: a worker told to gather the middle node of a 3x3
// block (no walkable tile touches it) used to walk to the edge and stand
// there, or go idle, with nothing said. Now it switches to the nearest
// reachable node of the same kind, says so, and gathers.
TEST(unreachable_middle_node_retargets_and_gathers) {  // SRS-ECO-002, MOV-002
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 1));
    w.spawnForSetup(t::kind("hq"), 1, 3, 3);
    EntityId block[9];
    for (int j = 0; j < 3; ++j)
        for (int i = 0; i < 3; ++i) block[j * 3 + i] = w.spawnForSetup(t::kind("node_b"), 0, 12 + i, 4 + j);
    const EntityId middle = block[4];
    std::vector<EntityId> ws;
    for (int i = 0; i < 3; ++i) ws.push_back(w.spawnForSetup(t::kind("worker"), 1, 8, 8 + i));
    Command c = cmd(w, 1, CmdType::Gather);
    c.units = ws;
    c.target = middle;
    w.submit(c);
    int retargets = 0;
    const int32_t start = w.player(1).stock[1];
    for (int i = 0; i < 20 * 60; ++i) {
        w.step();
        for (auto& ev : w.events())
            if (ev.type == EventType::Retargeted && ev.a == int32_t(middle)) ++retargets;
    }
    CHECK_MSG(retargets == 3, std::to_string(retargets) + " retarget events");
    int gathering = 0;
    for (auto id : ws) {
        const Entity* e = w.find(id);
        if ((e->order.type == OrderType::Gather || e->order.type == OrderType::Return) &&
            e->order.target != middle)
            ++gathering;
    }
    CHECK_MSG(gathering == 3, std::to_string(gathering) + " of 3 still gathering elsewhere");
    CHECK_MSG(w.player(1).stock[1] - start >= 30,
              "delivered " + std::to_string(w.player(1).stock[1] - start) + " scrap in 60 s");
    CHECK(w.find(middle)->amount == w.data().kinds[t::kind("node_b")].amount);
}

// No reachable node of that kind at all: the worker gives up at once,
// with a GaveUp event, instead of standing with a Gather order.
TEST(unreachable_node_without_alternative_gives_up) {  // SRS-ECO-002
    std::vector<std::string> rows = openRows(32, 32);
    // A node walled in by rock on every side.
    for (int y = 9; y <= 13; ++y)
        for (int x = 19; x <= 23; ++x)
            if (y == 9 || y == 13 || x == 19 || x == 23) rows[size_t(y)][size_t(x)] = '#';
    World w = t::makeWorld(t::mapFromRows(rows, 1));
    w.spawnForSetup(t::kind("hq"), 1, 3, 3);
    EntityId node = w.spawnForSetup(t::kind("node_c"), 0, 21, 11);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 8, 8);
    Command c = cmd(w, 1, CmdType::Gather);
    c.units = {u};
    c.target = node;
    w.submit(c);
    int gaveUp = 0, at = -1;
    for (int i = 0; i < 40; ++i) {
        w.step();
        for (auto& ev : w.events())
            if (ev.type == EventType::GaveUp && ev.unit == u && ev.target == node) {
                ++gaveUp;
                at = int(w.tick());
            }
    }
    CHECK(gaveUp == 1);
    CHECK_MSG(at >= 0 && at <= 3, "gave up at tick " + std::to_string(at));
    CHECK(w.find(u)->order.type == OrderType::Idle);
}

// Round 2, Peggy F2: rejected commands say why.
TEST(rejected_commands_report_reason) {  // SRS-CMD-003
    World w = t::makeWorld(t::mapFromRows(openRows(48, 32), 1));
    EntityId hq = w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 9, 5);
    auto lastEvent = [&]() { return w.events().empty() ? Event{} : w.events().back(); };
    // Six trains: five fill the queue, the sixth is QueueFull.
    for (int i = 0; i < 6; ++i) {
        Command tr = cmd(w, 1, CmdType::Train);
        tr.target = hq;
        tr.kind = t::kind("worker");
        w.submit(tr);
    }
    w.step();
    Event e = lastEvent();
    CHECK(e.type == EventType::CmdRejected && e.reason == RejectReason::QueueFull);
    CHECK(e.cmd == uint8_t(CmdType::Train) && e.player == 1);
    // Build on unexplored ground.
    Command b = cmd(w, 1, CmdType::Build);
    b.units = {u};
    b.kind = t::kind("shelter");
    b.x = 40;
    b.y = 25;
    w.submit(b);
    w.step();
    e = lastEvent();
    CHECK(e.reason == RejectReason::BadPlacement && e.a == PLACE_UNEXPLORED);
    // Build on top of the HQ.
    b = cmd(w, 1, CmdType::Build);
    b.units = {u};
    b.kind = t::kind("shelter");
    b.x = 4;
    b.y = 4;
    w.submit(b);
    w.step();
    e = lastEvent();
    CHECK(e.reason == RejectReason::BadPlacement && e.a == PLACE_BLOCKED);
    // Accepted commands make no event.
    b = cmd(w, 1, CmdType::Build);
    b.units = {u};
    b.kind = t::kind("shelter");
    b.x = 10;
    b.y = 8;
    w.submit(b);
    w.step();
    CHECK(w.events().empty());

    // Too expensive: what is missing, per resource.
    MapDef m = t::mapFromRows(openRows(32, 32), 1);
    m.players[0].stock[0] = 40;
    m.players[0].stock[1] = 100;
    m.players[0].stock[2] = 0;
    m.players[0].stock[3] = 0;
    World p = t::makeWorld(m);
    EntityId hq2 = p.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId u2 = p.spawnForSetup(t::kind("worker"), 1, 9, 5);
    Command tr = cmd(p, 1, CmdType::Train);
    tr.target = hq2;
    tr.kind = t::kind("worker");  // costs 50 res_a
    p.submit(tr);
    p.step();
    REQUIRE(!p.events().empty());
    e = p.events().back();
    CHECK(e.reason == RejectReason::CantAfford);
    CHECK_MSG(e.a == 10 && e.b == 0 && e.c == 0 && e.d == 0,
              "missing " + std::to_string(e.a) + "/" + std::to_string(e.b));
    Command h = cmd(p, 1, CmdType::Build);
    h.units = {u2};
    h.kind = t::kind("hq");  // costs 0/250/150/0
    h.x = 8;
    h.y = 8;
    p.submit(h);
    p.step();
    REQUIRE(!p.events().empty());
    e = p.events().back();
    CHECK(e.reason == RejectReason::CantAfford && e.a == 0 && e.b == 150 && e.c == 150 && e.d == 0);
}

// Round 2: rally points. New units walk to the building's rally tile; a
// rally on a resource sends new gatherers to gather it; a tile inside the
// building clears it.
TEST(rally_point_sends_new_units) {  // SRS-BLD-005
    World w = t::makeWorld(t::mapFromRows(openRows(40, 32), 1));
    EntityId hq = w.spawnForSetup(t::kind("hq"), 1, 4, 4);
    EntityId node = w.spawnForSetup(t::kind("node_a"), 0, 20, 6);
    auto train = [&] {
        Command c = cmd(w, 1, CmdType::Train);
        c.target = hq;
        c.kind = t::kind("worker");
        w.submit(c);
    };
    auto newest = [&]() -> const Entity* {
        const Entity* best = nullptr;
        for (auto& e : w.entities())
            if (e.alive && e.owner == 1 && e.kind == t::kind("worker") && (!best || e.id > best->id))
                best = &e;
        return best;
    };
    Command r = cmd(w, 1, CmdType::Rally);
    r.units = {hq};
    r.x = 14;
    r.y = 20;
    w.submit(r);
    train();
    for (int i = 0; i < 20 * 60 && !newest(); ++i) w.step();
    REQUIRE(newest());
    REQUIRE(w.find(hq)->hasRally);
    for (int i = 0; i < 20 * 20; ++i) w.step();
    const Entity* u = newest();
    CHECK_MSG(tileOf(u->pos.x) == 14 && tileOf(u->pos.y) == 20,
              "unit at " + std::to_string(tileOf(u->pos.x)) + "," + std::to_string(tileOf(u->pos.y)));
    // Rally on a node: the next worker gathers it.
    r = cmd(w, 1, CmdType::Rally);
    r.units = {hq};
    r.x = 20;
    r.y = 6;
    r.target = node;
    w.submit(r);
    EntityId before = newest()->id;
    train();
    for (int i = 0; i < 20 * 60 && newest()->id == before; ++i) w.step();
    for (int i = 0; i < 5; ++i) w.step();
    u = newest();
    CHECK(u->id != before && u->order.type == OrderType::Gather && u->order.target == node);
    // Inside the building: cleared.
    r = cmd(w, 1, CmdType::Rally);
    r.units = {hq};
    r.x = 5;
    r.y = 5;
    w.submit(r);
    w.step();
    CHECK(!w.find(hq)->hasRally);
    // Someone else's building: rejected.
    r = cmd(w, 2, CmdType::Rally);
    r.units = {hq};
    r.x = 10;
    r.y = 10;
    w.submit(r);
    w.step();
    CHECK(!w.find(hq)->hasRally);
}

// ---- Round 3 (Peggy N1/N2): workers must not freeze ----

namespace {

// Peggy's harness, as a check: send `nw` of player 1's starting workers on
// skirmish_01 to gather `node`, run `secs`, and report workers that sat in
// Gather/Return for the last 60 s without moving half a tile or changing
// their load (frozen), and give-up events.
struct GatherRun {
    int frozen = 0, gaveUp = 0;
    int32_t gathered = 0;
};

GatherRun runGatherCase(uint64_t seed, EntityId node, int nw, int secs) {
    MapDef m;
    std::string err;
    GatherRun r;
    if (!MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err))
        return r;
    World w = t::makeWorld(m, seed);
    std::vector<EntityId> ws;
    for (auto& e : w.entities())
        if (e.owner == 1 && w.data().kinds[e.kind].carry > 0 && int(ws.size()) < nw)
            ws.push_back(e.id);
    const Entity* n = w.find(node);
    if (!n) return r;
    const int res = w.data().kinds[n->kind].resource;
    const int32_t before = w.player(1).stock[res];
    Command c = cmd(w, 1, CmdType::Gather);
    c.units = ws;
    c.target = node;
    w.submit(c);
    std::vector<Vec2> anchor(ws.size());
    std::vector<int32_t> load(ws.size(), -1);
    std::vector<uint32_t> since(ws.size(), 0);
    for (int i = 0; i < secs * TICKS_PER_SEC; ++i) {
        w.step();
        for (auto& ev : w.events())
            if (ev.type == EventType::GaveUp && ev.player == 1) ++r.gaveUp;
        for (size_t k = 0; k < ws.size(); ++k) {
            const Entity* u = w.find(ws[k]);
            if (u->carry != load[k] ||
                dist2(u->pos, anchor[k]) >= int64_t(TILE_SUB / 2) * (TILE_SUB / 2)) {
                anchor[k] = u->pos;
                load[k] = u->carry;
                since[k] = w.tick();
            }
        }
    }
    for (size_t k = 0; k < ws.size(); ++k) {
        const Entity* u = w.find(ws[k]);
        bool working = u->order.type == OrderType::Gather || u->order.type == OrderType::Return;
        if (working && w.tick() - since[k] >= 60u * TICKS_PER_SEC) ++r.frozen;
    }
    r.gathered = w.player(1).stock[res] - before;
    return r;
}

}  // namespace

// Cases that froze before round 3 (seed, node id, workers), from Peggy's
// harness and from tuning: nose-to-nose workers on the Wreck Heap block
// and the river nodes, a returning worker boxed in by two teammates, and
// idle workers parked in the drop-off doorway.
TEST(workers_do_not_freeze_at_crowded_nodes) {  // SRS-MOV-009, ECO-002
    struct Case {
        uint64_t seed;
        EntityId node;
        int nw;
    };
    const Case cases[] = {{1, 23, 2}, {3, 41, 2}, {3, 47, 2}, {2, 49, 2},
                          {1, 19, 3}, {1, 13, 3}, {1, 47, 3}, {1, 23, 3}};
    for (const Case& k : cases) {
        GatherRun r = runGatherCase(k.seed, k.node, k.nw, 4 * 60);
        std::string what = "seed " + std::to_string(k.seed) + " node " + std::to_string(k.node) +
                           " x" + std::to_string(k.nw);
        CHECK_MSG(r.frozen == 0, what + ": " + std::to_string(r.frozen) + " frozen");
        CHECK_MSG(r.gaveUp == 0, what + ": " + std::to_string(r.gaveUp) + " gave up");
        CHECK_MSG(r.gathered >= 100, what + ": gathered only " + std::to_string(r.gathered));
    }
}

// Two units walking straight at each other pass (keep right) instead of
// pushing each other to a standstill.
TEST(units_meeting_head_on_pass) {  // SRS-MOV-009
    World w = t::makeWorld(t::mapFromRows(openRows(40, 20), 1));
    EntityId a = w.spawnForSetup(t::kind("melee_a"), 1, 5, 10);
    EntityId b = w.spawnForSetup(t::kind("melee_a"), 1, 30, 10);
    Command ca = cmd(w, 1, CmdType::Move);
    ca.units = {a};
    ca.x = 30;
    ca.y = 10;
    w.submit(ca);
    Command cb = cmd(w, 1, CmdType::Move);
    cb.units = {b};
    cb.x = 5;
    cb.y = 10;
    w.submit(cb);
    for (int i = 0; i < 20 * 40; ++i) w.step();
    const int64_t tile2 = int64_t(TILE_SUB) * TILE_SUB;
    CHECK_MSG(dist2(w.find(a)->pos, tileCenterVec(30, 10)) <= tile2,
              "a at tile " + std::to_string(tileOf(w.find(a)->pos.x)));
    CHECK_MSG(dist2(w.find(b)->pos, tileCenterVec(5, 10)) <= tile2,
              "b at tile " + std::to_string(tileOf(w.find(b)->pos.x)));
}

// Peggy N2: a worker that cannot walk to the nearest drop-off delivers to
// the nearest one it can reach; with none, it gives up and says so.
TEST(return_uses_reachable_dropoff_or_gives_up) {  // SRS-MOV-009, ECO-003
    auto rows = openRows(40, 24);
    // The HQ sits in a rock pen (no way in); the depot is in the open.
    for (int y = 1; y <= 9; ++y)
        for (int x = 1; x <= 9; ++x)
            if (y == 1 || y == 9 || x == 1 || x == 9) rows[size_t(y)][size_t(x)] = '#';
    World w = t::makeWorld(t::mapFromRows(rows, 1));
    w.spawnForSetup(t::kind("hq"), 1, 5, 5);
    EntityId depot = w.spawnForSetup(t::kind("depot"), 1, 30, 18);
    EntityId node = w.spawnForSetup(t::kind("node_b"), 0, 14, 12);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 16, 14);
    (void)depot;
    Command c = cmd(w, 1, CmdType::Gather);
    c.units = {u};
    c.target = node;
    w.submit(c);
    const int res = w.data().kinds[w.find(node)->kind].resource;
    const int32_t before = w.player(1).stock[res];
    int gaveUp = 0;
    for (int i = 0; i < 20 * 60; ++i) {
        w.step();
        for (auto& ev : w.events())
            if (ev.type == EventType::GaveUp && ev.unit == u) ++gaveUp;
    }
    CHECK_MSG(w.player(1).stock[res] > before, "nothing delivered to the depot");
    CHECK(gaveUp == 0);

    // No reachable drop-off at all: give up once, promptly, with the load.
    World w2 = t::makeWorld(t::mapFromRows(rows, 1));
    w2.spawnForSetup(t::kind("hq"), 1, 5, 5);
    node = w2.spawnForSetup(t::kind("node_b"), 0, 14, 12);
    u = w2.spawnForSetup(t::kind("worker"), 1, 16, 14);
    c = cmd(w2, 1, CmdType::Gather);
    c.units = {u};
    c.target = node;
    w2.submit(c);
    int full = -1, at = -1;
    gaveUp = 0;
    for (int i = 0; i < 20 * 60; ++i) {
        w2.step();
        const Entity* e = w2.find(u);
        if (full < 0 && e->order.type == OrderType::Return) full = int(w2.tick());
        for (auto& ev : w2.events())
            if (ev.type == EventType::GaveUp && ev.unit == u) {
                ++gaveUp;
                at = int(w2.tick());
            }
    }
    CHECK(gaveUp == 1);
    CHECK_MSG(full >= 0 && at - full <= 2,
              "full at " + std::to_string(full) + ", gave up at " + std::to_string(at));
    CHECK(w2.find(u)->order.type == OrderType::Idle && w2.find(u)->carry > 0);
}

// Peggy N3: a unit that cannot reach a visible enemy does not loop
// "acquire, give up, acquire". It gives up once when ordered, and idle
// auto-acquire skips targets it can neither reach nor hit from where it
// stands.
TEST(unreachable_enemy_is_not_reacquired) {  // SRS-CBT-004
    auto rows = openRows(32, 20);
    // P2's unit in a rock pen next to P1's soldier.
    for (int y = 6; y <= 12; ++y)
        for (int x = 14; x <= 20; ++x)
            if (y == 6 || y == 12 || x == 14 || x == 20) rows[size_t(y)][size_t(x)] = '#';
    World w = t::makeWorld(t::mapFromRows(rows, 2));
    w.spawnForSetup(t::kind("hq"), 1, 3, 3);
    w.spawnForSetup(t::kind("hq"), 2, 27, 16);
    EntityId me = w.spawnForSetup(t::kind("melee_a"), 1, 11, 9);
    EntityId foe = w.spawnForSetup(t::kind("worker"), 2, 17, 9);
    int gaveUp = 0, attacking = 0;
    auto run = [&](int ticks) {
        for (int i = 0; i < ticks; ++i) {
            w.step();
            for (auto& ev : w.events())
                if (ev.type == EventType::GaveUp && ev.unit == me) ++gaveUp;
            if (w.find(me)->order.type == OrderType::Attack) ++attacking;
        }
    };
    run(60 * TICKS_PER_SEC);  // idle, enemy in sight
    CHECK_MSG(gaveUp == 0 && attacking == 0,
              "idle unit acquired it: " + std::to_string(gaveUp) + " give-ups, " +
                  std::to_string(attacking) + " ticks attacking");
    Command c = cmd(w, 1, CmdType::Attack);
    c.units = {me};
    c.target = foe;
    w.submit(c);
    run(60 * TICKS_PER_SEC);
    CHECK_MSG(gaveUp == 1, "ordered attack gave up " + std::to_string(gaveUp) + " times");
    CHECK(w.find(me)->order.type == OrderType::Idle);
}

// Round 4, Peggy R3-N1: the 10 s no-progress backstop made the back of a
// crowd quit an attack on a building it could reach ("no path"). Units
// blocked by teammates now wait, try another side, and keep at it.
TEST(crowd_attacking_a_hall_keeps_attacking) {  // SRS-CBT-004, MOV-009
    for (int n : {16, 24}) {
        World w = t::makeWorld(t::mapFromRows(openRows(48, 32), 2));
        EntityId hall = w.spawnForSetup(t::kind("hq"), 2, 34, 14);
        w.spawnForSetup(t::kind("hq"), 1, 1, 1);
        Command c = cmd(w, 1, CmdType::Attack);
        for (int i = 0; i < n; ++i)
            c.units.push_back(w.spawnForSetup(t::kind("melee_a"), 1, 6 + i % 6, 12 + i / 6));
        c.target = hall;
        w.submit(c);
        int gaveUp = 0;
        uint32_t fell = 0;
        while (w.tick() < 120u * TICKS_PER_SEC && !fell) {
            w.step();
            for (auto& ev : w.events())
                if (ev.type == EventType::GaveUp) ++gaveUp;
            const Entity* h = w.find(hall);
            if (!h || !h->alive) fell = w.tick();
        }
        CHECK_MSG(gaveUp == 0, std::to_string(n) + " units: " + std::to_string(gaveUp) + " give-ups");
        // 893 ticks for 24 before round 3; round 3 took 1053.
        CHECK_MSG(fell > 0 && fell < (n == 24 ? 960u : 1120u),
                  std::to_string(n) + " units: hall fell at tick " + std::to_string(fell));
    }
}

// Round 4: a unit waiting after being blocked starts a new order at
// once; the wait and the chosen side belong to the old order.
TEST(new_order_cancels_blocked_wait) {  // SRS-MOV-009
    // A hall walled in on every side but one door tile: one melee unit
    // can strike, the rest queue and wait (blocked, but not cut off).
    auto rows = openRows(48, 32);
    for (int y = 13; y <= 17; ++y)
        for (int x = 33; x <= 37; ++x)
            if ((y == 13 || y == 17 || x == 33 || x == 37) && !(x == 33 && y == 15))
                rows[size_t(y)][size_t(x)] = '#';
    World w = t::makeWorld(t::mapFromRows(rows, 2));
    EntityId hall = w.spawnForSetup(t::kind("hq"), 2, 34, 14);
    EntityId other = w.spawnForSetup(t::kind("hq"), 2, 10, 26);
    w.spawnForSetup(t::kind("hq"), 1, 1, 1);
    Command c = cmd(w, 1, CmdType::Attack);
    for (int i = 0; i < 16; ++i)
        c.units.push_back(w.spawnForSetup(t::kind("melee_a"), 1, 14 + i % 4, 13 + i / 4));
    c.target = hall;
    w.submit(c);
    EntityId waiter = 0;
    int gaveUp = 0;
    while (!waiter && w.tick() < 120u * TICKS_PER_SEC) {
        w.step();
        for (auto& ev : w.events())
            if (ev.type == EventType::GaveUp) ++gaveUp;
        for (EntityId id : c.units)
            if (w.find(id)->alive && w.find(id)->waitUntil > w.tick() + 5) waiter = id;
    }
    CHECK_MSG(gaveUp == 0, std::to_string(gaveUp) + " give-ups at the door");
    REQUIRE(waiter != 0);
    Command c2 = cmd(w, 1, CmdType::Attack);
    c2.units = {waiter};
    c2.target = other;
    w.submit(c2);
    w.step();
    w.step();
    const Entity* u = w.find(waiter);
    CHECK(u->order.target == other);
    CHECK_MSG(u->moving || u->needPath, "still standing after the new order");
    CHECK(u->approachTarget == 0);
}

// Round 5, Peggy R4-N1: AI against AI on skirmish_01, seed 31, sides
// swapped and not. At b848150 a side-B soldier sent across the map
// stood in its own base for over 4 minutes, behind three of its own
// workers stacked on a node with the node block on its other side; it
// kept switching between two side tiles of the far target. Now units on
// their way walk through teammates standing at work, and a side tile is
// tried only near the target. Checked: no attacker more than 12 tiles
// from its target stays within half a tile for 30 s, in the first 10
// minutes.
TEST(attackers_do_not_wedge_far_from_target) {  // SRS-MOV-009
    MapDef m;
    std::string err;
    REQUIRE(MapDef::loadFile(std::string(RTS_SOURCE_DIR) + "/maps/skirmish_01.txt", m, err));
    for (int swap = 0; swap <= 1; ++swap) {
        MapDef mm = m;
        if (swap) {
            for (auto& e : mm.entities)
                if (e.owner == 1 || e.owner == 2) e.owner = 3 - e.owner;
            for (int r = 0; r < NUM_RES; ++r) std::swap(mm.players[0].stock[r], mm.players[1].stock[r]);
        }
        World w = t::makeWorld(mm, 31);
        BasicAi a1(1, 31), a2(2, 31);
        struct W { Vec2 at; uint32_t since = 0; EntityId target = 0; };
        std::map<EntityId, W> wg;
        uint32_t longest = 0;
        std::string where;
        while (w.tick() < 600u * TICKS_PER_SEC && w.winner() < 0) {
            for (auto& c : a1.think(w)) w.submit(c);
            for (auto& c : a2.think(w)) w.submit(c);
            w.step();
            for (auto& e : w.entities()) {
                if (!e.alive || !w.data().kinds[e.kind].isUnit() || w.data().kinds[e.kind].carry > 0) continue;
                const Entity* t = e.order.type == OrderType::Attack ? w.find(e.order.target) : nullptr;
                bool far = t && t->alive && dist2(e.pos, t->pos) > int64_t(12 * TILE_SUB) * (12 * TILE_SUB);
                W& g = wg[e.id];
                if (!far || g.target != e.order.target ||
                    dist2(e.pos, g.at) > int64_t(TILE_SUB / 2) * (TILE_SUB / 2)) {
                    g = W{e.pos, w.tick(), far ? e.order.target : 0};
                    continue;
                }
                if (w.tick() - g.since > longest) {
                    longest = w.tick() - g.since;
                    where = "unit " + std::to_string(e.id) + " (P" + std::to_string(e.owner) + ") at " +
                            std::to_string(e.pos.x / TILE_SUB) + "," + std::to_string(e.pos.y / TILE_SUB);
                }
            }
        }
        CHECK_MSG(longest < 30u * TICKS_PER_SEC,
                  std::string(swap ? "swapped" : "normal") + ": wedged " +
                      std::to_string(longest / TICKS_PER_SEC) + " s, " + where);
    }
}

// Round 4: sixteen workers on one node beside the hall, so the Return
// traffic jams at the door. None gives up, and all of it is delivered.
TEST(crowded_return_delivers) {  // SRS-ECO-003, MOV-009
    World w = t::makeWorld(t::mapFromRows(openRows(40, 32), 1));
    w.spawnForSetup(t::kind("hq"), 1, 18, 14);
    EntityId node = w.spawnForSetup(t::kind("node_a"), 0, 23, 14);
    Command c = cmd(w, 1, CmdType::Gather);
    for (int i = 0; i < 16; ++i)
        c.units.push_back(w.spawnForSetup(t::kind("worker"), 1, 26 + i % 4, 20 + i / 4));
    c.target = node;
    w.submit(c);
    const int32_t before = w.player(1).stock[0];
    int gaveUp = 0;
    for (int i = 0; i < 180 * TICKS_PER_SEC; ++i) {
        w.step();
        for (auto& ev : w.events())
            if (ev.type == EventType::GaveUp) ++gaveUp;
    }
    CHECK_MSG(gaveUp == 0, std::to_string(gaveUp) + " give-ups");
    // The whole node (600) gathered and carried home.
    const Entity* n = w.find(node);
    CHECK(!n || !n->alive);
    CHECK_MSG(w.player(1).stock[0] - before == 600,
              std::to_string(w.player(1).stock[0] - before) + " delivered of 600");
}

// Peggy N5: a retarget never sends a worker to a node its owner has not
// seen (that walked it into the dark and revealed the node).
TEST(retarget_skips_unexplored_nodes) {  // SRS-ECO-002, FOW-004
    auto rows = openRows(40, 24);
    for (int y = 15; y <= 17; ++y)
        for (int x = 7; x <= 9; ++x)
            if (x != 8 || y != 16) rows[size_t(y)][size_t(x)] = '#';
    for (int scout = 0; scout <= 1; ++scout) {
        World w = t::makeWorld(t::mapFromRows(rows, 1));
        w.spawnForSetup(t::kind("hq"), 1, 2, 2);
        EntityId walled = w.spawnForSetup(t::kind("node_c"), 0, 8, 16);
        EntityId far = w.spawnForSetup(t::kind("node_c"), 0, 14, 16);
        EntityId u = w.spawnForSetup(t::kind("worker"), 1, 4, 16);
        if (scout) w.spawnForSetup(t::kind("melee_a"), 1, 15, 18);
        w.step();
        CHECK(w.explored(1, 8, 16));
        CHECK(w.explored(1, 14, 16) == bool(scout));
        Command c = cmd(w, 1, CmdType::Gather);
        c.units = {u};
        c.target = walled;
        w.submit(c);
        int retarget = 0, gaveUp = 0;
        for (int i = 0; i < 40; ++i) {
            w.step();
            for (auto& ev : w.events()) {
                if (ev.unit != u) continue;
                if (ev.type == EventType::Retargeted && ev.target == far) ++retarget;
                if (ev.type == EventType::GaveUp) ++gaveUp;
            }
        }
        if (scout) {
            CHECK_MSG(retarget == 1 && gaveUp == 0, "seen node: retarget " +
                      std::to_string(retarget) + ", gave up " + std::to_string(gaveUp));
        } else {
            CHECK_MSG(retarget == 0 && gaveUp == 1, "unseen node: retarget " +
                      std::to_string(retarget) + ", gave up " + std::to_string(gaveUp));
            CHECK(!w.explored(1, 14, 16));
        }
    }
}

// Round 3 (Peggy, small): a worker that finishes a building while still
// carrying a load delivers it and goes back to its node, instead of
// standing idle with it.
TEST(builder_with_load_delivers_then_gathers) {  // SRS-ECO-003
    World w = t::makeWorld(t::mapFromRows(openRows(32, 24), 1));
    w.spawnForSetup(t::kind("hq"), 1, 3, 3);
    EntityId node = w.spawnForSetup(t::kind("node_a"), 0, 9, 4);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 8, 6);
    Command g = cmd(w, 1, CmdType::Gather);
    g.units = {u};
    g.target = node;
    w.submit(g);
    for (int i = 0; i < 20 * 30; ++i) {
        w.step();
        const Entity* e = w.find(u);
        if (e->order.type == OrderType::Gather && e->carry >= 4) break;
    }
    REQUIRE(w.find(u)->carry >= 4);
    const int32_t load = w.find(u)->carry;
    Command b = cmd(w, 1, CmdType::Build);
    b.units = {u};
    b.kind = t::kind("shelter");
    b.x = 9;
    b.y = 9;
    w.submit(b);
    w.step();
    REQUIRE(w.find(u)->order.type == OrderType::Construct);
    CHECK(w.find(u)->carry == load);  // building keeps the load
    for (int i = 0; i < 20 * 120 && w.find(u)->order.type == OrderType::Construct; ++i) w.step();
    const int res = w.data().kinds[t::kind("node_a")].resource;
    const int32_t before = w.player(1).stock[res];
    CHECK_MSG(w.find(u)->order.type == OrderType::Return,
              "after building: order " + std::to_string(int(w.find(u)->order.type)));
    for (int i = 0; i < 20 * 20 && w.player(1).stock[res] == before; ++i) w.step();
    CHECK_MSG(w.player(1).stock[res] == before + load,
              "delivered " + std::to_string(w.player(1).stock[res] - before) + " of " +
                  std::to_string(load));
    w.step();
    CHECK(w.find(u)->order.type == OrderType::Gather && w.find(u)->order.target == node);
}

// Round 3 (Peggy N6): a player can concede; the match ends that tick
// with the other player as the winner, and later commands are refused.
TEST(concede_ends_the_match) {  // SRS-WIN-003
    World w = t::makeWorld(t::mapFromRows(openRows(32, 32), 2));
    w.spawnForSetup(t::kind("hq"), 1, 3, 3);
    w.spawnForSetup(t::kind("hq"), 2, 26, 26);
    EntityId u = w.spawnForSetup(t::kind("worker"), 1, 8, 8);
    for (int i = 0; i < 10; ++i) w.step();
    CHECK(w.winner() < 0);
    w.submit(cmd(w, 1, CmdType::Concede));
    w.step();
    CHECK(w.player(1).defeated && !w.player(2).defeated);
    CHECK(w.winner() == 2);
    // Round 6: listed for the end line, and told (its hall stands).
    CHECK(w.concededText() == " conceded=1");
    bool told = false;
    for (auto& l : w.story())
        if (l.type == StoryType::Message && l.text.find(" concede.") != std::string::npos)
            told = true;
    CHECK(told);
    Command mv = cmd(w, 1, CmdType::Move);
    mv.units = {u};
    mv.x = 12;
    mv.y = 12;
    w.submit(mv);
    w.step();
    CHECK(!w.events().empty() && w.events().back().reason == RejectReason::Defeated);
}

TEST(attack_move_fights_on_the_way_then_walks_on) {  // SRS-CMD-007 (Bill round 5)
    // A worker of theirs stands by the road (workers never start a
    // fight). A plain move walks past it; an attack-move kills it, then
    // goes on to the end of the road. A building in sight is hit only
    // when no unit is.
    for (int attackMove = 0; attackMove <= 1; ++attackMove) {
        World w = t::makeWorld(t::mapFromRows(openRows(40, 20), 2));
        EntityId m = w.spawnForSetup(t::kind("melee_a"), 1, 3, 10);
        EntityId wk = w.spawnForSetup(t::kind("worker"), 2, 18, 12);
        w.spawnForSetup(t::kind("worker"), 2, 38, 1);  // keeps player 2 in the match
        Command c = cmd(w, 1, attackMove ? CmdType::AttackMove : CmdType::Move);
        c.units = {m};
        c.x = 34;
        c.y = 10;
        w.submit(c);
        for (int i = 0; i < 1600; ++i) w.step();
        const Entity* me = w.find(m);
        REQUIRE(me != nullptr);
        CHECK_MSG((w.find(wk) == nullptr) == (attackMove == 1),
                  attackMove ? "attack-move left the worker alive" : "a plain move fought");
        CHECK_MSG(tileOf(me->pos.x) >= 32 && me->order.type == OrderType::Idle && me->queue.empty(),
                  "ended at x " + std::to_string(tileOf(me->pos.x)));
    }
    // Units first: with a shelter nearer than a worker, the worker dies
    // first.
    World w = t::makeWorld(t::mapFromRows(openRows(40, 20), 2));
    EntityId m = w.spawnForSetup(t::kind("melee_a"), 1, 3, 10);
    EntityId sh = w.spawnForSetup(t::kind("shelter"), 2, 9, 11);
    EntityId wk = w.spawnForSetup(t::kind("worker"), 2, 12, 8);
    Command c = cmd(w, 1, CmdType::AttackMove);
    c.units = {m};
    c.x = 34;
    c.y = 10;
    w.submit(c);
    bool workerFirst = false;
    for (int i = 0; i < 3000 && w.find(sh); ++i) {
        w.step();
        if (!w.find(wk) && w.find(sh)) workerFirst = true;
    }
    CHECK(workerFirst);
}
