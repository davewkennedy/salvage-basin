// Stuck-worker harness (round 3, after Peggy's N1). Two modes:
//
//   stuck_harness [--seeds 1-3] [--minutes 4] [--map F] [--data F]
//       Scripted cases: for every resource node on player 1's half of
//       the map, send 2 and then 3 of player 1's starting workers to
//       gather it at tick 0 (player 2 is the basic AI), run the given
//       minutes, and count workers that are FROZEN at the end.
//   stuck_harness --ai [--seeds 1-6] [--minutes 20]
//       AI against AI: once a minute, count each side's frozen workers;
//       also the mean deliveries in the first 10 minutes. -q: summary only.
//
// FROZEN: order Gather or Return, and in the last 60 s its carry did not
// change and it never moved half a tile from where it stood. (A worker
// that gave up is Idle, not frozen: the player is told and the Idle
// button counts it.) Prints one line per frozen case and a summary;
// exit code 1 if any scripted case froze.
//   -v                 every case, give-up/retarget events with where the
//                      workers were (AI mode: each frozen worker)
//   --trace S,N,K,A,B  only seed S, node N, K workers; print the workers'
//                      state every tick from tick A to B
// Run from the repo root: wsl -e bash -c "cd .../rts-game &&
// build-xx/stuck_harness"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <memory>
#include <string>
#include <vector>

#include "rts/ai.h"
#include "rts/world.h"

using namespace rts;

namespace {

struct Track {
    Vec2 anchor;
    int32_t carry = 0;
    uint32_t since = 0;  // tick of the last sign of life
};

// Update the tracks once per tick; return the ids frozen right now.
std::vector<EntityId> frozenNow(const World& w, std::map<EntityId, Track>& tr, int player) {
    std::vector<EntityId> out;
    const GameData& D = w.data();
    const int64_t half = TILE_SUB / 2;
    for (auto& e : w.entities()) {
        if (!e.alive || (player && e.owner != player) || D.kinds[e.kind].carry <= 0) continue;
        auto it = tr.find(e.id);
        if (it == tr.end()) {
            tr[e.id] = Track{e.pos, e.carry, w.tick()};
            continue;
        }
        Track& t = it->second;
        if (e.carry != t.carry || dist2(e.pos, t.anchor) >= half * half) {
            t.anchor = e.pos;
            t.carry = e.carry;
            t.since = w.tick();
        }
        bool working = e.order.type == OrderType::Gather || e.order.type == OrderType::Return;
        if (working && w.tick() - t.since >= 60u * TICKS_PER_SEC) out.push_back(e.id);
    }
    return out;
}

bool parseRange(const char* s, int& a, int& b) {
    if (std::sscanf(s, "%d-%d", &a, &b) == 2) return true;
    if (std::sscanf(s, "%d", &a) == 1) {
        b = a;
        return true;
    }
    return false;
}

}  // namespace

int main(int argc, char** argv) {
    std::string mapPath = "maps/skirmish_01.txt", dataPath = "data/kinds.txt";
    int s0 = 1, s1 = 3, minutes = -1;
    bool aiMode = false, verbose = false, quiet = false;
    int siegeN = 0;  // --siege N,KIND [--rot]
    bool siegeRot = false;
    bool swapSides = false;  // --swap: as rts_headless --swap-sides
    std::string siegeKind;
    int trSeed = -1, trNode = -1, trN = 0, trFrom = 0, trTo = 0;  // --trace
    for (int i = 1; i < argc; ++i) {
        auto next = [&]() -> const char* {
            if (i + 1 >= argc) std::exit(2);
            return argv[++i];
        };
        if (!std::strcmp(argv[i], "--map")) mapPath = next();
        else if (!std::strcmp(argv[i], "--data")) dataPath = next();
        else if (!std::strcmp(argv[i], "--seeds")) {
            if (!parseRange(next(), s0, s1)) return 2;
        } else if (!std::strcmp(argv[i], "--minutes")) minutes = std::atoi(next());
        else if (!std::strcmp(argv[i], "--ai")) aiMode = true;
        else if (!std::strcmp(argv[i], "--rot")) siegeRot = true;
        else if (!std::strcmp(argv[i], "--swap")) swapSides = true;
        else if (!std::strcmp(argv[i], "--siege")) {
            char kb[64] = {0};
            if (std::sscanf(next(), "%d,%63s", &siegeN, kb) != 2) return 2;
            siegeKind = kb;
        }
        else if (!std::strcmp(argv[i], "-v")) verbose = true;
        else if (!std::strcmp(argv[i], "-q")) quiet = true;
        else if (!std::strcmp(argv[i], "--trace")) {
            if (std::sscanf(next(), "%d,%d,%d,%d,%d", &trSeed, &trNode, &trN, &trFrom, &trTo) != 5) return 2;
            s0 = s1 = trSeed;
        }
        else {
            std::fprintf(stderr, "usage: stuck_harness [--ai] [--seeds A-B] [--minutes M] "
                                 "[-v|-q] [--trace S,N,K,A,B]\n");
            return 2;
        }
    }
    if (minutes < 0) minutes = aiMode ? 20 : 4;
    auto data = std::make_shared<GameData>();
    MapDef map;
    std::string err;
    if (!GameData::loadFile(dataPath, *data, err) || !MapDef::loadFile(mapPath, map, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }
    const uint32_t ticks = uint32_t(minutes) * 60u * TICKS_PER_SEC;
    if (swapSides && map.players.size() == 2) {
        for (auto& e : map.entities)
            if (e.owner == 1 || e.owner == 2) e.owner = 3 - e.owner;
        for (int r = 0; r < NUM_RES; ++r) std::swap(map.players[0].stock[r], map.players[1].stock[r]);
    }

    if (siegeN > 0) {
        // N of player 1's units of one kind, in a block on open ground,
        // ordered to attack player 2's lone Cistern Hall at tick 0.
        // Prints when it falls and every give-up / retarget on the way.
        std::string t = "map 1\nsize 48 32\nrows\n";
        for (int y = 0; y < 32; ++y) t += std::string(48, '.') + "\n";
        // --rot: the same set-up turned 180 degrees about the map centre
        // (a side-neutral sim gives the same result).
        auto X = [&](int x, int s) { return siegeRot ? 48 - x - s : x; };
        auto Y = [&](int y, int s) { return siegeRot ? 32 - y - s : y; };
        t += "end\nplayer 1 stock 0 0 0 0\nplayer 2 stock 0 0 0 0\nentity hq 2 " +
             std::to_string(X(34, 3)) + " " + std::to_string(Y(14, 3)) + "\n";
        int cols = 6;
        for (int i = 0; i < siegeN; ++i)
            t += "entity " + siegeKind + " 1 " + std::to_string(X(4 + i % cols, 1)) + " " +
                 std::to_string(Y(12 + i / cols, 1)) + "\n";
        MapDef sm;
        if (!MapDef::parse(t, "siege", sm, err)) {
            std::fprintf(stderr, "error: %s\n", err.c_str());
            return 1;
        }
        for (int seed = s0; seed <= s1; ++seed) {
            World w;
            if (!World::create(data, sm, uint64_t(seed), w, err)) {
                std::fprintf(stderr, "error: %s\n", err.c_str());
                return 1;
            }
            Command c;
            c.player = 1;
            c.type = CmdType::Attack;
            EntityId hq = 0;
            for (auto& e : w.entities()) {
                if (e.owner == 1) c.units.push_back(e.id);
                if (e.owner == 2) hq = e.id;
            }
            c.target = hq;
            w.submit(c);
            int gave = 0, most = 0;
            uint32_t fell = 0, firstHit = 0;
            const int32_t hp0 = w.find(hq)->hp;
            while (w.tick() < 20u * 60u * TICKS_PER_SEC) {
                w.step();
                for (auto& ev : w.events())
                    if (ev.player == 1 && ev.type == EventType::GaveUp) ++gave;
                const Entity* h = w.find(hq);
                if (!h || !h->alive) {
                    fell = w.tick();
                    break;
                }
                if (!firstHit && h->hp < hp0) firstHit = w.tick();
                // Attackers at work: standing, attack order, reloading.
                int busy = 0;
                for (auto& e : w.entities())
                    if (e.owner == 1 && e.order.type == OrderType::Attack && !e.moving &&
                        e.cooldown > 0)
                        ++busy;
                most = std::max(most, busy);
            }
            std::printf("siege %d x %s, seed %d: first hit at tick %u, hall fell at tick %u "
                        "(%s), most attacking at once %d, give-ups %d\n",
                        siegeN, siegeKind.c_str(), seed, firstHit, fell,
                        fell ? "ok" : "STILL STANDING", most, gave);
        }
        return 0;
    }

    if (aiMode) {
        int worst = 0, samples = 0, sum = 0, matches = 0;
        std::map<std::string, int> giveUps;  // "<order type> <unit kind>"
        long waits[3] = {0, 0, 0};
        // Wedged attackers (round 4, Peggy R4-N1): an Attack order more
        // than 12 tiles from its target that has not moved half a tile
        // in 5 s. Counted in unit-ticks, against all army unit-ticks.
        struct Wedge { Vec2 anchor; uint32_t since = 0; EntityId target = 0; };
        long wedged[3] = {0, 0, 0}, army[3] = {0, 0, 0};
        uint32_t longest = 0;
        std::string longestAt;
        std::map<std::string, long> waitBy;  // "<owner> <order> <kind>"
        double deliv10 = 0;
        for (int seed = s0; seed <= s1; ++seed) {
            World w;
            if (!World::create(data, map, uint64_t(seed), w, err)) return 1;
            std::vector<BasicAi> ais;
            for (int p = 1; p <= w.numPlayers(); ++p) ais.emplace_back(p, uint64_t(seed));
            std::map<EntityId, Track> tr;
            std::map<EntityId, Wedge> wg;
            if (!quiet) std::printf("seed %d:", seed);
            while (w.tick() < ticks && w.winner() < 0) {
                for (auto& ai : ais)
                    for (auto& c : ai.think(w)) w.submit(c);
                w.step();
                for (auto& ev : w.events()) {
                    if (ev.type != EventType::GaveUp) continue;
                    const Entity* u = w.find(ev.unit);
                    std::string k = u ? w.data().kinds[u->kind].name : "?";
                    ++giveUps[std::to_string(int(ev.cmd)) + " " + k];
                }
                // Blocked waits started this tick (round 4), per player.
                for (auto& e : w.entities())
                    if (e.alive && e.owner >= 1 && e.owner <= 2 &&
                        e.waitUntil == w.tick() - 1 + TICKS_PER_SEC)
                    {
                        ++waits[e.owner];
                        ++waitBy[std::to_string(e.owner) + " " + std::to_string(int(e.order.type)) + " " +
                                 w.data().kinds[e.kind].name];
                    }
                for (auto& e : w.entities()) {
                    if (!e.alive || e.owner < 1 || e.owner > 2) continue;
                    const KindDef& k = w.data().kinds[e.kind];
                    if (!k.isUnit() || k.attack <= 0 || k.carry > 0) continue;
                    ++army[e.owner];
                    const Entity* t = e.order.type == OrderType::Attack ? w.find(e.order.target) : nullptr;
                    int64_t far = int64_t(12) * TILE_SUB;
                    bool farOff = false;
                    if (t && t->alive) {
                        int64_t dx = int64_t(t->pos.x) - e.pos.x, dy = int64_t(t->pos.y) - e.pos.y;
                        farOff = dx * dx + dy * dy > far * far;
                    }
                    Wedge& g = wg[e.id];
                    int64_t mx = int64_t(e.pos.x) - g.anchor.x, my = int64_t(e.pos.y) - g.anchor.y;
                    if (!farOff || g.target != e.order.target ||
                        mx * mx + my * my > int64_t(TILE_SUB / 2) * (TILE_SUB / 2)) {
                        g.anchor = e.pos;
                        g.since = w.tick();
                        g.target = farOff ? e.order.target : 0;
                        continue;
                    }
                    uint32_t d = w.tick() - g.since;
                    if (d >= 5u * TICKS_PER_SEC) {
                        ++wedged[e.owner];
                        if (d > longest) {
                            longest = d;
                            char buf[160];
                            std::snprintf(buf, sizeof buf, "seed %d unit %u (P%d %s) at %.1f,%.1f, target %u",
                                          seed, e.id, e.owner, k.name.c_str(), e.pos.x / 256.0,
                                          e.pos.y / 256.0, e.order.target);
                            longestAt = buf;
                        }
                    }
                }
                std::vector<EntityId> fz = frozenNow(w, tr, 0);
                if (w.tick() == 600u * TICKS_PER_SEC) {
                    deliv10 += double(w.stats().deliveries);
                    ++matches;
                }
                if (w.tick() % (60u * TICKS_PER_SEC) == 0) {
                    int f[3] = {0, 0, 0}, n[3] = {0, 0, 0};
                    for (auto& e : w.entities())
                        if (e.alive && e.owner <= 2 && w.data().kinds[e.kind].carry > 0) ++n[e.owner];
                    for (EntityId id : fz) {
                        const Entity* u = w.find(id);
                        ++f[u->owner];
                        if (verbose) {
                            const Entity* t = w.find(u->order.target);
                            std::printf("\n    P%d worker %u order %d target %u (%s) carry %d at "
                                        "%d,%d moving %d np %d stuck %d",
                                        u->owner, id, int(u->order.type), u->order.target,
                                        t ? w.data().kinds[t->kind].name.c_str() : "-", u->carry,
                                        u->pos.x, u->pos.y, int(u->moving), int(u->needPath),
                                        int(u->stuckCount));
                        }
                    }
                    if (!quiet) std::printf(" %d/%d,%d/%d", f[1], n[1], f[2], n[2]);
                    for (int p = 1; p <= 2; ++p) {
                        worst = std::max(worst, f[p]);
                        sum += f[p];
                        ++samples;
                    }
                }
            }
            if (!quiet) std::printf("  (end tick %u, winner %d)\n", w.tick(), w.winner());
        }
        std::printf("AI matches: frozen workers per side per minute: mean %.2f, worst %d "
                    "(%d samples)\n",
                    samples ? double(sum) / samples : 0.0, worst, samples);
        static const char* ORD[] = {"Idle", "Move", "Gather", "Return", "Attack", "Construct"};
        std::printf("blocked waits (wait, then another side): P1 %ld, P2 %ld\n", waits[1], waits[2]);
        std::printf("wedged attackers (>12 tiles off, <0.5 tile in 5 s), share of army time: "
                    "P1 %.2f%%, P2 %.2f%%; longest %.0f s (%s)\n",
                    army[1] ? 100.0 * wedged[1] / army[1] : 0.0,
                    army[2] ? 100.0 * wedged[2] / army[2] : 0.0, longest / double(TICKS_PER_SEC),
                    longestAt.empty() ? "-" : longestAt.c_str());
        if (verbose)
            for (auto& b : waitBy) std::printf("  waits P%s: %ld\n", b.first.c_str(), b.second);
        std::printf("GaveUp events by order and unit kind:");
        if (giveUps.empty()) std::printf(" none");
        for (auto& g : giveUps) {
            int o = std::atoi(g.first.c_str());
            std::printf(" %s/%s %d", o >= 0 && o < 6 ? ORD[o] : "?",
                        g.first.substr(g.first.find(' ') + 1).c_str(), g.second);
        }
        std::printf("\n");
        if (matches)
            std::printf("deliveries (both sides) in the first 10 minutes: mean %.1f over %d "
                        "matches\n", deliv10 / matches, matches);
        return 0;
    }

    int cases = 0, frozenCases = 0, frozenWorkers = 0, idleWorkers = 0, gaveUps = 0;
    for (int seed = s0; seed <= s1; ++seed) {
        World probe;
        if (!World::create(data, map, uint64_t(seed), probe, err)) return 1;
        // Player 1's half: nodes nearer player 1's HQ than player 2's.
        Vec2 home[3];
        for (auto& e : probe.entities())
            if (e.owner >= 1 && e.owner <= 2 && probe.data().kinds[e.kind].isBuilding())
                home[e.owner] = e.pos;
        std::vector<EntityId> nodes;
        for (auto& e : probe.entities())
            if (probe.data().kinds[e.kind].isNode() && dist2(e.pos, home[1]) < dist2(e.pos, home[2]))
                nodes.push_back(e.id);
        for (EntityId node : nodes)
            for (int nw = 2; nw <= 3; ++nw) {
                if (trSeed >= 0 && (int(node) != trNode || nw != trN)) continue;
                World w;
                World::create(data, map, uint64_t(seed), w, err);
                BasicAi ai(2, uint64_t(seed));
                std::vector<EntityId> ws;
                for (auto& e : w.entities())
                    if (e.owner == 1 && w.data().kinds[e.kind].carry > 0 && int(ws.size()) < nw)
                        ws.push_back(e.id);
                Command c;
                c.tick = 0;
                c.player = 1;
                c.type = CmdType::Gather;
                c.units = ws;
                c.target = node;
                w.submit(c);
                std::map<EntityId, Track> tr;
                std::vector<EntityId> fz;
                int events = 0;
                while (w.tick() < ticks) {
                    for (auto& cc : ai.think(w)) w.submit(cc);
                    w.step();
                    for (auto& ev : w.events())
                        if (ev.player == 1 && ev.type != EventType::CmdRejected) {
                            ++events;
                            if (ev.type == EventType::GaveUp) ++gaveUps;
                            if (verbose)
                            {
                                std::printf("      t=%u unit %u %s order %d target %u\n", w.tick(),
                                            ev.unit, ev.type == EventType::GaveUp ? "GAVE UP" : "retarget",
                                            int(ev.cmd), ev.target);
                                for (EntityId id : ws) {
                                    const Entity* u = w.find(id);
                                    if (u)
                                        std::printf("        %u: pos %d,%d (tile %d,%d) order %d carry %d "
                                                    "moving %d\n", id, u->pos.x, u->pos.y,
                                                    tileOf(u->pos.x), tileOf(u->pos.y), int(u->order.type),
                                                    u->carry, int(u->moving));
                                }
                            }
                        }
                    fz = frozenNow(w, tr, 1);
                    if (trSeed >= 0 && int(w.tick()) >= trFrom && int(w.tick()) <= trTo)
                        for (EntityId id : ws) {
                            const Entity* u = w.find(id);
                            if (!u) continue;
                            const bool wp = u->pathIdx < u->path.size();
                            std::printf("t=%u %u: %d,%d ord %d mv %d np %d stuck %d carry %d "
                                        "flow %d waypoint %d,%d path %zu/%u\n",
                                        w.tick(), id, u->pos.x, u->pos.y, int(u->order.type),
                                        int(u->moving), int(u->needPath), int(u->stuckCount),
                                        u->carry, int(u->useFlow), wp ? u->path[u->pathIdx].x : -1,
                                        wp ? u->path[u->pathIdx].y : -1, u->path.size(),
                                        unsigned(u->pathIdx));
                        }
                }
                int idle = 0;
                for (EntityId id : ws) {
                    const Entity* e = w.find(id);
                    if (e && e->order.type == OrderType::Idle) ++idle;
                }
                ++cases;
                idleWorkers += idle;
                if (!fz.empty()) {
                    ++frozenCases;
                    frozenWorkers += int(fz.size());
                }
                if (!fz.empty() || verbose) {
                    const Entity* n = probe.find(node);
                    std::printf("seed %d node %u (%s at %d,%d) x%d: frozen %zu, idle %d, "
                                "events %d, P1 stock %d/%d/%d/%d\n",
                                seed, node, probe.data().kinds[n->kind].name.c_str(), n->tx, n->ty,
                                nw, fz.size(), idle, events, w.player(1).stock[0],
                                w.player(1).stock[1], w.player(1).stock[2], w.player(1).stock[3]);
                    for (EntityId id : fz) {
                        const Entity* e = w.find(id);
                        std::printf("    worker %u order %d carry %d at %d,%d moving %d\n", id,
                                    int(e->order.type), e->carry, tileOf(e->pos.x),
                                    tileOf(e->pos.y), int(e->moving));
                    }
                }
            }
    }
    std::printf("cases %d, frozen cases %d, frozen workers %d, idle at the end %d, "
                "give-up events %d\n",
                cases, frozenCases, frozenWorkers, idleWorkers, gaveUps);
    return frozenCases ? 1 : 0;
}
