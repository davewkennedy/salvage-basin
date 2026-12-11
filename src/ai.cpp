#include "rts/ai.h"

#include <algorithm>

namespace rts {

namespace {
constexpr int32_t PLENTY = 300;  // hard AI: enough of a resource for now
}  // namespace

BasicAi::BasicAi(int player, uint64_t matchSeed, AiConfig cfg)
    : player_(player),
      rng_(cfg.sharedRng ? matchSeed : matchSeed ^ (0x9E3779B97F4A7C15ULL * uint64_t(player)), 77),
      cfg_(cfg) {
    if (cfg_.level == 1) {
        cfg_.thinkEvery = 40;
        cfg_.workerTarget = 6;
        cfg_.armySize = 3;
        armyCap_ = 6;
        trainQMax_ = 1;
        firstAttack_ = 6 * 60 * TICKS_PER_SEC;
    } else if (cfg_.level >= 3) {
        cfg_.workerTarget = 20;
        cfg_.armySize = 10;
        firstWave_ = 7;
    }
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
    // Only soldiers left (Bill CHECK 2-2): normal hunts, and only once
    // no rival has a building. Easy and hard go on below with the army
    // as "home": a last stand on any building they know of, or scouting.
    if (hqs.empty() && workers.empty() && (cfg_.level == 2 || army.empty())) {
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
    auto tryBuild = [&](int kind) {
        if (kind < 0 || unfinished > 0) return;
        const KindDef& kd = D.kinds[size_t(kind)];
        if (!affordable(kd)) return;
        int x, y;
        if (!findSpot(w, uint16_t(kind), home, x, y)) return;
        const Entity* b = pickBuilder({x * TILE_SUB + kd.size * TILE_SUB / 2,
                                       y * TILE_SUB + kd.size * TILE_SUB / 2});
        if (!b) return;
        Command c = make(w, CmdType::Build);
        c.units = {b->id};
        busy.push_back(b->id);
        c.kind = uint16_t(kind);
        c.x = x;
        c.y = y;
        spend(kd);
        ++unfinished;
        out.push_back(c);
    };
    int popKind = -1, trainerKind = -1;
    for (size_t k = 0; k < D.kinds.size(); ++k) {
        const KindDef& kd = D.kinds[k];
        if (!kd.isBuilding()) continue;
        bool army_ = false, worker_ = false;
        for (auto t : kd.trains) (D.kinds[t].carry > 0 ? worker_ : army_) = true;
        if (kd.popProvided > 0 && kd.trains.empty() && popKind < 0) popKind = int(k);
        if (army_ && !worker_ && trainerKind < 0) trainerKind = int(k);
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
    if (trainers.empty() && workers.size() >= 6) tryBuild(trainerKind);
    if (cfg_.level >= 3 && trainers.size() == 1 && workers.size() >= 14) tryBuild(trainerKind);
    // Hard: a drop-off next to a resource its workers carry far.
    if (cfg_.level >= 3 && unfinished == 0 && depotsOrdered_ < 3) {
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

    // Hard: every 30 s, up to two workers leave a resource it has far
    // too much of (they are given a new job when idle).
    if (cfg_.level >= 3 && w.tick() % (30 * TICKS_PER_SEC) < uint32_t(cfg_.thinkEvery)) {
        int moved = 0;
        for (auto* wk : workers) {
            if (moved >= 2) break;
            if (wk->order.type != OrderType::Gather && wk->order.type != OrderType::Return) continue;
            int r = wk->order.x;
            if (r < 0 || r >= NUM_RES || stock[r] < 2 * PLENTY || wk->carry > 0) continue;
            if (std::find(busy.begin(), busy.end(), wk->id) != busy.end()) continue;
            Command c = make(w, CmdType::Stop);
            c.units = {wk->id};
            out.push_back(c);
            ++moved;
        }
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
    for (auto* t : trainers) {
        const KindDef& tk = D.kinds[t->kind];
        if (int(t->trainQ.size()) >= trainQMax_ || tk.trains.empty()) continue;
        if (armyCap_ > 0 && int(army.size()) >= armyCap_) break;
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
    if (cfg_.level >= 3) need = std::max(need, std::min(enemyArmyMax_ + 2, 16));
    bool go = int(idle.size()) >= need || (!canGrow && idle.size() >= 3 && !trainers.empty());
    // Hard: a dust storm is cover (the enemy sees less): go with half.
    if (cfg_.level >= 3 && w.stormPhase() == 2 && int(idle.size()) * 2 >= need &&
        !knownEnemy_.empty())
        go = true;
    // Easy and hard: a last stand. With no way to train another soldier
    // and no economy to get one (no HQ, or under 3 workers), waiting
    // only stalls the match: go with whatever is left.
    if (cfg_.level != 2 && !idle.empty() && !canGrow && (hqs.empty() || workers.size() < 3))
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
    // Hunt (every level; Bill CHECK 2-2): when no rival still in the
    // match owns a building, only stragglers are left. Their tracks give
    // them away: every idle soldier goes for the nearest enemy unit, seen
    // or not, so the match ends instead of idling on. (Two-player test
    // matches never reach this: the loser has buildings to the end.)
    if (hunt(home, idle)) return out;
    // Hard: defend, in the first 12 minutes. Enemy soldiers in view within
    // 14 tiles of any of our buildings call every soldier that is idle,
    // scouting, or home (within 20 tiles) onto the nearest of them. Later
    // it stays on the attack: defending all match long made hard-vs-hard
    // a siege that the map ran dry under (31 of 160 matches with no
    // winner at 45 minutes, against 8 with the 12-minute limit).
    if (cfg_.level >= 3 && w.tick() < uint32_t(12 * 60 * TICKS_PER_SEC)) {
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
        if (threat) {
            std::vector<EntityId> def;
            for (auto* a : army) {
                const bool free = a->order.type == OrderType::Idle || a->order.type == OrderType::Move;
                const bool homeSide = dist2(a->pos, home) <= homeR * homeR;
                const bool onIt = a->order.type == OrderType::Attack && a->order.target == threat->id;
                const Entity* t = a->order.type == OrderType::Attack ? w.find(a->order.target) : nullptr;
                const bool fightingUnit = t && D.kinds[t->kind].isUnit();
                if (onIt || fightingUnit) continue;
                if (free || homeSide) def.push_back(a->id);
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
