#include "rts/ai.h"

#include <algorithm>
#include <climits>
#include <string>

namespace rts {

namespace {
constexpr int32_t PLENTY = 300;  // hard AI: enough of a resource for now
}  // namespace

BasicAi::BasicAi(int player, uint64_t matchSeed, AiConfig cfg)
    : player_(player),
      rng_(cfg.sharedRng ? matchSeed : matchSeed ^ (0x9E3779B97F4A7C15ULL * uint64_t(player)), 77),
      cfg_(cfg) {
    constexpr uint32_t MIN = 60 * TICKS_PER_SEC;
    if (cfg_.level == 1) {
        cfg_.thinkEvery = 40;
        cfg_.workerTarget = 6;
        cfg_.armySize = 3;
        armyCap_ = 6;
        trainQMax_ = 1;
        firstAttack_ = 6 * MIN;
    } else if (cfg_.level >= 3) {
        cfg_.workerTarget = 20;
        cfg_.armySize = 10;
        firstWave_ = 7;
        trainer2At_ = 14;
        trainersMax_ = 2;
        depotsMax_ = 3;
        defendUntil_ = 12 * MIN;
        outnumberBy_ = 2;
        // A Conversion Depot once a surplus piles up (salt, which almost
        // nothing spends), then sell it for the scarce build good (scrap).
        tradePostsMax_ = 1;
        tradeSurplus_ = 250;
        tradeNeed_ = 120;
        tradeMaxLots_ = 3;
        tradeFromTick_ = 15 * MIN;  // a long-game move; opening untouched
    }
    // Personalities (SRS-AI-008) bend the level's plan; never the rules,
    // and never what the AI can see. Normal has none.
    if (cfg_.level == 2 || cfg_.style <= AI_STYLE_PLAIN || cfg_.style >= AI_STYLE_COUNT) {
        cfg_.style = AI_STYLE_PLAIN;
        return;
    }
    const bool hard = cfg_.level >= 3;
    switch (cfg_.style) {
        case AI_STYLE_RUSHER:  // few workers, an early trainer, a stream of raids
            cfg_.workerTarget = hard ? 12 : 6;
            trainerAt_ = hard ? 5 : 4;
            if (hard) trainer2At_ = 10;
            cfg_.armySize = hard ? 6 : 3;
            firstWave_ = hard ? 4 : 0;
            firstAttack_ = (hard ? 3 : 4) * MIN;
            if (hard) needCap_ = 8, outnumberBy_ = 0;
            // Hard (Bill round 6): each raid one bigger, up to 8, and up to
            // 6 workers a half-minute moved off a stock of 300 (was 2 off
            // 600), so the stream does not starve on water and scrap.
            if (hard) streamGrow_ = 1, streamCap_ = 8, rebalance_ = 6, surplus_ = PLENTY;
            stream_ = true;
            break;
        case AI_STYLE_BOOMER:  // a big economy first, then one big army
            cfg_.workerTarget = hard ? 26 : 8;
            if (hard) depotsMax_ = 4, trainer2At_ = 14, trainersMax_ = 3, rebalance_ = 6;
            cfg_.armySize = hard ? 16 : 5;
            firstWave_ = 0;
            firstAttack_ = (hard ? 12 : 8) * MIN;
            if (hard) needCap_ = 20, defendUntil_ = 20 * MIN, leanUntil_ = 7 * MIN, leanArmy_ = 4;
            // Hard (Bill round 6): 5 or more enemy soldiers by the camp lift
            // the lean cap for 90 s, and workers join in, 2 per raider,
            // while they outnumber the soldiers at home.
            if (hard) alarmTicks_ = 90 * TICKS_PER_SEC, pullWorkers_ = 2, alarmAt_ = 5;
            else armyCap_ = 5;
            break;
        case AI_STYLE_TURTLE:  // a line of lean-tos and a home guard; riders raid
            wallsMax_ = hard ? 6 : 2;
            if (hard) defendUntil_ = UINT32_MAX, trainerAt_ = 5;
            // Hard (Bill round 6): workers join the home guard, 2 per raider,
            // when 2 or more outnumber the soldiers at home.
            if (hard) pullWorkers_ = 2, alarmAt_ = 2;
            raidSize_ = hard ? 3 : 2;
            raidFrom_ = (hard ? 4 : 8) * MIN;
            cfg_.armySize = hard ? 14 : 5;
            firstWave_ = 0;
            firstAttack_ = (hard ? 12 : 10) * MIN;
            if (!hard) armyCap_ = 5;
            break;
        default: break;
    }
}

const AiStyleInfo& aiStyleInfo(int style) {
    static const AiStyleInfo info[AI_STYLE_COUNT] = {
        {"plain", "", ""},
        {"rusher", "Raiders",
         "They come early and keep coming in small groups. Keep soldiers at home from the "
         "start."},
        {"boomer", "Builders",
         "They grow a big camp and stay home, then march with one big army. Hit them early."},
        {"turtle", "Wall-keepers",
         "They hide behind a line of lean-tos with a home guard, and send riders after your "
         "workers."},
    };
    return info[style > 0 && style < AI_STYLE_COUNT ? style : 0];
}

int aiStyleFromText(const std::string& s) {
    if (s.empty() || s == "auto" || s == "-1") return -1;
    for (int i = 0; i < AI_STYLE_COUNT; ++i)
        if (s == aiStyleInfo(i).id || s == std::to_string(i)) return i;
    return -2;
}

int pickAiStyle(uint64_t matchSeed, int player) {
    // splitmix64 of (seed, player): a stream of its own, so the pick does
    // not move when the AI's own random numbers change.
    uint64_t z = matchSeed + 0x9E3779B97F4A7C15ULL * uint64_t(player + 1) + 0x5354594CULL;
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    z ^= z >> 31;
    return 1 + int(z % 3);
}

int resolveAiStyle(const World& w, int player, int level, uint64_t matchSeed, int forced) {
    if (level == 2) return AI_STYLE_PLAIN;
    if (forced >= 0 && forced < AI_STYLE_COUNT) return forced;
    const int m = aiStyleFromText(w.aiStyleName(player));
    if (m >= 0) return m;
    if (w.hasScenario()) return AI_STYLE_PLAIN;
    return pickAiStyle(matchSeed, player);
}

Command BasicAi::make(const World& w, CmdType t) {
    Command c;
    c.tick = w.tick();
    c.player = uint8_t(player_);
    c.seq = seq_++;
    c.type = t;
    return c;
}

bool BasicAi::findSpot(const World& w, uint16_t kind, Vec2 near, int& ox, int& oy) {
    // Side-neutral choice (SRS-AI-006): candidates are ranked by distance
    // from `near` to the footprint centre, then by distance to the map
    // centre, then by which side of the near->centre line they are on.
    // All three look the same after rotating the map 180 degrees; the
    // old clockwise-from-top-left ring scan did not.
    const KindDef& kd = w.data().kinds[kind];
    // In this player's frame, so mirrored players pick mirrored spots.
    const Frame fr = w.frameOf(player_);
    const int cx = fr.tileX(near.x), cy = fr.tileY(near.y);
    const Vec2 mid{w.grid().w * TILE_SUB / 2, w.grid().h * TILE_SUB / 2};
    struct Cand {
        int64_t d, dm;
        int side;
        int32_t key;  // tile order in this player's frame
        int x, y;
    };
    std::vector<Cand> cands;
    for (int y = cy - 16; y <= cy + 16; ++y)
        for (int x = cx - 16; x <= cx + 16; ++x) {
            if (!w.canPlace(player_, kind, x, y)) continue;
            // Keep a one-tile walkway around the footprint.
            bool clear = true;
            for (int yy = y - 1; yy <= y + kd.size && clear; ++yy)
                for (int xx = x - 1; xx <= x + kd.size; ++xx)
                    if (!w.grid().passable(xx, yy)) {
                        clear = false;
                        break;
                    }
            if (!clear) continue;
            Vec2 c{x * TILE_SUB + kd.size * TILE_SUB / 2, y * TILE_SUB + kd.size * TILE_SUB / 2};
            int64_t cr = int64_t(mid.x - near.x) * (c.y - near.y) -
                         int64_t(mid.y - near.y) * (c.x - near.x);
            int side = cr > 0 ? 0 : (cr == 0 ? 1 : 2);
            if (fr.sx * fr.sy < 0) side = 2 - side;  // a mirror swaps the sides
            cands.push_back({dist2(near, c), dist2(mid, c), side, fr.canon(w.grid(), x, y), x, y});
        }
    if (cands.empty()) return false;
    std::sort(cands.begin(), cands.end(), [](const Cand& a, const Cand& b) {
        if (a.d != b.d) return a.d < b.d;
        if (a.dm != b.dm) return a.dm < b.dm;
        if (a.side != b.side) return a.side < b.side;
        return a.key < b.key;
    });
    // A little variety: one of the best few.
    const Cand& pick = cands[rng_.below(uint32_t(std::min<size_t>(4, cands.size())))];
    ox = pick.x;
    oy = pick.y;
    return true;
}

bool BasicAi::thinksAt(uint32_t tick) const {
    const uint32_t every = uint32_t(cfg_.thinkEvery > 0 ? cfg_.thinkEvery : 1);
    const uint32_t phase = uint32_t(cfg_.thinkPhase >= 0 ? cfg_.thinkPhase : 0);
    return (tick + phase) % every == 0;
}

std::vector<Command> BasicAi::think(const World& w) {
    std::vector<Command> out;
    if (!thinksAt(w.tick())) return out;
    const GameData& D = w.data();
    const Player& me = w.player(player_);
    if (me.defeated) return out;

    // Remember enemy buildings we can see (no cheating, SRS-FOW-005).
    for (auto& e : w.entities()) {
        if (e.owner == 0 || e.owner == player_ || !D.kinds[e.kind].isBuilding()) continue;
        if (!w.seesPoint(player_, e.pos)) continue;
        bool have = false;
        for (auto& k : knownEnemy_) have |= k.id == e.id;
        if (!have) knownEnemy_.push_back({e.id, e.pos});
    }
    // Hard: note which map cells are in view now.
    if (cfg_.level >= 3) {
        const int cw = (w.grid().w + 7) / 8, ch = (w.grid().h + 7) / 8;
        if (cellSeen_.empty()) cellSeen_.assign(size_t(cw * ch), 0);
        for (int cy = 0; cy < ch; ++cy)
            for (int cx = 0; cx < cw; ++cx) {
                int x = std::min(cx * 8 + 4, w.grid().w - 1);
                int y = std::min(cy * 8 + 4, w.grid().h - 1);
                if (w.visible(player_, x, y)) cellSeen_[size_t(cy * cw + cx)] = w.tick();
            }
    }
    // Forget ones we can see are gone.
    knownEnemy_.erase(std::remove_if(knownEnemy_.begin(), knownEnemy_.end(),
                                     [&](const Known& k) {
                                         const Entity* e = w.find(k.id);
                                         return !e && w.seesPoint(player_, k.pos);
                                     }),
                      knownEnemy_.end());

    std::vector<const Entity*> workers, army, hqs, trainers, popBuildings, foundations;
    std::vector<EntityId> busy;  // workers given an order in this think
    int queuedWorkers = 0, unfinished = 0;
    int gatherers[NUM_RES] = {0, 0, 0, 0};
    uint16_t workerKind = 0;
    bool haveWorkerKind = false;
    for (auto& e : w.entities()) {
        if (e.owner != player_) continue;
        const KindDef& kd = D.kinds[e.kind];
        if (kd.isUnit()) {
            if (kd.carry > 0) {
                workers.push_back(&e);
                if (e.order.type == OrderType::Gather || e.order.type == OrderType::Return)
                    ++gatherers[e.order.x];
            } else {
                army.push_back(&e);
            }
        } else if (kd.isBuilding()) {
            if (!e.built) {
                ++unfinished;
                foundations.push_back(&e);
                continue;
            }
            bool trainsWorker = false, trainsArmy = false;
            for (auto t : kd.trains) {
                if (D.kinds[t].carry > 0) {
                    trainsWorker = true;
                    workerKind = t;
                    haveWorkerKind = true;
                } else {
                    trainsArmy = true;
                }
            }
            if (trainsWorker) {
                hqs.push_back(&e);
                for (auto& q : e.trainQ) queuedWorkers += D.kinds[q.kind].carry > 0;
            }
            if (trainsArmy) trainers.push_back(&e);
            if (kd.popProvided > 0 && !trainsWorker) popBuildings.push_back(&e);
        }
    }
    // Hunt mode (see step 5): attacks the nearest enemy unit once no
    // rival still in the match owns a building; false if not.
    auto hunt = [&](Vec2 from, const std::vector<EntityId>& ids) {
        if (ids.empty()) return false;
        // Normal stays frozen in a two-player match (Peggy's review:
        // real matches vs normal reached this and stopped verifying).
        // It hunts in a free-for-all, or with mop-up on.
        if (cfg_.level == 2 && w.numPlayers() < 3 && !cfg_.mopUp) return false;
        bool homes = false;
        const Entity* t = nullptr;
        int64_t bd = INT64_MAX;
        for (auto& e : w.entities()) {
            if (!e.alive || e.owner == 0 || e.owner == player_ || w.player(e.owner).defeated) continue;
            if (D.kinds[e.kind].isBuilding()) homes = true;
            if (!D.kinds[e.kind].isUnit()) continue;
            int64_t d = dist2(e.pos, from);
            if (d < bd) {
                bd = d;
                t = &e;
            }
        }
        if (!t || homes) return false;
        Command c = make(w, CmdType::Attack);
        c.units = ids;
        c.target = t->id;
        out.push_back(c);
        return true;
    };
    // Only soldiers left (Bill CHECK 2-2): normal hunts (in a free-for-all
    // or with mop-up), and only once no rival has a building; in a
    // two-player match it waits, as on main.
    // Easy and hard go on below with the army
    // as "home": a last stand on any building they know of, or scouting.
    // Mop-up (opt-in): no hall (no more workers, ever) and no soldiers,
    // and no trainer it can pay a soldier at, or no workers at all: it
    // cannot come back, so it concedes instead of leaving sheds and
    // stragglers to be hunted down.
    if (cfg_.mopUp && hqs.empty() && army.empty() && !me.defeated) {
        bool canTrain = false;
        for (auto* t : trainers)
            for (auto k : D.kinds[t->kind].trains) {
                bool ok = true;
                for (int r = 0; r < NUM_RES; ++r) ok &= me.stock[r] >= D.kinds[k].cost[r];
                canTrain |= ok;
            }
        if (!canTrain || workers.empty()) {
            out.push_back(make(w, CmdType::Concede));
            return out;
        }
    }
    if (hqs.empty() && workers.empty() && ((cfg_.level == 2 && !cfg_.mopUp) || army.empty())) {
        std::vector<EntityId> idleArmy;
        for (auto* a : army)
            if (a->order.type == OrderType::Idle) idleArmy.push_back(a->id);
        if (!army.empty() && !w.leash(player_)) hunt(army[0]->pos, idleArmy);
        return out;
    }
    Vec2 home = !hqs.empty() ? hqs[0]->pos : !workers.empty() ? workers[0]->pos : army[0]->pos;
    int32_t stock[NUM_RES];
    for (int r = 0; r < NUM_RES; ++r) stock[r] = me.stock[r];
    auto affordable = [&](const KindDef& kd) {
        for (int r = 0; r < NUM_RES; ++r)
            if (stock[r] < kd.cost[r]) return false;
        return true;
    };
    auto spend = [&](const KindDef& kd) {
        for (int r = 0; r < NUM_RES; ++r) stock[r] -= kd.cost[r];
    };

    // 1. Train workers.
    if (haveWorkerKind && int(workers.size()) + queuedWorkers < cfg_.workerTarget) {
        for (auto* h : hqs)
            if (h->trainQ.size() < 2 && affordable(D.kinds[workerKind])) {
                Command c = make(w, CmdType::Train);
                c.target = h->id;
                c.kind = workerKind;
                spend(D.kinds[workerKind]);
                out.push_back(c);
            }
    }

    // 2. Buildings: population first, then a trainer.
    // Nearest free worker to `to`; ties go by distance to the map centre,
    // then by side of the home->centre line (rotation-neutral, unlike
    // entity order, which differs between mirrored players).
    const Vec2 mid{w.grid().w * TILE_SUB / 2, w.grid().h * TILE_SUB / 2};
    auto pickBuilder = [&](Vec2 to) -> const Entity* {
        const Entity* best = nullptr;
        int64_t bd = INT64_MAX, bm = INT64_MAX, bs = INT64_MAX;
        for (auto* wk : workers) {
            if (!D.kinds[wk->kind].canBuild || wk->order.type == OrderType::Construct) continue;
            if (std::find(busy.begin(), busy.end(), wk->id) != busy.end()) continue;
            int64_t d = dist2(wk->pos, to), m = dist2(wk->pos, mid);
            int64_t cr = int64_t(mid.x - home.x) * (wk->pos.y - home.y) -
                         int64_t(mid.y - home.y) * (wk->pos.x - home.x);
            int64_t sd = cr > 0 ? 0 : (cr == 0 ? 1 : 2);
            if (d < bd || (d == bd && (m < bm || (m == bm && sd < bs)))) {
                bd = d;
                bm = m;
                bs = sd;
                best = wk;
            }
        }
        return best;
    };
    auto tryBuildAt = [&](int kind, Vec2 near) {
        if (kind < 0 || unfinished > 0) return false;
        const KindDef& kd = D.kinds[size_t(kind)];
        if (!affordable(kd)) return false;
        int x, y;
        if (!findSpot(w, uint16_t(kind), near, x, y)) return false;
        const Entity* b = pickBuilder({x * TILE_SUB + kd.size * TILE_SUB / 2,
                                       y * TILE_SUB + kd.size * TILE_SUB / 2});
        if (!b) return false;
        Command c = make(w, CmdType::Build);
        c.units = {b->id};
        busy.push_back(b->id);
        c.kind = uint16_t(kind);
        c.x = x;
        c.y = y;
        spend(kd);
        ++unfinished;
        out.push_back(c);
        return true;
    };
    auto tryBuild = [&](int kind) { tryBuildAt(kind, home); };
    int popKind = -1, trainerKind = -1, tradeKind = -1;
    for (size_t k = 0; k < D.kinds.size(); ++k) {
        const KindDef& kd = D.kinds[k];
        if (!kd.isBuilding()) continue;
        bool army_ = false, worker_ = false;
        for (auto t : kd.trains) (D.kinds[t].carry > 0 ? worker_ : army_) = true;
        if (kd.popProvided > 0 && kd.trains.empty() && popKind < 0) popKind = int(k);
        if (army_ && !worker_ && trainerKind < 0) trainerKind = int(k);
        if (kd.canTrade && tradeKind < 0) tradeKind = int(k);
    }
    // Resume any foundation nobody is working on.
    for (auto* f : foundations) {
        bool worked = false;
        for (auto* wk : workers)
            worked |= wk->order.type == OrderType::Construct && wk->order.target == f->id;
        if (worked) continue;
        const Entity* b = pickBuilder(f->pos);
        if (!b) break;
        Command c = make(w, CmdType::Build);
        c.units = {b->id};
        c.target = f->id;
        busy.push_back(b->id);
        out.push_back(c);
    }
    if (me.pop + 3 >= me.popCap && me.popCap < D.popMax) tryBuild(popKind);
    if (trainers.empty() && int(workers.size()) >= trainerAt_) tryBuild(trainerKind);
    if (trainer2At_ > 0 && !trainers.empty() && int(trainers.size()) < trainersMax_ &&
        int(workers.size()) >= trainer2At_ + 4 * (int(trainers.size()) - 1))
        tryBuild(trainerKind);
    // Turtle: lean-tos in a line across the way in, 7 tiles from home
    // toward the map centre (where the enemy comes from on these maps),
    // 3 tiles apart: they soak the first blows while the guard comes.
    if (wallsOrdered_ < wallsMax_ && !trainers.empty() && unfinished == 0) {
        const int64_t dx = mid.x - home.x, dy = mid.y - home.y;
        const int64_t len = isqrt32(dx * dx + dy * dy);
        if (len > 0) {
            const int i = wallsOrdered_;
            const int64_t off = int64_t((i + 1) / 2) * (i % 2 ? 3 : -3) * TILE_SUB;
            const int64_t r = int64_t(7) * TILE_SUB;
            const Vec2 at{int32_t(home.x + (dx * r - dy * off) / len),
                          int32_t(home.y + (dy * r + dx * off) / len)};
            if (tryBuildAt(popKind, at)) ++wallsOrdered_;
        }
    }
    // Hard: a drop-off next to a resource its workers carry far.
    if (depotsMax_ > 0 && unfinished == 0 && depotsOrdered_ < depotsMax_) {
        int depotKind = -1;
        for (size_t k = 0; k < D.kinds.size(); ++k) {
            const KindDef& kd = D.kinds[k];
            if (kd.isBuilding() && kd.dropoffMask && kd.trains.empty() && depotKind < 0)
                depotKind = int(k);
        }
        const int64_t far = int64_t(12) * TILE_SUB;
        for (auto* wk : workers) {
            if (depotKind < 0 || wk->order.type != OrderType::Gather) continue;
            const Entity* n = w.find(wk->order.target);
            if (!n) continue;
            int res = D.kinds[n->kind].resource;
            if (!(D.kinds[size_t(depotKind)].dropoffMask & (1u << res))) continue;
            int64_t nd = INT64_MAX;
            for (auto& b : w.entities())
                if (b.owner == player_ && D.kinds[b.kind].isBuilding() &&
                    (D.kinds[b.kind].dropoffMask & (1u << res)))
                    nd = std::min(nd, dist2(b.pos, n->pos));
            if (nd <= far * far) continue;
            const KindDef& dk = D.kinds[size_t(depotKind)];
            if (!affordable(dk)) break;
            int x, y;
            if (!findSpot(w, uint16_t(depotKind), n->pos, x, y)) continue;
            const Entity* b = pickBuilder({x * TILE_SUB + dk.size * TILE_SUB / 2,
                                           y * TILE_SUB + dk.size * TILE_SUB / 2});
            if (!b) break;
            Command c = make(w, CmdType::Build);
            c.units = {b->id};
            busy.push_back(b->id);
            c.kind = uint16_t(depotKind);
            c.x = x;
            c.y = y;
            spend(dk);
            ++unfinished;
            ++depotsOrdered_;
            out.push_back(c);
            break;
        }
    }

    // Hard: a Conversion Depot (SRS-TRD-001), kept lowest priority among
    // buildings and raised only once a real surplus has piled up -- which
    // is also when trading pays. An AI under attack spends everything on
    // defence and has no idle surplus, so this never fires in the early
    // scramble and cannot delay the hall, pop room, trainers or defence.
    bool haveSurplus = false;
    for (int r = 0; r < NUM_RES; ++r)
        if (stock[r] >= tradeSurplus_) haveSurplus = true;
    if (tradePostsMax_ > 0 && tradeKind >= 0 && tradePostsOrdered_ < tradePostsMax_ &&
        w.tick() >= tradeFromTick_ && unfinished == 0 && !trainers.empty() && haveSurplus) {
        // tryBuildAt only spends what it can afford; the depot costs the
        // surplus good, so paying for it does not touch the military fund.
        if (tryBuildAt(tradeKind, home)) ++tradePostsOrdered_;
    }

    // Hard: at a built Conversion Depot, sell a resource it has far too
    // much of (water piles up) for the scarce one it needs (scrap). This
    // converts stock, it never gathers or fights, so it cannot weaken the
    // defence; and the depot only stands late, past the early-hit window.
    if (tradeSurplus_ > 0 && tradeKind >= 0 && w.tick() >= tradeFromTick_) {
        EntityId post = 0;
        for (auto& b : w.entities())
            if (b.owner == player_ && b.built && b.kind == uint16_t(tradeKind)) { post = b.id; break; }
        if (post) {
            uint32_t costMask = 0;  // resources the AI ever spends on
            for (auto& kd : D.kinds)
                for (int r = 0; r < NUM_RES; ++r) if (kd.cost[r] > 0) costMask |= 1u << r;
            int give = -1;
            for (int r = 0; r < NUM_RES; ++r)
                if (stock[r] >= tradeSurplus_ && (give < 0 || stock[r] > stock[give])) give = r;
            auto yieldPerLot = [&](int from, int to) {
                return int64_t(D.tradeLot) * D.tradeValue[from] * (100 - D.tradeFeePct) /
                       (int64_t(D.tradeValue[to]) * 100);
            };
            int need = -1;
            if (give >= 0)
                for (int r = 0; r < NUM_RES; ++r) {
                    if (r == give || !(costMask & (1u << r)) || stock[r] >= tradeNeed_) continue;
                    if (yieldPerLot(give, r) < 1) continue;
                    if (need < 0 || stock[r] < stock[need]) need = r;
                }
            if (give >= 0 && need >= 0) {
                const int64_t per = yieldPerLot(give, need);
                const int64_t lotsNeed = (int64_t(tradeNeed_) - stock[need] + per - 1) / per;
                const int64_t lotsAfford = (int64_t(stock[give]) - tradeSurplus_ / 2) / D.tradeLot;
                const int64_t lots = std::min<int64_t>({int64_t(tradeMaxLots_), lotsNeed, lotsAfford});
                if (lots >= 1) {
                    Command c = make(w, CmdType::Trade);
                    c.target = post;
                    c.x = give;
                    c.y = need;
                    c.kind = uint16_t(lots);
                    stock[give] -= int32_t(lots * D.tradeLot);
                    stock[need] += int32_t(lots * per);
                    out.push_back(c);
                }
            }
        }
    }

    // 3. Idle workers gather the least-covered resource that has a node
    //    we have explored.
    static const int weight[NUM_RES] = {4, 4, 2, 2};
    // Only kinds we can deliver: a built drop-off must accept them.
    uint32_t dropMask = 0;
    for (auto& e : w.entities())
        if (e.owner == player_ && e.built && D.kinds[e.kind].isBuilding())
            dropMask |= D.kinds[e.kind].dropoffMask;
    for (auto* wk : workers) {
        if (wk->order.type != OrderType::Idle) continue;
        if (std::find(busy.begin(), busy.end(), wk->id) != busy.end()) continue;
        // Idle again soon after being sent to a node: that node is not
        // workable for us (unreachable or no contact). Do not resend.
        for (auto& g : lastGather_)
            if (g.worker == wk->id && w.tick() - g.tick < 200 &&
                std::find(badNodes_.begin(), badNodes_.end(), g.node) == badNodes_.end())
                badNodes_.push_back(g.node);
        const Entity* bestNode = nullptr;
        int bestRes = -1;
        int64_t bestScore = INT64_MAX;
        // Hard: first look past resources it has plenty of (a stock of
        // PLENTY), then, if nothing else is there, take any.
        for (int pass = cfg_.level >= 3 ? 0 : 1; pass < 2 && !bestNode; ++pass)
        for (int r = 0; r < NUM_RES; ++r) {
            const Entity* near = nullptr;
            int64_t nd = INT64_MAX;
            if (!(dropMask & (1u << r))) continue;
            if (pass == 0 && stock[r] >= PLENTY) continue;
            for (auto& n : w.entities()) {
                const KindDef& nk = D.kinds[n.kind];
                if (!nk.isNode() || nk.resource != r) continue;
                if (std::find(badNodes_.begin(), badNodes_.end(), n.id) != badNodes_.end()) continue;
                if (!w.explored(player_, tileOf(n.pos.x), tileOf(n.pos.y))) continue;
                int64_t d = dist2(n.pos, home);
                if (d < nd) {
                    nd = d;
                    near = &n;
                }
            }
            if (!near) continue;
            int64_t score = int64_t(gatherers[r]) * 1000 / weight[r];
            if (score < bestScore) {
                bestScore = score;
                bestNode = near;
                bestRes = r;
            }
        }
        if (!bestNode) continue;
        Command c = make(w, CmdType::Gather);
        c.units = {wk->id};
        c.target = bestNode->id;
        ++gatherers[bestRes];
        out.push_back(c);
        bool found = false;
        for (auto& g : lastGather_)
            if (g.worker == wk->id) {
                g = {wk->id, bestNode->id, w.tick()};
                found = true;
            }
        if (!found) lastGather_.push_back({wk->id, bestNode->id, w.tick()});
    }

    // Hard: every 30 s, up to two workers (hard boomer: six) leave a
    // resource it has far too much of (they get a new job when idle).
    if (cfg_.level >= 3 && w.tick() % (30 * TICKS_PER_SEC) < uint32_t(cfg_.thinkEvery)) {
        int moved = 0;
        for (auto* wk : workers) {
            if (moved >= rebalance_) break;
            if (wk->order.type != OrderType::Gather && wk->order.type != OrderType::Return) continue;
            int r = wk->order.x;
            if (r < 0 || r >= NUM_RES || stock[r] < surplus_ || wk->carry > 0) continue;
            if (std::find(busy.begin(), busy.end(), wk->id) != busy.end()) continue;
            Command c = make(w, CmdType::Stop);
            c.units = {wk->id};
            out.push_back(c);
            ++moved;
        }
    }

    // Hard boomer and turtle: enemy soldiers in view within 14 tiles of
    // any of our buildings. alarmAt_ or more is a hit on the camp, which
    // keeps the alarm up (the lean cap off) for alarmTicks_ more.
    std::vector<const Entity*> raiders;
    if (alarmTicks_ > 0 || pullWorkers_ > 0) {
        const int64_t near = int64_t(14) * TILE_SUB;
        for (auto& e : w.entities()) {
            if (e.owner == 0 || e.owner == player_ || !e.alive) continue;
            const KindDef& k = D.kinds[e.kind];
            if (!k.isUnit() || k.carry > 0) continue;
            if (!w.visible(player_, tileOf(e.pos.x), tileOf(e.pos.y))) continue;
            for (auto& b : w.entities())
                if (b.owner == player_ && D.kinds[b.kind].isBuilding() &&
                    dist2(b.pos, e.pos) <= near * near) {
                    raiders.push_back(&e);
                    break;
                }
        }
        if (int(raiders.size()) >= alarmAt_ && alarmTicks_ > 0) alarmUntil_ = w.tick() + alarmTicks_;
    }

    // 4. Train combat units. Hard: what counters the enemy soldiers it
    //    can see (by counter class), else at random like normal.
    int enemyCls = -1;
    if (cfg_.level >= 3) {
        std::vector<int> seen(D.classes.size(), 0);
        for (auto& e : w.entities()) {
            if (e.owner == 0 || e.owner == player_) continue;
            const KindDef& k = D.kinds[e.kind];
            if (!k.isUnit() || k.carry > 0) continue;
            if (!w.visible(player_, tileOf(e.pos.x), tileOf(e.pos.y))) continue;
            if (k.cls >= 0 && size_t(k.cls) < seen.size()) ++seen[size_t(k.cls)];
        }
        int most = 0, total = 0;
        for (int n : seen) total += n;
        // The biggest army seen fades by one soldier every 15 s out of
        // sight (losses we never saw), so hard does not wait for ever
        // on an army that has since died at its gates.
        if (total < enemyArmyMax_ && w.tick() % (15 * TICKS_PER_SEC) < uint32_t(cfg_.thinkEvery))
            --enemyArmyMax_;
        enemyArmyMax_ = std::max(enemyArmyMax_, total);
        for (size_t c = 0; c < seen.size(); ++c)
            if (seen[c] > most) {
                most = seen[c];
                enemyCls = int(c);
            }
    }
    // Turtle: its raiders are the fastest soldiers it can train.
    int raider = -1, riders = 0;
    if (raidSize_ > 0) {
        for (auto* t : trainers)
            for (auto k : D.kinds[t->kind].trains)
                if (raider < 0 || D.kinds[k].speed > D.kinds[size_t(raider)].speed) raider = int(k);
        for (auto* a : army) riders += int(a->kind) == raider;
    }
    for (auto* t : trainers) {
        const KindDef& tk = D.kinds[t->kind];
        if (int(t->trainQ.size()) >= trainQMax_ || tk.trains.empty()) continue;
        if (armyCap_ > 0 && int(army.size()) >= armyCap_) break;
        if (w.tick() < leanUntil_ && w.tick() >= alarmUntil_ && int(army.size()) >= leanArmy_) break;
        uint16_t pick = tk.trains[rng_.below(uint32_t(tk.trains.size()))];
        if (cfg_.level >= 3) {
            // Hard: the most counter for what it can pay. Each kind
            // scores its counter bonus on the enemy it saw (100 if none)
            // times how many it could buy from stock (plus a little
            // income), so when water runs short it trains the soldiers
            // that cost little water instead of waiting for dear ones.
            int64_t best = -1;
            for (auto k : tk.trains) {
                const KindDef& kd = D.kinds[k];
                int64_t n = INT64_MAX;
                for (int r = 0; r < NUM_RES; ++r)
                    if (kd.cost[r] > 0) n = std::min<int64_t>(n, int64_t(stock[r] + 100) * 100 / kd.cost[r]);
                const int64_t c = enemyCls >= 0 ? D.counter(kd.cls, enemyCls) : 100;
                if (n != INT64_MAX && c * n > best) {
                    best = c * n;
                    pick = k;
                }
            }
        }
        // Turtle: keep two raids' worth of riders.
        if (raider >= 0 && riders < 2 * raidSize_ && affordable(D.kinds[size_t(raider)])) {
            pick = uint16_t(raider);
            ++riders;
        }
        if (!affordable(D.kinds[pick])) continue;
        Command c = make(w, CmdType::Train);
        c.target = t->id;
        c.kind = pick;
        spend(D.kinds[pick]);
        out.push_back(c);
    }

    // 5. Attack when the idle army is big enough.
    std::vector<EntityId> idle;
    for (auto* a : army)
        if (a->order.type == OrderType::Idle) idle.push_back(a->id);
    // Also go with what we have if we cannot afford any more soldiers.
    bool canGrow = false;
    for (auto* t : trainers)
        for (auto k : D.kinds[t->kind].trains) canGrow |= affordable(D.kinds[k]);
    int need = cfg_.armySize;
    if (firstWave_ > 0 && !attacked_) need = firstWave_;
    // Hard: outnumber the biggest army it has seen (up to 16), so it does
    // not feed small groups to a defended base.
    if (outnumberBy_ >= 0) need = std::max(need, std::min(enemyArmyMax_ + outnumberBy_, needCap_));
    // Rusher: after the first attack, keep the pressure on with half groups.
    // Hard rusher: the stream grows by one with each raid sent (up to 8),
    // so a small guard at home does not see it off a pair at a time
    // (Bill round 6).
    if (stream_ && attacked_) {
        need = std::max(2, need / 2);
        if (streamCap_ > 0) need = std::min(need + raidsSent_ * streamGrow_, streamCap_);
    }
    bool go = int(idle.size()) >= need || (!canGrow && idle.size() >= 3 && !trainers.empty());
    // Hard: a dust storm is cover (the enemy sees less): go with half.
    if (cfg_.level >= 3 && w.stormPhase() == 2 && int(idle.size()) * 2 >= need &&
        !knownEnemy_.empty())
        go = true;
    // Easy and hard: a last stand. With no way to train another soldier
    // and no economy to get one (no HQ, or under 3 workers), waiting
    // only stalls the match: go with whatever is left.
    if ((cfg_.level != 2 || cfg_.mopUp) && !idle.empty() && !canGrow && (hqs.empty() || workers.size() < 3))
        go = true;
    if (w.tick() < firstAttack_) go = false;
    // Hard: no buildings known, but enemy units in view: go for them.
    const Entity* prey = nullptr;
    if (cfg_.level >= 3 && go && knownEnemy_.empty()) {
        int64_t bd = INT64_MAX;
        for (auto& e : w.entities()) {
            if (e.owner == 0 || e.owner == player_ || !D.kinds[e.kind].isUnit()) continue;
            if (!w.visible(player_, tileOf(e.pos.x), tileOf(e.pos.y))) continue;
            int64_t d = dist2(e.pos, home);
            if (d < bd) {
                bd = d;
                prey = &e;
            }
        }
    }
    // A leashed army (scenario "leash") never leaves its rectangle: it
    // fights what comes in, walks back when a chase took it out, and
    // waits in the middle instead of marching on the enemy base.
    if (const ScenarioDef::Leash* L = w.leash(player_)) {
        auto inside = [&](Vec2 p, int m) {
            const int tx = tileOf(p.x), ty = tileOf(p.y);
            return tx >= L->x0 - m && tx <= L->x1 + m && ty >= L->y0 - m && ty <= L->y1 + m;
        };
        const int mx = (L->x0 + L->x1) / 2, my = (L->y0 + L->y1) / 2;
        std::vector<EntityId> back;
        for (auto* a : army) {
            const Entity* t = a->order.type == OrderType::Attack ? w.find(a->order.target) : nullptr;
            const bool chasing = t && !inside(t->pos, 2);
            const bool away = !inside(a->pos, 2) && a->order.type == OrderType::Idle;
            if (chasing || away) back.push_back(a->id);
        }
        if (!back.empty()) {
            Command c = make(w, CmdType::Move);
            c.units = back;
            c.x = mx;
            c.y = my;
            out.push_back(c);
        }
        return out;
    }
    // Hunt (Bill CHECK 2-2): when no rival still in the match owns a
    // building, only stragglers are left. Their tracks give them away:
    // every idle soldier goes for the nearest enemy unit, seen or not, so
    // the match ends instead of idling on. Easy and hard always; normal
    // only in a free-for-all or with mop-up (see hunt): real two-player
    // matches do reach this, when a player loses every building.
    if (hunt(home, idle)) return out;
    // Hard: defend, in the first 12 minutes. Enemy soldiers in view within
    // 14 tiles of any of our buildings call every soldier that is idle,
    // scouting, or home (within 20 tiles) onto the nearest of them. Later
    // it stays on the attack: defending all match long made hard-vs-hard
    // a siege that the map ran dry under (31 of 160 matches with no
    // winner at 45 minutes, against 8 with the 12-minute limit).
    if (w.tick() < defendUntil_) {
        const int64_t near = int64_t(14) * TILE_SUB, homeR = int64_t(20) * TILE_SUB;
        const Entity* threat = nullptr;
        int64_t bd = INT64_MAX;
        for (auto& e : w.entities()) {
            if (e.owner == 0 || e.owner == player_ || !e.alive) continue;
            const KindDef& k = D.kinds[e.kind];
            if (!k.isUnit() || k.carry > 0) continue;
            if (!w.visible(player_, tileOf(e.pos.x), tileOf(e.pos.y))) continue;
            for (auto& b : w.entities()) {
                if (b.owner != player_ || !D.kinds[b.kind].isBuilding()) continue;
                int64_t d = dist2(b.pos, e.pos);
                if (d <= near * near && d < bd) {
                    bd = d;
                    threat = &e;
                }
            }
        }
        // Hard boomer and turtle: workers chasing a raider out past 16
        // tiles come back (idle workers go back to gathering).
        if (pullWorkers_ > 0) {
            const int64_t leash = int64_t(16) * TILE_SUB;
            std::vector<EntityId> back;
            for (auto* wk : workers)
                if (wk->order.type == OrderType::Attack && dist2(wk->pos, home) > leash * leash)
                    back.push_back(wk->id);
            if (!back.empty()) {
                Command c = make(w, CmdType::Stop);
                c.units = back;
                out.push_back(c);
            }
        }
        // Hard boomer and turtle: when a hit on the camp outnumbers the
        // soldiers at home, up to pullWorkers_ workers per raider, the
        // nearest within 10 tiles, take up tools against the nearest one.
        if (threat && pullWorkers_ > 0 && int(raiders.size()) >= alarmAt_) {
            const int64_t homeR = int64_t(20) * TILE_SUB, reach = int64_t(10) * TILE_SUB;
            int guard = 0, fighting = 0;
            for (auto* a : army) guard += dist2(a->pos, home) <= homeR * homeR;
            for (auto* wk : workers) fighting += wk->order.type == OrderType::Attack;
            int want = int(raiders.size()) > guard ? pullWorkers_ * int(raiders.size()) - fighting : 0;
            std::vector<std::pair<int64_t, EntityId>> cand;
            for (auto* wk : workers) {
                if (wk->order.type == OrderType::Attack || wk->order.type == OrderType::Construct) continue;
                if (std::find(busy.begin(), busy.end(), wk->id) != busy.end()) continue;
                const int64_t d = dist2(wk->pos, threat->pos);
                if (d <= reach * reach) cand.push_back({d, wk->id});
            }
            std::sort(cand.begin(), cand.end());
            if (want > 0 && !cand.empty()) {
                Command c = make(w, CmdType::Attack);
                for (size_t i = 0; i < cand.size() && int(i) < want; ++i) c.units.push_back(cand[i].second);
                c.target = threat->id;
                out.push_back(c);
            }
        }
        if (threat) {
            std::vector<EntityId> def;
            for (auto* a : army) {
                const bool free = a->order.type == OrderType::Idle || a->order.type == OrderType::Move;
                const bool homeSide = dist2(a->pos, home) <= homeR * homeR;
                const bool onIt = a->order.type == OrderType::Attack && a->order.target == threat->id;
                const Entity* t = a->order.type == OrderType::Attack ? w.find(a->order.target) : nullptr;
                const bool fightingUnit = t && D.kinds[t->kind].isUnit();
                if (onIt || fightingUnit) continue;
                // Turtle: only the home guard; riders out on a raid go on.
                if (homeSide || (free && raidSize_ == 0)) def.push_back(a->id);
            }
            if (!def.empty()) {
                Command c = make(w, CmdType::Attack);
                c.units = def;
                c.target = threat->id;
                out.push_back(c);
                return out;
            }
        }
    }
    // Raids (rusher groups, turtle riders). A raid walks to the nearest
    // drop-off it knows of, where the enemy's workers are, and goes for
    // the units it sees there before any building.
    if (stream_ || raidSize_ > 0) {
        raidGroup_.erase(std::remove_if(raidGroup_.begin(), raidGroup_.end(),
                                        [&](EntityId id) { return !w.find(id); }),
                         raidGroup_.end());
        // Hard: each raider that is idle, on the way, or hitting a building
        // takes the nearest enemy unit it can see within 7 tiles; a soldier
        // counts as twice as far as a worker. (Easy raiders just go.)
        const int64_t reach = int64_t(7) * TILE_SUB;
        std::vector<std::pair<EntityId, std::vector<EntityId>>> orders;
        std::vector<EntityId> ordered;
        for (EntityId id : cfg_.level >= 3 ? raidGroup_ : std::vector<EntityId>{}) {
            const Entity* a = w.find(id);
            const Entity* cur = a->order.type == OrderType::Attack ? w.find(a->order.target) : nullptr;
            if (cur && D.kinds[cur->kind].isUnit()) continue;
            if (a->order.type != OrderType::Idle && a->order.type != OrderType::Move && !cur) continue;
            const Entity* best = nullptr;
            int64_t bd = reach * reach + 1;
            for (auto& e : w.entities()) {
                if (!e.alive || e.owner == 0 || e.owner == player_ || !D.kinds[e.kind].isUnit()) continue;
                if (!w.visible(player_, tileOf(e.pos.x), tileOf(e.pos.y))) continue;
                int64_t d = dist2(e.pos, a->pos);
                if (D.kinds[e.kind].carry == 0) d *= 4;
                if (d < bd) {
                    bd = d;
                    best = &e;
                }
            }
            if (!best) continue;
            bool added = false;
            for (auto& o : orders)
                if (o.first == best->id) {
                    o.second.push_back(id);
                    added = true;
                }
            if (!added) orders.push_back({best->id, {id}});
            ordered.push_back(id);
        }
        for (auto& o : orders) {
            Command c = make(w, CmdType::Attack);
            c.units = o.second;
            c.target = o.first;
            out.push_back(c);
        }
        if (!ordered.empty())
            idle.erase(std::remove_if(idle.begin(), idle.end(),
                                      [&](EntityId id) {
                                          return std::find(ordered.begin(), ordered.end(), id) !=
                                                 ordered.end();
                                      }),
                       idle.end());
        const Known* tgt = nullptr;
        for (auto& k : knownEnemy_) {
            const Entity* e = w.find(k.id);
            if (!e || !D.kinds[e->kind].dropoffMask) continue;
            if (!tgt || dist2(k.pos, home) < dist2(tgt->pos, home)) tgt = &k;
        }
        auto send = [&](const std::vector<EntityId>& g) {
            Command c = make(w, CmdType::Move);
            c.units = g;
            c.x = tileOf(tgt->pos.x);
            c.y = tileOf(tgt->pos.y);
            out.push_back(c);
            raidGroup_.insert(raidGroup_.end(), g.begin(), g.end());
        };
        // Idle raiders already out there wait for the next think's look.
        std::vector<EntityId> fresh;
        for (EntityId id : idle)
            if (std::find(raidGroup_.begin(), raidGroup_.end(), id) == raidGroup_.end())
                fresh.push_back(id);
        if (tgt && raidSize_ > 0 && raider >= 0 && w.tick() >= raidFrom_ &&
            !(go && int(idle.size()) >= need)) {
            // Turtle: riders in groups of raidSize_; the rest stay home.
            std::vector<EntityId> riders, rest;
            for (EntityId id : idle) {
                const Entity* e = w.find(id);
                const bool isFresh = std::find(fresh.begin(), fresh.end(), id) != fresh.end();
                (e && isFresh && e->kind == raider ? riders : rest).push_back(id);
            }
            if (int(riders.size()) >= raidSize_) {
                send(riders);
                idle = rest;
                go = go && !idle.empty();
            }
        } else if (tgt && stream_ && go && !prey && !fresh.empty()) {
            // Rusher: every group is a raid.
            send(fresh);
            attacked_ = true;
            ++raidsSent_;
            return out;
        }
    }
    if (go) attacked_ = true;
    if (go && prey) {
        Command c = make(w, CmdType::Attack);
        c.units = idle;
        c.target = prey->id;
        out.push_back(c);
    } else if (go) {
        if (!knownEnemy_.empty()) {
            const Known* best = &knownEnemy_[0];
            for (auto& k : knownEnemy_)
                if (dist2(k.pos, home) < dist2(best->pos, home)) best = &k;
            if (w.find(best->id)) {
                Command c = make(w, CmdType::Attack);
                c.units = idle;
                c.target = best->id;
                out.push_back(c);
            } else {
                Command c = make(w, CmdType::Move);
                c.units = idle;
                c.x = w.frameOf(player_).tileX(best->pos.x);
                c.y = w.frameOf(player_).tileY(best->pos.y);
                out.push_back(c);
            }
        } else {
            // Scout: first the point mirrored through the map centre (a
            // guess for symmetric maps), then random open tiles we cannot
            // currently see. A new target is picked once the old one is in
            // view.
            auto pickNew = [&] {
                if (cfg_.level >= 3) {
                    // The open cell seen longest ago; ties: nearest home.
                    const int cw = (w.grid().w + 7) / 8, ch = (w.grid().h + 7) / 8;
                    uint32_t bestSeen = UINT32_MAX;
                    int64_t bestD = INT64_MAX;
                    for (int cy = 0; cy < ch; ++cy)
                        for (int cx = 0; cx < cw; ++cx) {
                            int x = std::min(cx * 8 + 4, w.grid().w - 1);
                            int y = std::min(cy * 8 + 4, w.grid().h - 1);
                            if (!w.grid().passable(x, y) || w.visible(player_, x, y)) continue;
                            uint32_t s = cellSeen_[size_t(cy * cw + cx)];
                            int64_t d = dist2(tileCenterVec(x, y), home);
                            if (s < bestSeen || (s == bestSeen && d < bestD)) {
                                bestSeen = s;
                                bestD = d;
                                scoutX_ = x;
                                scoutY_ = y;
                            }
                        }
                    if (bestSeen != UINT32_MAX) return;
                }
                for (int tries = 0; tries < 40; ++tries) {
                    int x = int(rng_.below(uint32_t(w.grid().w)));
                    int y = int(rng_.below(uint32_t(w.grid().h)));
                    // Counted from this player's corner (same dice,
                    // mirrored tiles).
                    if (w.frameOf(player_).sx < 0) x = w.grid().w - 1 - x;
                    if (w.frameOf(player_).sy < 0) y = w.grid().h - 1 - y;
                    if (w.grid().passable(x, y) && !w.visible(player_, x, y)) {
                        scoutX_ = x;
                        scoutY_ = y;
                        break;
                    }
                }
            };
            if (scoutX_ < 0) {
                scoutX_ = w.grid().w - 1 - w.frameOf(player_).tileX(home.x);
                scoutY_ = w.grid().h - 1 - w.frameOf(player_).tileY(home.y);
            } else if (w.visible(player_, scoutX_, scoutY_)) {
                pickNew();
            }
            // The same units idle again after the same order means the
            // target was reached or cannot be reached: never resend an
            // identical order (it only costs commands, and bandwidth in
            // lockstep); pick another target or wait.
            if (scoutX_ == sentX_ && scoutY_ == sentY_ && idle == sentUnits_) pickNew();
            if (!(scoutX_ == sentX_ && scoutY_ == sentY_ && idle == sentUnits_)) {
                Command c = make(w, CmdType::Move);
                c.units = idle;
                c.x = scoutX_;
                c.y = scoutY_;
                out.push_back(c);
                sentX_ = scoutX_;
                sentY_ = scoutY_;
                sentUnits_ = idle;
            }
        }
    }
    return out;
}

}  // namespace rts
