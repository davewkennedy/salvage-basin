// Simulation core. Tick order (SDD sections 2, 5-11):
//   commands -> paths -> unit orders + steering -> separation ->
//   terrain resolve -> buildings -> remove dead -> fog -> victory -> hash
#include "rts/world.h"

#include <algorithm>

#include "rts/hash.h"

namespace rts {

namespace {

const KindDef& K(const GameData& d, const Entity& e) { return d.kinds[e.kind]; }

int32_t clampI(int32_t v, int32_t lo, int32_t hi) { return v < lo ? lo : (v > hi ? hi : v); }

bool sameGoal(const Goal& a, const Goal& b) {
    return a.x0 == b.x0 && a.y0 == b.y0 && a.x1 == b.x1 && a.y1 == b.y1 && a.ring == b.ring;
}

Vec2 goalCenter(const Goal& g) {
    return {(g.x0 * TILE_SUB + (g.x1 + 1) * TILE_SUB) / 2,
            (g.y0 * TILE_SUB + (g.y1 + 1) * TILE_SUB) / 2};
}

// Distance from a point to a tile rectangle, in sub-units.
int32_t distToRect(Vec2 p, int tx, int ty, int size) {
    int32_t x0 = tx * TILE_SUB, y0 = ty * TILE_SUB;
    int32_t x1 = x0 + size * TILE_SUB, y1 = y0 + size * TILE_SUB;
    Vec2 c{clampI(p.x, x0, x1), clampI(p.y, y0, y1)};
    return isqrt32(dist2(p, c));
}

constexpr int32_t CONTACT = TILE_SUB * 3 / 4;  // reach to a footprint
constexpr int32_t UNIT_SLACK = TILE_SUB / 8;   // reach to another unit
// A unit that has not moved half a tile in this many 40-tick windows
// (about 10 s) gives up its order, arrived or not (round 3, Peggy N1).
constexpr uint8_t NO_PROGRESS_LIMIT = 5;
// A unit blocked (by other units) on the way to a target it can still
// reach waits this long, then plans again, instead of giving up.
constexpr uint32_t BLOCKED_WAIT = TICKS_PER_SEC;
// Within this of a building or node, a blocked unit tries another side
// of it (round 5): 4 tiles.
constexpr int64_t NEAR_TARGET = 4 * TILE_SUB;
// How long a unit avoids an attack target it could not reach (30 s).
constexpr uint32_t AVOID_TICKS = 30 * TICKS_PER_SEC;

}  // namespace

// ---------------------------------------------------------------- setup

bool World::create(std::shared_ptr<const GameData> data, const MapDef& map, uint64_t seed,
                   World& out, std::string& err) {
    World w;
    w.data_ = std::move(data);
    w.grid_.w = map.w;
    w.grid_.h = map.h;
    w.grid_.terrain = map.terrain;
    w.grid_.occ.assign(size_t(map.w) * map.h, 0);
    w.players_.resize(map.players.size() + 1);
    for (size_t p = 1; p < w.players_.size(); ++p) {
        for (int r = 0; r < NUM_RES; ++r) w.players_[p].stock[r] = map.players[p - 1].stock[r];
        w.players_[p].fog.assign(size_t(map.w) * map.h, 0);
    }
    w.rng_.reseed(seed);
    for (auto& me : map.entities) {
        int k = w.data_->find(me.kind);
        auto fail = [&](const std::string& m) {
            err = "map line " + std::to_string(me.line) + ": " + m;
            return false;
        };
        if (k < 0) return fail("unknown kind '" + me.kind + "'");
        const KindDef& kd = w.data_->kinds[k];
        if (kd.isNode() && me.owner != 0) return fail("nodes must have owner 0");
        if (!kd.isNode() && me.owner == 0) return fail("only nodes may have owner 0");
        int size = kd.isUnit() ? 1 : kd.size;
        for (int y = me.y; y < me.y + size; ++y)
            for (int x = me.x; x < me.x + size; ++x)
                if (!w.grid_.passable(x, y))
                    return fail("'" + me.kind + "' overlaps a blocked tile or another footprint");
        w.spawn(uint16_t(k), me.owner, me.x, me.y, true);
    }
    // Frames: the centre of each player's starting entities (doubled
    // tile coordinates) against the map centre; a start on a centre line
    // keeps +1 on that axis.
    for (size_t p = 1; p < w.players_.size(); ++p) {
        int64_t sx = 0, sy = 0, n = 0;
        for (auto& me : map.entities)
            if (size_t(me.owner) == p) {
                sx += 2 * me.x;
                sy += 2 * me.y;
                ++n;
            }
        if (!n) continue;
        w.players_[p].frame.sx = sx > n * (map.w - 1) ? -1 : 1;
        w.players_[p].frame.sy = sy > n * (map.h - 1) ? -1 : 1;
    }
    w.ai_.assign(w.players_.size(), 0);
    for (size_t p = 1; p < w.players_.size(); ++p) w.ai_[p] = map.players[p - 1].ai;
    w.pnames_.assign(w.players_.size(), std::string());
    for (size_t p = 1; p < w.players_.size(); ++p) w.pnames_[p] = map.players[p - 1].name;
    w.pstyles_.assign(w.players_.size(), std::string());
    for (size_t p = 1; p < w.players_.size(); ++p) w.pstyles_[p] = map.players[p - 1].style;
    w.civil_.assign(w.players_.size(), 0);
    for (size_t p = 1; p < w.players_.size(); ++p) w.civil_[p] = map.players[p - 1].civil;
    w.lost_.assign(w.players_.size(), std::vector<int32_t>(w.data_->kinds.size(), 0));
    w.scen_ = map.scenario;
    w.stormsOn_ = map.storms;
    w.refill_ = map.refill;
    if (w.stormsOn_) {
        // Its own stream: the weather does not move the sim's numbers.
        w.weatherRng_.reseed(seed, 0x5354524dULL);
        w.squalls_ = map.squalls;
        w.stormNext_ = w.squalls_ ? SQUALL_FIRST_MIN + w.weatherRng_.below(SQUALL_SPREAD)
                                  : FIRST_STORM_MIN + w.weatherRng_.below(FIRST_STORM_SPREAD);
        w.stormLen_ = 0;
    }
    if (!w.resolveScenario(err)) return false;
    w.updateFog();
    w.hash_ = w.computeHash();
    out = std::move(w);
    return true;
}

EntityId World::spawnForSetup(uint16_t kind, int owner, int tx, int ty) {
    EntityId id = spawn(kind, owner, tx, ty, true);
    updateFog();
    hash_ = computeHash();
    return id;
}

EntityId World::spawn(uint16_t kind, int owner, int tx, int ty, bool built) {
    const KindDef& kd = data_->kinds[kind];
    Entity e;
    e.id = nextId_++;
    e.kind = kind;
    e.owner = uint8_t(owner);
    e.tx = tx;
    e.ty = ty;
    if (kd.isUnit()) {
        e.pos = tileCenterVec(tx, ty);
        e.hp = kd.hp;
    } else {
        e.pos = {tx * TILE_SUB + kd.size * TILE_SUB / 2, ty * TILE_SUB + kd.size * TILE_SUB / 2};
        e.hp = built ? kd.hp : 1;
        e.built = built;
        e.amount = kd.amount;
    }
    ents_.push_back(e);
    if (!kd.isUnit()) setOccupied(ents_.back(), 1);
    return e.id;
}

void World::setOccupied(const Entity& e, uint8_t v) {
    const KindDef& kd = K(*data_, e);
    for (int y = e.ty; y < e.ty + kd.size; ++y)
        for (int x = e.tx; x < e.tx + kd.size; ++x)
            if (grid_.inside(x, y)) grid_.occ[size_t(grid_.idx(x, y))] = v;
    ++grid_.version;
}

const Entity* World::find(EntityId id) const {
    auto it = std::lower_bound(ents_.begin(), ents_.end(), id,
                               [](const Entity& e, EntityId v) { return e.id < v; });
    if (it == ents_.end() || it->id != id) return nullptr;
    return &*it;
}

Entity* World::findMut(EntityId id) { return const_cast<Entity*>(find(id)); }

bool World::visible(int p, int x, int y) const {
    if (p < 1 || p > numPlayers() || !grid_.inside(x, y)) return false;
    return players_[size_t(p)].fog[size_t(grid_.idx(x, y))] & 1;
}

bool World::seesPoint(int p, Vec2 pos) const {
    const int x0 = tileOf(pos.x > 0 ? pos.x - 1 : 0), x1 = tileOf(pos.x);
    const int y0 = tileOf(pos.y > 0 ? pos.y - 1 : 0), y1 = tileOf(pos.y);
    return visible(p, x0, y0) || visible(p, x1, y0) || visible(p, x0, y1) || visible(p, x1, y1);
}

bool World::explored(int p, int x, int y) const {
    if (p < 1 || p > numPlayers() || !grid_.inside(x, y)) return false;
    return players_[size_t(p)].fog[size_t(grid_.idx(x, y))] & 2;
}

bool World::canPlace(int player, uint16_t kind, int x, int y) const {
    return placeProblem(player, kind, x, y) == PLACE_OK;
}

int32_t World::placeProblem(int player, uint16_t kind, int x, int y) const {
    if (kind >= data_->kinds.size() || !data_->kinds[kind].isBuilding()) return PLACE_NOT_BUILDING;
    int s = data_->kinds[kind].size;
    int32_t worst = PLACE_OK;
    for (int yy = y; yy < y + s; ++yy)
        for (int xx = x; xx < x + s; ++xx) {
            if (!grid_.inside(xx, yy)) return PLACE_OUTSIDE;
            if (!explored(player, xx, yy)) worst = PLACE_UNEXPLORED;
            else if ((!grid_.passable(xx, yy) || (!scen_.fords.empty() && inFord(xx, yy))) &&
                     worst == PLACE_OK)
                worst = PLACE_BLOCKED;
        }
    return worst;
}

// ------------------------------------------------------------- commands

void World::submit(const Command& c) {
    if (c.tick < tick_) {
        ++stats_.commandsRejected;
        return;
    }
    pending_.push_back(c);
}

void World::applyCommands() {
    std::vector<Command> now;
    auto it = std::stable_partition(pending_.begin(), pending_.end(),
                                    [&](const Command& c) { return c.tick != tick_; });
    now.assign(std::make_move_iterator(it), std::make_move_iterator(pending_.end()));
    pending_.erase(it, pending_.end());
    // Order: by player, then the player's own sequence number, so
    // arrival order never matters (SRS-CMD-002). The lower player number
    // wins an exact same-tick contest (two foundations on one spot).
    // Round 2: a per-tick rotation of who goes first was removed; it
    // never rotated in AI matches (the AI's commands all land on even
    // ticks) and putting player 2 first measurably changed nothing
    // (Peggy's review 2026-12-07; STATUS Q12).
    // dale-fair: Build commands go after everyone's other commands, so no
    // player's moves see a foundation another player placed this same
    // tick (player 1's foundation turned player 2's army goal into a
    // blocked tile, and the two armies moved differently).
    std::stable_sort(now.begin(), now.end(), [](const Command& a, const Command& b) {
        const bool ba = a.type == CmdType::Build, bb = b.type == CmdType::Build;
        if (ba != bb) return bb;
        if (a.player != b.player) return a.player < b.player;
        return a.seq < b.seq;
    });
    for (auto& c : now) applyCommand(c);
}

void World::applyCommand(const Command& c) {
    const GameData& D = *data_;
    auto reject = [&](RejectReason why = RejectReason::BadTarget, int32_t a = 0, int32_t b = 0,
                      int32_t cc = 0, int32_t d = 0) {
        ++stats_.commandsRejected;
        Event ev;
        ev.type = EventType::CmdRejected;
        ev.player = c.player;
        ev.cmd = uint8_t(c.type);
        ev.reason = why;
        ev.unit = c.units.empty() ? 0 : c.units.front();
        ev.target = c.target;
        ev.a = a;
        ev.b = b;
        ev.c = cc;
        ev.d = d;
        events_.push_back(ev);
    };
    if (c.player < 1 || c.player > numPlayers()) return reject();
    if (players_[c.player].defeated) return reject(RejectReason::Defeated);

    std::vector<EntityId> ids;
    for (EntityId id : c.units) {
        const Entity* e = find(id);
        if (e && e->alive && e->owner == c.player && K(D, *e).isUnit() &&
            std::find(ids.begin(), ids.end(), id) == ids.end())
            ids.push_back(id);
    }
    Player& P = players_[c.player];
    auto affordable = [&](const KindDef& kd) {
        for (int r = 0; r < NUM_RES; ++r)
            if (P.stock[r] < kd.cost[r]) return false;
        return true;
    };
    auto rejectCost = [&](const KindDef& kd) {
        int32_t miss[NUM_RES];
        for (int r = 0; r < NUM_RES; ++r)
            miss[r] = P.stock[r] < kd.cost[r] ? kd.cost[r] - P.stock[r] : 0;
        reject(RejectReason::CantAfford, miss[0], miss[1], miss[2], miss[3]);
    };
    auto charge = [&](const KindDef& kd) {
        for (int r = 0; r < NUM_RES; ++r) P.stock[r] -= kd.cost[r];
    };

    switch (c.type) {
    case CmdType::Concede:
        // The player gives up (round 3, Peggy N6): defeated now; the
        // victory check this tick ends the match if one player is left.
        P.defeated = true;
        noteConcede(c.player);
        break;
    case CmdType::Move: {
        if (ids.empty()) return reject(RejectReason::NoUnits);
        int x = clampI(c.x, 0, grid_.w - 1), y = clampI(c.y, 0, grid_.h - 1);
        uint32_t group = 0;
        int32_t radius = 0;
        if (int(ids.size()) >= GROUP_FLOW_MIN) {
            group = nextGroup_++;
            radius = isqrt32(int64_t(ids.size())) * TILE_SUB * 6 / 10 + TILE_SUB / 2;
        }
        for (EntityId id : ids) {
            Entity& e = *findMut(id);
            Order o;
            o.type = OrderType::Move;
            o.x = x;
            o.y = y;
            if (!(c.queue && e.order.type != OrderType::Idle)) {
                e.moveGroup = group;
                e.groupRadius = radius;
            }
            assignOrder(e, o, c.queue);
        }
        if (group && !c.queue) assignSlots(ids, x, y);
        break;
    }
    case CmdType::AttackMove: {
        // No group flow: each walks its own path (the fights split a
        // group anyway).
        if (ids.empty()) return reject(RejectReason::NoUnits);
        Order o;
        o.type = OrderType::AttackMove;
        o.x = clampI(c.x, 0, grid_.w - 1);
        o.y = clampI(c.y, 0, grid_.h - 1);
        for (EntityId id : ids) assignOrder(*findMut(id), o, c.queue);
        break;
    }
    case CmdType::Rally: {
        int applied = 0;
        const Entity* node = c.target ? find(c.target) : nullptr;
        if (c.target && (!node || !node->alive || !K(D, *node).isNode())) return reject();
        for (EntityId id : c.units) {
            Entity* b = findMut(id);
            if (!b || !b->alive || b->owner != c.player || !K(D, *b).isBuilding()) continue;
            const int s = K(D, *b).size;
            const bool inside = c.x >= b->tx && c.x < b->tx + s && c.y >= b->ty && c.y < b->ty + s;
            b->hasRally = !inside;
            b->rallyX = inside ? 0 : clampI(c.x, 0, grid_.w - 1);
            b->rallyY = inside ? 0 : clampI(c.y, 0, grid_.h - 1);
            b->rallyNode = inside ? 0 : c.target;
            ++applied;
        }
        if (!applied) return reject(RejectReason::NoUnits);
        break;
    }
    case CmdType::Stop: {
        if (ids.empty()) return reject(RejectReason::NoUnits);
        for (EntityId id : ids) {
            Entity& e = *findMut(id);
            e.queue.clear();
            stopMoving(e);
            e.order = Order{};
            e.moveGroup = 0;
        }
        break;
    }
    case CmdType::Gather: {
        const Entity* n = find(c.target);
        if (!n || !n->alive || !K(D, *n).isNode()) return reject();
        int applied = 0;
        for (EntityId id : ids) {
            Entity& e = *findMut(id);
            if (K(D, e).carry <= 0) continue;
            Order o;
            o.type = OrderType::Gather;
            o.target = c.target;
            o.x = K(D, *n).resource;
            assignOrder(e, o, c.queue);
            ++applied;
        }
        if (!applied) return reject(RejectReason::NoUnits);
        break;
    }
    case CmdType::Attack: {
        const Entity* t = find(c.target);
        if (ids.empty()) return reject(RejectReason::NoUnits);
        if (!t || !t->alive || t->owner == 0 || t->owner == c.player) return reject();
        int applied = 0;
        for (EntityId id : ids) {
            Entity& e = *findMut(id);
            if (K(D, e).attack <= 0) continue;
            Order o;
            o.type = OrderType::Attack;
            o.target = c.target;
            assignOrder(e, o, c.queue);
            ++applied;
        }
        if (!applied) return reject(RejectReason::NoUnits);
        break;
    }
    case CmdType::Build: {
        std::vector<EntityId> builders;
        for (EntityId id : ids)
            if (K(D, *find(id)).canBuild) builders.push_back(id);
        if (builders.empty()) return reject(RejectReason::NoUnits);
        if (c.target != 0) {
            // Help build (or resume) an existing foundation.
            const Entity* f = find(c.target);
            if (!f || !f->alive || f->owner != c.player || f->built) return reject();
            for (EntityId id : builders) {
                Order o;
                o.type = OrderType::Construct;
                o.target = c.target;
                assignOrder(*findMut(id), o, c.queue);
            }
            break;
        }
        if (c.kind >= D.kinds.size() || !D.kinds[c.kind].isBuilding()) return reject();
        const KindDef& kd = D.kinds[c.kind];
        if (int32_t pp = placeProblem(c.player, c.kind, c.x, c.y); pp != PLACE_OK)
            return reject(RejectReason::BadPlacement, pp);
        if (!affordable(kd)) return rejectCost(kd);
        charge(kd);
        EntityId fid = spawn(c.kind, c.player, c.x, c.y, kd.buildTicks == 0);
        for (EntityId id : builders) {
            Entity& e = *findMut(id);  // look up after spawn (vector may grow)
            Order o;
            o.type = OrderType::Construct;
            o.target = fid;
            assignOrder(e, o, c.queue);
        }
        break;
    }
    case CmdType::Train: {
        Entity* b = findMut(c.target);
        if (!b || !b->alive || b->owner != c.player || !K(D, *b).isBuilding()) return reject();
        if (!b->built) return reject(RejectReason::NotBuilt);
        const KindDef& bk = K(D, *b);
        if (std::find(bk.trains.begin(), bk.trains.end(), c.kind) == bk.trains.end())
            return reject(RejectReason::CantTrain);
        if (int(b->trainQ.size()) >= MAX_TRAIN_QUEUE) return reject(RejectReason::QueueFull);
        const KindDef& uk = D.kinds[c.kind];
        if (!affordable(uk)) return rejectCost(uk);
        charge(uk);
        b->trainQ.push_back({c.kind, uk.trainTicks});
        break;
    }
    case CmdType::Trade: {
        // Convert resources at a built Conversion Depot (SRS-TRD-001).
        const Entity* b = find(c.target);
        if (!b || !b->alive || b->owner != c.player || !K(D, *b).isBuilding() || !K(D, *b).canTrade)
            return reject();
        if (!b->built) return reject(RejectReason::NotBuilt);
        const int32_t from = c.x, to = c.y;
        const int32_t lots = c.kind;  // c.kind is uint16_t, so 0..65535
        if (from < 0 || from >= NUM_RES || to < 0 || to >= NUM_RES || from == to || lots < 1)
            return reject();
        const int64_t inTotal = int64_t(lots) * D.tradeLot;
        if (P.stock[from] < inTotal) {
            int32_t miss[NUM_RES] = {0, 0, 0, 0};
            miss[from] = int32_t(inTotal - P.stock[from]);
            return reject(RejectReason::CantAfford, miss[0], miss[1], miss[2], miss[3]);
        }
        const int64_t out = inTotal * D.tradeValue[from] * (100 - D.tradeFeePct) /
                            (int64_t(D.tradeValue[to]) * 100);
        if (out < 1) return reject();  // trade too small to yield anything
        P.stock[from] -= int32_t(inTotal);
        P.stock[to] += int32_t(out);
        break;
    }
    }
    ++stats_.commandsApplied;
}

void World::assignOrder(Entity& e, const Order& o, bool queue) {
    if (queue && e.order.type != OrderType::Idle) {
        if (e.queue.size() < 8) e.queue.push_back(o);
        return;
    }
    e.queue.clear();
    stopMoving(e);
    e.order = o;
    e.stuckCount = 0;
    e.waitUntil = 0;  // a new order starts at once, from no fixed side
    e.approachTarget = 0;
    if (o.type != OrderType::Move) e.moveGroup = 0;
    if (o.type == OrderType::Move || o.type == OrderType::AttackMove) startMove(e, Goal::tile(o.x, o.y));
}

void World::finishOrder(Entity& e) {
    stopMoving(e);
    e.stuckCount = 0;
    e.waitUntil = 0;
    e.approachTarget = 0;
    if (!e.queue.empty()) {
        Order o = e.queue.front();
        e.queue.erase(e.queue.begin());
        e.order = o;
        e.moveGroup = 0;
        if (o.type == OrderType::Move || o.type == OrderType::AttackMove)
            startMove(e, Goal::tile(o.x, o.y));
    } else {
        e.order = Order{};
        e.moveGroup = 0;
    }
}

void World::startMove(Entity& e, const Goal& goal) {
    e.pathGoal = goal;
    e.path.clear();
    e.pathIdx = 0;
    e.moving = true;
    e.arrived = false;
    e.progressAnchor = e.pos;
    e.progressTimer = 0;
    e.steerTx = e.steerTy = -1;
    int ux = tileOf(e.pos.x), uy = tileOf(e.pos.y);
    if (e.moveGroup && !goal.ring && grid_.passable(goal.x0, goal.y0) &&
        pf_.region(grid_, ux, uy) != 0 &&
        pf_.region(grid_, ux, uy) == pf_.region(grid_, goal.x0, goal.y0)) {
        e.useFlow = true;
        e.flowGx = goal.x0;
        e.flowGy = goal.y0;
        e.needPath = false;
    } else {
        e.useFlow = false;
        e.needPath = true;
    }
}

// Group moves: give every unit its own destination point on a lattice
// around the goal, nearest units to the nearest points, so the group ends
// spread out instead of all pushing toward one tile (SRS-MOV-006).
void World::assignSlots(const std::vector<EntityId>& ids, int gx, int gy) {
    int32_t maxR = 0;
    for (EntityId id : ids) maxR = std::max(maxR, K(*data_, *find(id)).radius);
    const int32_t sp = 2 * maxR + TILE_SUB / 16;
    const Vec2 gc = tileCenterVec(gx, gy);
    const int goalRegion = pf_.region(grid_, gx, gy);
    if (goalRegion == 0) return;
    // Rows and columns counted from the owner's side, and no slot on a
    // tile edge (see offEdge): a mirrored group gets mirrored slots.
    const Frame fr = frameOf(find(ids[0])->owner);
    int k = 1;
    while (int64_t(2 * k + 1) * (2 * k + 1) < int64_t(ids.size()) * 3 && k < 64) ++k;
    struct Pt {
        int64_t d;
        int32_t j, i;
        Vec2 p;
    };
    std::vector<Pt> pts;
    for (int32_t j = -k; j <= k; ++j)
        for (int32_t i = -k; i <= k; ++i) {
            Vec2 p{gc.x + i * fr.sx * sp, gc.y + j * fr.sy * sp};
            if (p.x % TILE_SUB == 0) p.x += fr.sx;
            if (p.y % TILE_SUB == 0) p.y += fr.sy;
            if (p.x < maxR || p.y < maxR) continue;
            int tx = tileOf(p.x), ty = tileOf(p.y);
            if (pf_.region(grid_, tx, ty) != goalRegion) continue;
            // The body must fit: no blocked tile within maxR of the point.
            bool fits = true;
            for (int yy = ty - 1; yy <= ty + 1 && fits; ++yy)
                for (int xx = tx - 1; xx <= tx + 1; ++xx) {
                    if (grid_.passable(xx, yy)) continue;
                    Vec2 c{clampI(p.x, xx * TILE_SUB, xx * TILE_SUB + TILE_SUB),
                           clampI(p.y, yy * TILE_SUB, yy * TILE_SUB + TILE_SUB)};
                    if (dist2(p, c) < int64_t(maxR) * maxR) {
                        fits = false;
                        break;
                    }
                }
            if (fits) pts.push_back({dist2(p, gc), j, i, p});
        }
    std::sort(pts.begin(), pts.end(), [](const Pt& a, const Pt& b) {
        if (a.d != b.d) return a.d < b.d;
        if (a.j != b.j) return a.j < b.j;
        return a.i < b.i;
    });
    std::vector<std::pair<int64_t, EntityId>> order;
    for (EntityId id : ids) order.push_back({dist2(find(id)->pos, gc), id});
    std::sort(order.begin(), order.end());
    for (size_t n = 0; n < order.size(); ++n) {
        Entity& e = *findMut(order[n].second);
        e.hasSlot = n < pts.size() && e.useFlow;
        if (e.hasSlot) e.slot = pts[n].p;
    }
}

void World::stopMoving(Entity& e) {
    e.moving = false;
    e.needPath = false;
    e.useFlow = false;
    e.hasSlot = false;
    e.path.clear();
    e.pathIdx = 0;
}

// A concede (round 6, Bill): the AI's mop-up concede was a command no
// one saw, so the end card said every enemy was destroyed while its
// yard still stood. Now it is listed (conceded(), the end line's
// " conceded=") and told: a Conceded story line (id = the player) and
// a message. Neither is hashed, so no hash changes.
void World::noteConcede(int p) {
    conceded_.push_back(uint8_t(p));
    bool hall = false;
    for (auto& e : ents_) {
        if (!e.alive || int(e.owner) != p || !e.built) continue;
        const KindDef& kd = K(*data_, e);
        if (!kd.isBuilding()) continue;
        for (auto t : kd.trains)
            if (data_->kinds[t].carry > 0) hall = true;
    }
    std::string name = playerName(p);
    if (name.empty()) name = "Player " + std::to_string(p);
    StoryLine c;
    c.type = StoryType::Conceded;
    c.id = std::to_string(p);
    c.text = name;
    story_.push_back(c);
    StoryLine m;
    m.type = StoryType::Message;
    m.text = name + (hall ? " concede." : " concede: with their hall gone they cannot rebuild.");
    story_.push_back(m);
}

std::string World::concededText() const {
    if (conceded_.empty()) return std::string();
    std::string s = " conceded=";
    for (size_t i = 0; i < conceded_.size(); ++i)
        s += (i ? "," : "") + std::to_string(conceded_[i]);
    return s;
}

// ----------------------------------------------------------------- tick

void World::step() {
    events_.clear();
    story_.clear();
    applyCommands();
    servicePaths();
    updateUnits();
    separate();
    resolveTerrain();
    updateBuildings();
    removeDead();
    if (scen_.present) runTriggers();
    if (hasWeather()) updateWeather();
    updateFog();
    checkVictory();
    hash_ = computeHash();
    ++tick_;
}

void World::servicePaths() {
    // Each player has its own budget and cursor: requests are served
    // round-robin from just after that player's last unit served. One
    // shared budget let whichever player's units came first by ID get
    // their routes a tick earlier when it ran out (mirrored starts
    // drifted apart).
    if (pathCursors_.size() != players_.size()) pathCursors_.assign(players_.size(), 0);
    std::vector<int> budget(players_.size(), PATH_BUDGET_PER_PLAYER);
    const size_t n = ents_.size();
    for (size_t p = 1; p < players_.size(); ++p) {
        size_t start = size_t(std::upper_bound(ents_.begin(), ents_.end(), pathCursors_[p],
                                               [](EntityId v, const Entity& e) { return v < e.id; }) -
                              ents_.begin());
        for (size_t k = 0; k < n && budget[p] > 0; ++k) {
            Entity& e = ents_[(start + k) % n];
            if (!e.alive || !e.needPath || size_t(e.owner) != p) continue;
            --budget[p];
            pathCursors_[p] = e.id;
            int ux = tileOf(e.pos.x), uy = tileOf(e.pos.y);
            if (!pf_.findPath(grid_, ux, uy, e.pathGoal, e.path, K(*data_, e).radius,
                              frameOf(e.owner)))
                continue;  // retry next tick
            // Already in a goal tile: still walk to its centre, which is
            // always within reach of the target (ring goals).
            if (e.path.empty()) e.path.push_back(tileCenterVec(ux, uy));
            e.needPath = false;
            e.pathIdx = 0;
            e.pathVersion = grid_.version;
        }
    }
}

const Entity* World::nearestDropoff(const Entity& u, int res) const {
    const Entity* best = nullptr;
    int64_t bd = INT64_MAX;
    for (auto& b : ents_) {
        if (!b.alive || b.owner != u.owner || !b.built) continue;
        const KindDef& kd = K(*data_, b);
        if (!kd.isBuilding() || !(kd.dropoffMask & (1u << res))) continue;
        int64_t d = dist2(u.pos, b.pos);
        if (d < bd) {
            bd = d;
            best = &b;
        }
    }
    return best;
}

// Nearest live node of resource `res` within maxTiles of u that u can
// actually reach (a walkable tile touching it is in u's region).
const Entity* World::nearestNode(const Entity& u, int res, int32_t maxTiles) {
    const Entity* best = nullptr;
    int64_t lim = int64_t(maxTiles) * TILE_SUB;
    int64_t bd = lim * lim + 1;
    for (auto& n : ents_) {
        if (!n.alive || n.id == u.order.target) continue;
        const KindDef& kd = K(*data_, n);
        if (!kd.isNode() || kd.resource != res) continue;
        // Only nodes the owner has seen: a retarget must not walk a worker
        // to (and so reveal) a node in the dark (round 3, Peggy N5).
        if (u.owner && !explored(u.owner, n.tx, n.ty)) continue;
        int64_t d = dist2(u.pos, n.pos);
        if (d < bd && canReach(u, n)) {
            bd = d;
            best = &n;
        }
    }
    return best;
}

bool World::canReach(const Entity& u, const Entity& t) {
    const int ur = pf_.region(grid_, tileOf(u.pos.x), tileOf(u.pos.y));
    if (ur == 0) return true;  // unit not on a walkable tile: do not judge
    const int s = K(*data_, t).isUnit() ? 1 : K(*data_, t).size;
    const int x0 = t.tx - 1, y0 = t.ty - 1, x1 = t.tx + s, y1 = t.ty + s;
    for (int y = y0; y <= y1; ++y)
        for (int x = x0; x <= x1; ++x) {
            if (x != x0 && x != x1 && y != y0 && y != y1) continue;
            if (grid_.passable(x, y) && pf_.region(grid_, x, y) == ur) return true;
        }
    return false;
}

bool World::inContact(const Entity& u, const Entity& t, int32_t extra) const {
    const KindDef& tk = K(*data_, t);
    if (tk.isUnit()) {
        int32_t d = isqrt32(dist2(u.pos, t.pos));
        return d - K(*data_, u).radius - tk.radius <= extra + UNIT_SLACK;
    }
    return distToRect(u.pos, t.tx, t.ty, tk.size) <= CONTACT + extra;
}

void World::kill(Entity& e) {
    if (!e.alive) return;
    e.alive = false;
    e.hp = 0;
    if (e.owner > 0 && e.owner < lost_.size()) ++lost_[e.owner][e.kind];
    if (!K(*data_, e).isUnit()) setOccupied(e, 0);
}

// Two of a player's workers both busy gathering or returning, at least
// one of them standing (working the node): they slip past each other
// instead of colliding (round 3, Peggy N1: a returning worker boxed in
// by two teammates working the same node could never get out).
static bool workersPass(const GameData& D, const Entity& a, const Entity& b) {
    auto busy = [&](const Entity& e) {
        return D.kinds[e.kind].carry > 0 &&
               (e.order.type == OrderType::Gather || e.order.type == OrderType::Return);
    };
    return a.owner == b.owner && busy(a) && busy(b);
}

// b is a teammate of a standing about with nothing to do.
static bool idleMate(const Entity& a, const Entity& b) {
    return a.owner == b.owner && !b.moving && !b.needPath && b.order.type == OrderType::Idle;
}

// a is on its way somewhere and b is a teammate standing at work
// (gathering or building): a walks through b, as workers pass each
// other (round 5, Peggy R4-N1: a soldier stood for minutes behind three
// workers stacked on a node, with the node on its other side).
static bool passWorker(const Entity& a, const Entity& b) {
    return a.owner == b.owner && (a.moving || a.needPath) && !b.moving && !b.needPath &&
           (b.order.type == OrderType::Gather || b.order.type == OrderType::Construct);
}

void World::buildUnitIndex() {
    const int W = grid_.w, H = grid_.h;
    nbStart_.assign(size_t(W) * H + 1, 0);
    std::vector<int32_t> cellOf(ents_.size(), -1);
    size_t n = 0;
    for (size_t i = 0; i < ents_.size(); ++i) {
        const Entity& e = ents_[i];
        if (!e.alive || !K(*data_, e).isUnit()) continue;
        int cx = clampI(tileOf(e.pos.x), 0, W - 1), cy = clampI(tileOf(e.pos.y), 0, H - 1);
        cellOf[i] = cy * W + cx;
        ++nbStart_[size_t(cellOf[i]) + 1];
        ++n;
    }
    for (size_t c = 1; c < nbStart_.size(); ++c) nbStart_[c] += nbStart_[c - 1];
    nbCells_.assign(n, 0);
    std::vector<int32_t> fill(nbStart_.begin(), nbStart_.end() - 1);
    for (size_t i = 0; i < ents_.size(); ++i)
        if (cellOf[i] >= 0) nbCells_[size_t(fill[size_t(cellOf[i])]++)] = int32_t(i);
}

// The nearest unit in the way of e moving along (dx, dy) (length len):
// ahead of it, on a collision course, closer than a quarter tile past
// touching, and not beyond the point it is heading for. Its own order
// target does not count (it wants to reach that one).
const Entity* World::blockerAhead(const Entity& e, int64_t dx, int64_t dy, int32_t len) const {
    const int W = grid_.w, H = grid_.h;
    const int32_t ra = K(*data_, e).radius;
    const int cx = tileOf(e.pos.x), cy = tileOf(e.pos.y);
    const Entity* best = nullptr;
    int64_t bestF = INT64_MAX;
    for (int ny = cy - 1; ny <= cy + 1; ++ny)
        for (int nx = cx - 1; nx <= cx + 1; ++nx) {
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            const int c = ny * W + nx;
            for (int32_t s = nbStart_[size_t(c)]; s < nbStart_[size_t(c) + 1]; ++s) {
                const Entity& b = ents_[size_t(nbCells_[size_t(s)])];
                if (b.id == e.id || !b.alive || b.id == e.order.target) continue;
                if (workersPass(*data_, e, b) || idleMate(e, b)) continue;  // shoved aside
                if (passWorker(e, b)) continue;  // walked through
                // A teammate already standing at the same job (attacking
                // or building the same thing): squeeze in beside it, as
                // before round 3, rather than swerve away from the
                // target (round 4: fewer melee units reached a hall).
                if (!b.moving && b.owner == e.owner && e.order.target &&
                    b.order.target == e.order.target && b.order.type == e.order.type)
                    continue;
                const int32_t R = ra + K(*data_, b).radius;
                const int64_t rx = int64_t(b.pos.x) - e.pos.x, ry = int64_t(b.pos.y) - e.pos.y;
                const int64_t fwd = (rx * dx + ry * dy) / len;
                if (fwd <= 0 || fwd > R + TILE_SUB / 4 || fwd > len + K(*data_, b).radius) continue;
                const int64_t lat = (dx * ry - dy * rx) / len;
                if (lat >= R || lat <= -R) continue;
                if (fwd < bestF || (fwd == bestF && best && b.id < best->id)) {
                    bestF = fwd;
                    best = &b;
                }
            }
        }
    return best;
}

void World::updateUnits() {
    pendingDamage_.clear();
    buildUnitIndex();
    // Two phases, so no unit acts on another's half-updated state: every
    // unit decides (orders, attacks) on the positions of the tick start,
    // then every unit steers against the positions before anyone moved,
    // and the moves land together. Updating one by one in ID order let
    // one player's units (lower IDs where both trained at once) see the
    // other's moves a tick early: mirrored starts drifted apart.
    for (size_t i = 0; i < ents_.size(); ++i) {
        Entity& e = ents_[i];
        if (!e.alive || !K(*data_, e).isUnit()) continue;
        updateUnit(e);
    }
    std::vector<std::pair<size_t, Vec2>> moved;
    for (size_t i = 0; i < ents_.size(); ++i) {
        Entity& e = ents_[i];
        if (!e.alive || !e.moving || !K(*data_, e).isUnit()) continue;
        const Vec2 p0 = e.pos;
        steerUnit(e);
        if (e.pos.x != p0.x || e.pos.y != p0.y) {
            moved.push_back({i, e.pos});
            e.pos = p0;
        }
    }
    for (auto& [i, p] : moved) ents_[i].pos = p;
    for (auto& [id, dmg] : pendingDamage_) {
        Entity* t = findMut(id);
        if (!t || !t->alive) continue;
        t->hp -= dmg;
        lastFight_ = tick_;
        if (t->hp <= 0) kill(*t);
    }
}

void World::updateUnit(Entity& e) {
    const GameData& D = *data_;
    const KindDef& kd = K(D, e);
    if (e.cooldown > 0) --e.cooldown;

    // Give up on the current order and record it for the player.
    int giveCause = 0;  // GaveUp b: 0 no path, 2 every side blocked
    auto gaveUp = [&](Entity& u, EntityId target) {
        Event ev;
        ev.b = giveCause;
        ev.type = EventType::GaveUp;
        ev.player = u.owner;
        ev.cmd = uint8_t(u.order.type);
        ev.unit = u.id;
        ev.target = target;
        events_.push_back(ev);
        finishOrder(u);
    };

    // Walk toward a goal unless already doing so; give up after repeated
    // arrivals without contact. Returns false when giving up.
    auto ensureMove = [&](const Goal& goal) -> bool {
        bool same = sameGoal(goal, e.pathGoal);
        if (e.moving || e.needPath) {
            if (!same) startMove(e, goal);
            // Backstop: walking without getting anywhere for ~10 s also
            // ends the order, arrived or not (a jammed crowd never
            // "arrives").
            else if (e.stuckCount >= NO_PROGRESS_LIMIT) return false;
            return true;
        }
        if (same && e.arrived) {
            if (++e.stuckCount > 3) return false;
        }
        startMove(e, goal);
        return true;
    };

    // ensureMove gave up on the way to t. If t can still be reached (a
    // crowd is in the way, not terrain), wait a moment and plan again:
    // returns true. Only a target that is truly cut off returns false,
    // and the order then gives up "no path" (round 4, Peggy R3-N1: the
    // 10 s backstop made the back of an attacking crowd quit).
    auto blockedRetry = [&](Entity& t) -> bool {
        if (!canReach(e, t)) return false;
        stopMoving(e);
        e.stuckCount = 0;
        e.waitUntil = tick_ + BLOCKED_WAIT;
        const KindDef& tk = K(D, t);
        // Far from the target (round 5, Peggy R4-N1) the jam is on the
        // way, not at the target: another side of the target changes
        // nothing there, so only wait and plan again.
        const bool near = distToRect(e.pos, t.tx, t.ty, tk.size) <= NEAR_TARGET;
        if (!tk.isUnit() && near) {
            // Try another side: the walkable side tile (not a corner,
            // which is too far to touch from) in the unit's region with
            // the fewest units on it, nearest first, not the tile it is
            // on now and not the one it tried last.
            const int s = tk.size;
            const int ur = pf_.region(grid_, tileOf(e.pos.x), tileOf(e.pos.y));
            const int ex = tileOf(e.pos.x), ey = tileOf(e.pos.y);
            int64_t best = INT64_MAX;
            uint32_t bestTie = 0;
            int bx = -1, by = -1;
            for (int pass = 0; pass < 2 && bx < 0; ++pass)
            for (int y = t.ty - 1; y <= t.ty + s; ++y)
                for (int x = t.tx - 1; x <= t.tx + s; ++x) {
                    bool sideX = x == t.tx - 1 || x == t.tx + s;
                    bool sideY = y == t.ty - 1 || y == t.ty + s;
                    if (sideX == sideY) continue;  // inside, or a corner
                    if (!grid_.passable(x, y)) continue;
                    if (ur && pf_.region(grid_, x, y) != ur) continue;
                    if (x == ex && y == ey) continue;
                    if (pass == 0 && e.approachTarget == t.id && x == e.approachX &&
                        y == e.approachY)
                        continue;  // the one it tried last, unless it is the only one
                    int64_t crowd = 0;
                    for (auto& o : ents_)
                        if (o.alive && o.id != e.id && K(D, o).isUnit() &&
                            tileOf(o.pos.x) == x && tileOf(o.pos.y) == y)
                            ++crowd;
                    Vec2 c{x * TILE_SUB + TILE_SUB / 2, y * TILE_SUB + TILE_SUB / 2};
                    // Exact ties are broken by a hash of the unit, the
                    // tile and the tick, not by scan order: scan order
                    // favours one side of a mirrored map (see path.cpp).
                    int64_t score = crowd * (int64_t(1) << 40) + dist2(e.pos, c);
                    uint32_t th = (e.id * 2654435761u) ^ (uint32_t(x) * 40503u) ^
                                  (uint32_t(y) * 9973u * 65537u) ^ (tick_ * 2246822519u);
                    th ^= th >> 15;
                    th *= 2246822519u;
                    th ^= th >> 13;
                    if (score < best || (score == best && th < bestTie)) {
                        bestTie = th;
                        best = score;
                        bx = x;
                        by = y;
                    }
                }
            if (bx < 0) {
                // Reachable, but no side tile to stand on (only corners,
                // or the one it is on without touching): give up, and
                // say that it is blocked rather than "no path".
                giveCause = 2;
                return false;
            }
            e.approachTarget = t.id;
            e.approachX = int16_t(bx);
            e.approachY = int16_t(by);
        }
        return true;
    };
    // Where to walk to reach building or node t: its chosen side tile if
    // an earlier try was blocked, else anywhere around it.
    auto approach = [&](const Entity& t) -> Goal {
        if (e.approachTarget == t.id) return Goal::tile(e.approachX, e.approachY);
        return Goal::around(t.tx, t.ty, K(D, t).size);
    };
    // Still waiting after being blocked (see blockedRetry).
    const bool waiting = tick_ < e.waitUntil;

    // The nearest enemy in sight it can reach or hit from here (idle
    // soldiers and attack-moves). unitsFirst: any unit before any building.
    auto acquire = [&](bool unitsFirst) -> const Entity* {
        int64_t lim = int64_t(sightOf(kd)) * TILE_SUB;
        int64_t bd = lim * lim + 1, bk = 0;
        bool bestUnit = false;
        const Entity* best = nullptr;
        for (auto& t : ents_) {
            if (!t.alive || t.owner == 0 || t.owner == e.owner) continue;
            if (t.id == e.avoidTarget && tick_ < e.avoidUntil) continue;
            if (e.owner == 1 && civil(t.owner)) continue;  // townsfolk ("civil")
            if (!seesPoint(e.owner, t.pos)) continue;
            int64_t d = dist2(e.pos, t.pos);
            const bool unit = unitsFirst && K(D, t).isUnit();
            if (unitsFirst && bestUnit && !unit) continue;
            // A unit beats any building (attack-move); else the nearest.
            const bool promote = unit && !bestUnit;
            // Equal distance: the first in this unit's frame (ID order
            // would favour one player's mirrored targets).
            int64_t k = frameKey(e.owner, t.pos);
            if (!promote && (d > bd || (d == bd && k >= bk))) continue;
            // Only targets it can walk to or already hit from here (an
            // unreachable one made it give up and re-acquire forever:
            // Peggy N3).
            if (inContact(e, t, kd.range) || canReach(e, t)) {
                bd = d;
                bk = k;
                best = &t;
                bestUnit = unit;
            }
        }
        return best;
    };
    switch (e.order.type) {
    case OrderType::Idle: {
        if (kd.attack <= 0 || kd.carry > 0 || kd.sight <= 0) break;
        if (tick_ % 8 != 0) break;  // same tick for all: ID phases broke mirroring
        const Entity* best = acquire(false);
        if (best) {
            e.order = Order{OrderType::Attack, best->id, 0, 0, true};
        }
        break;
    }
    case OrderType::AttackMove: {
        if (kd.attack > 0 && kd.carry == 0 && kd.sight > 0 && tick_ % 8 == 0) {
            if (const Entity* best = acquire(true)) {
                // Fight it; the walk waits at the front of the queue.
                e.queue.insert(e.queue.begin(), e.order);
                stopMoving(e);
                e.order = Order{OrderType::Attack, best->id, 0, 0, true};
                break;
            }
        }
        if (!e.moving && !e.needPath) finishOrder(e);
        break;
    }
    case OrderType::Move:
        if (!e.moving && !e.needPath) finishOrder(e);
        break;
    case OrderType::Gather: {
        Entity* n = findMut(e.order.target);
        int res = e.order.x;
        if (!n || !n->alive) {
            const Entity* rep = nearestNode(e, res, 10);
            if (rep) {
                e.order.target = rep->id;
                stopMoving(e);
            } else if (e.carry > 0) {
                e.order = Order{OrderType::Return, 0, res, 0, false};
                stopMoving(e);
            } else {
                finishOrder(e);
            }
            break;
        }
        if (e.carry > 0 && e.carryKind != res) {
            // Switching resource kinds drops what is carried (genre
            // convention). Keeping it sent workers to deliver a kind that
            // might have no drop-off, then idle, forever.
            e.carry = 0;
            e.gatherAcc = 0;
        }
        if (e.carry > 0 && e.carry >= kd.carry) {
            e.lastNode = n->id;
            e.order = Order{OrderType::Return, 0, res, 0, false};
            stopMoving(e);
            break;
        }
        if (!inContact(e, *n, 0) && !canReach(e, *n)) {
            // No walkable tile touches this node from where the worker
            // stands (e.g. the middle of a block of nodes): switch to the
            // nearest reachable node of the same kind, or give up and say
            // so. Never stand still with a Gather order.
            const Entity* rep = nearestNode(e, res, 16);
            Event ev;
            ev.player = e.owner;
            ev.unit = e.id;
            if (rep) {
                ev.type = EventType::Retargeted;
                ev.target = rep->id;
                ev.a = int32_t(n->id);
                e.order.target = rep->id;
                stopMoving(e);
            } else {
                ev.type = EventType::GaveUp;
                ev.cmd = uint8_t(OrderType::Gather);
                ev.target = n->id;
                finishOrder(e);
            }
            events_.push_back(ev);
            break;
        }
        if (inContact(e, *n, 0)) {
            if (e.moving || e.needPath) stopMoving(e);
            e.stuckCount = 0;
            e.lastNode = n->id;
            e.gatherAcc += kd.gatherRate;
            const int32_t per = 10 * TICKS_PER_SEC;
            while (e.gatherAcc >= per && n->alive && e.carry < kd.carry) {
                e.gatherAcc -= per;
                e.carry += 1;
                e.carryKind = uint8_t(res);
                n->amount -= 1;
                if (n->amount <= 0) kill(*n);
            }
        } else if (waiting) {
            break;
        } else if (!ensureMove(approach(*n))) {
            // Could not get to it (every spot around it taken, or a jam):
            // the nearest other node of the same kind; else wait and try
            // again; give up only if it is cut off.
            const Entity* rep = nearestNode(e, res, 16);
            if (rep) {
                Event ev;
                ev.type = EventType::Retargeted;
                ev.player = e.owner;
                ev.unit = e.id;
                ev.target = rep->id;
                ev.a = int32_t(n->id);
                ev.b = 1;  // crowded, not unreachable
                events_.push_back(ev);
                e.order.target = rep->id;
                stopMoving(e);
                e.stuckCount = 0;
            } else if (!blockedRetry(*n)) {
                gaveUp(e, n->id);
            }
        }
        break;
    }
    case OrderType::Return: {
        if (e.carry <= 0) {
            e.order = Order{OrderType::Gather, e.lastNode, e.order.x, 0, false};
            break;
        }
        const Entity* drop = nearestDropoff(e, e.carryKind);
        if (!drop) {
            finishOrder(e);
            break;
        }
        if (!inContact(e, *drop, 0) && !canReach(e, *drop)) {
            // Cut off from the nearest drop-off (Peggy N2): the nearest
            // one it can walk to, else give up and say so.
            const Entity* alt = nullptr;
            int64_t bd = INT64_MAX;
            for (auto& b : ents_) {
                if (!b.alive || b.owner != e.owner || !b.built) continue;
                const KindDef& bk = K(D, b);
                if (!bk.isBuilding() || !(bk.dropoffMask & (1u << e.carryKind))) continue;
                int64_t d = dist2(e.pos, b.pos);
                if (d < bd && canReach(e, b)) {
                    bd = d;
                    alt = &b;
                }
            }
            if (!alt) {
                gaveUp(e, drop->id);
                break;
            }
            drop = alt;
        }
        if (inContact(e, *drop, 0)) {
            players_[e.owner].stock[e.carryKind] += e.carry;
            players_[e.owner].gathered[e.carryKind] += e.carry;
            e.carry = 0;
            ++stats_.deliveries;
            stopMoving(e);
            e.stuckCount = 0;
            e.order = Order{OrderType::Gather, e.lastNode, e.carryKind, 0, false};
        } else if (waiting) {
            break;
        } else if (!ensureMove(approach(*drop))) {
            Entity* dm = findMut(drop->id);
            if (!blockedRetry(*dm)) gaveUp(e, drop->id);
        }
        break;
    }
    case OrderType::Attack: {
        Entity* t = findMut(e.order.target);
        if (!t || !t->alive) {
            finishOrder(e);
            break;
        }
        // An attack-move hitting a building turns on any unit that comes
        // in sight (units first, as when it chose).
        if (e.order.autoAcquired && !K(D, *t).isUnit() && !e.queue.empty() &&
            e.queue.front().type == OrderType::AttackMove && tick_ % 8 == 0) {
            const Entity* u = acquire(true);
            if (u && K(D, *u).isUnit()) {
                stopMoving(e);
                e.order.target = u->id;
                t = findMut(u->id);
            }
        }
        if (e.order.autoAcquired) {
            int64_t lim = int64_t(kd.sight) * 2 * TILE_SUB;
            if (dist2(e.pos, t->pos) > lim * lim) {
                finishOrder(e);
                break;
            }
        }
        if (inContact(e, *t, kd.range)) {
            if (e.moving || e.needPath) stopMoving(e);
            e.stuckCount = 0;
            if (e.cooldown == 0) {
                e.cooldown = kd.reloadTicks;
                const KindDef& tk = K(D, *t);
                // The roll comes from the match seed, the tick and where
                // the two stand as the attacker's frame sees them, not
                // from a shared stream drawn in ID order: mirrored
                // attackers roll alike (fairness), and the dice stay fair.
                bool hit = kd.accuracy >= 100 ||
                           int32_t(hitRoll(e, *t) % 100u) < kd.accuracy;
                if (hit) {
                    int32_t base = kd.attack - tk.armor;
                    if (base < 1) base = 1;
                    int32_t dmg = base * D.counter(kd.cls, tk.cls) / 100;
                    // Applied after every unit has acted, so two units
                    // striking each other in one tick both land their
                    // blows: no advantage for the lower entity ID.
                    pendingDamage_.push_back({t->id, dmg});
                }
            }
        } else {
            const KindDef& tk = K(D, *t);
            Goal g = tk.isUnit() ? Goal::tile(tileOf(t->pos.x), tileOf(t->pos.y))
                                 : approach(*t);
            bool moving = e.moving || e.needPath;
            // Chasing a unit: re-target at most every 10 ticks.
            if (moving && tk.isUnit() && tick_ % 10 != 0) break;
            if (waiting) break;
            if (!ensureMove(g) && !blockedRetry(*t)) {
                e.avoidTarget = t->id;  // do not auto-acquire it again soon
                e.avoidUntil = tick_ + AVOID_TICKS;
                gaveUp(e, t->id);
            }
        }
        break;
    }
    case OrderType::Construct: {
        Entity* b = findMut(e.order.target);
        if (!b || !b->alive || b->built) {
            if (e.carry > 0 && e.queue.empty()) {
                // Still carrying a load from before (round 3, Peggy):
                // deliver it, which then goes back to the last node,
                // instead of standing idle with it.
                stopMoving(e);
                e.stuckCount = 0;
                e.order = Order{OrderType::Return, 0, e.carryKind, 0, false};
                break;
            }
            finishOrder(e);
            break;
        }
        const KindDef& bk = K(D, *b);
        if (inContact(e, *b, 0)) {
            if (e.moving || e.needPath) stopMoving(e);
            e.stuckCount = 0;
            int32_t bt = bk.buildTicks > 0 ? bk.buildTicks : 1;
            int32_t before = int32_t(int64_t(bk.hp) * b->progress / bt);
            ++b->progress;
            int32_t after = int32_t(int64_t(bk.hp) * b->progress / bt);
            b->hp += after - before;
            if (b->hp > bk.hp) b->hp = bk.hp;
            if (b->progress >= bt) b->built = true;
        } else if (waiting) {
            break;
        } else if (!ensureMove(approach(*b)) && !blockedRetry(*b)) {
            gaveUp(e, b->id);
        }
        break;
    }
    }
}

uint32_t World::hitRoll(const Entity& a, const Entity& t) const {
    const Frame f = frameOf(a.owner);
    const int64_t W = int64_t(grid_.w) * TILE_SUB, H = int64_t(grid_.h) * TILE_SUB;
    auto cx = [&](int32_t x) { return uint64_t(f.sx > 0 ? x : W - x); };
    auto cy = [&](int32_t y) { return uint64_t(f.sy > 0 ? y : H - y); };
    uint64_t z = rng_.state() ^ (uint64_t(tick_) * 0x9E3779B97F4A7C15ULL);
    for (uint64_t v : {cx(a.pos.x), cy(a.pos.y), cx(t.pos.x), cy(t.pos.y)}) {
        z += v + 0x9E3779B97F4A7C15ULL;  // splitmix64 steps
        z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
        z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
        z ^= z >> 31;
    }
    return uint32_t(z >> 32);
}

int64_t World::frameKey(int owner, Vec2 p) const {
    const Frame f = frameOf(owner);
    const int64_t W = int64_t(grid_.w) * TILE_SUB, H = int64_t(grid_.h) * TILE_SUB;
    return (f.sy > 0 ? p.y : H - p.y) * (W + 1) + (f.sx > 0 ? p.x : W - p.x);
}

void World::offEdge(Entity& e) const {
    const Frame f = frameOf(e.owner);
    if (e.pos.x % TILE_SUB == 0) e.pos.x += f.sx;
    if (e.pos.y % TILE_SUB == 0) e.pos.y += f.sy;
}

void World::steerUnit(Entity& e) {
    if (e.needPath) return;
    const KindDef& kd = K(*data_, e);
    int ux = tileOf(e.pos.x), uy = tileOf(e.pos.y);
    Vec2 target;
    bool finalLeg = false;
    if (e.useFlow) {
        Vec2 gc = tileCenterVec(e.flowGx, e.flowGy);
        if (e.hasSlot) {
            if (dist2(e.pos, e.slot) <= int64_t(speedOf(kd)) * speedOf(kd)) {
                e.pos = e.slot;
                offEdge(e);
                stopMoving(e);
                e.arrived = true;
                return;
            }
        } else if (dist2(e.pos, gc) <= int64_t(TILE_SUB / 2) * (TILE_SUB / 2)) {
            stopMoving(e);
            e.arrived = true;
            return;
        }
        if (e.hasSlot && (ux != e.steerTx || uy != e.steerTy || e.pathVersion != grid_.version) &&
            Pathfinder::thickClear(grid_, e.pos, e.slot, kd.radius)) {
            // Own destination in plain view: go straight to it.
            e.steerTx = ux;
            e.steerTy = uy;
            e.pathVersion = grid_.version;
            e.steer = e.slot;
            target = e.slot;
        } else if (!e.hasSlot && ux == e.flowGx && uy == e.flowGy) {
            target = gc;
            finalLeg = true;
        } else {
            if (ux != e.steerTx || uy != e.steerTy || e.pathVersion != grid_.version) {
                const FlowField& f = pf_.flow(grid_, e.flowGx, e.flowGy, tick_);
                int ox, oy;
                if (!Pathfinder::flowSteer(grid_, f, e.pos, kd.radius, ox, oy, frameOf(e.owner))) {
                    e.useFlow = false;  // pushed off the field: plan with A*
                    e.needPath = true;
                    return;
                }
                e.steerTx = ux;
                e.steerTy = uy;
                e.pathVersion = grid_.version;
                e.steer = tileCenterVec(ox, oy);
                if (ox == e.flowGx && oy == e.flowGy) e.steer = gc;
            }
            target = e.steer;
        }
    } else {
        if (e.pathIdx >= e.path.size()) {
            stopMoving(e);
            e.arrived = true;
            return;
        }
        if (e.pathVersion != grid_.version) {
            // Map changed: re-plan if the remaining route is blocked.
            int px = ux, py = uy;
            for (size_t i = e.pathIdx; i < e.path.size(); ++i) {
                int wx = tileOf(e.path[i].x), wy = tileOf(e.path[i].y);
                if (!Pathfinder::lineClear(grid_, px, py, wx, wy)) {
                    e.needPath = true;
                    return;
                }
                px = wx;
                py = wy;
            }
            e.pathVersion = grid_.version;
        }
        target = e.path[e.pathIdx];
        finalLeg = size_t(e.pathIdx) + 1 == e.path.size();
    }

    int64_t d2 = dist2(e.pos, target);
    int32_t len = isqrt32(d2);
    const int32_t spd = speedOf(kd);
    if (len <= spd) {
        e.pos = target;
        offEdge(e);
        if (!e.useFlow) {
            ++e.pathIdx;
            if (e.pathIdx >= e.path.size()) {
                stopMoving(e);
                e.arrived = true;
                return;
            }
        } else if (finalLeg) {
            stopMoving(e);
            e.arrived = true;
            return;
        } else {
            e.steerTx = -1;  // re-steer next tick
        }
    } else if (len > 0) {
        int64_t dx = int64_t(target.x) - e.pos.x, dy = int64_t(target.y) - e.pos.y;
        // Steer around a unit in the way (round 3, Peggy N1: two workers
        // nose to nose pushed each other to a standstill forever). Pass
        // it on the side it is not on; if it is dead ahead, keep right
        // (two units meeting head-on then both swerve to their own right
        // and pass). A side with a wall is not taken.
        if (const Entity* b = blockerAhead(e, dx, dy, len)) {
            const int64_t ux = dx * 256 / len, uy = dy * 256 / len;
            const int64_t rx = int64_t(b->pos.x) - e.pos.x, ry = int64_t(b->pos.y) - e.pos.y;
            const int64_t lat = (dx * ry - dy * rx) / len;  // > 0: on our right
            const int32_t R = kd.radius + K(*data_, *b).radius;
            // Dead ahead: keep right, as the frame sees it (a mirrored
            // start keeps left, so mirrored units pass alike).
            const Frame fr = frameOf(e.owner);
            int side = lat > R / 8 ? -1 : lat < -R / 8 ? 1 : fr.sx * fr.sy;
            const int64_t fwd = (rx * dx + ry * dy) / len;
            // 60 degrees off course, 80 when already touching.
            const int64_t c = fwd < R ? 44 : 128, s = fwd < R ? 252 : 222;
            // A side is open if the unit fits along the swerve for a body
            // length (a side that runs into a wall or a node is not taken).
            auto swerve = [&](int sd, int64_t& ox, int64_t& oy) {
                ox = (ux * c - sd * uy * s) / 256;
                oy = (uy * c + sd * ux * s) / 256;
                const int64_t reach = R + TILE_SUB / 4;
                Vec2 to{int32_t(e.pos.x + ox * reach / 256), int32_t(e.pos.y + oy * reach / 256)};
                return Pathfinder::thickClear(grid_, e.pos, to, kd.radius);
            };
            int64_t ox, oy;
            bool ok = swerve(side, ox, oy);
            if (!ok) {
                side = -side;
                ok = swerve(side, ox, oy);
            }
            if (ok) {
                dx = ox;
                dy = oy;
                len = 256;
            }
        }
        e.pos.x += int32_t(dx * spd / len);
        e.pos.y += int32_t(dy * spd / len);
        offEdge(e);
    }

    // Stuck detection: still within half a tile of where it was at the
    // last sign of progress, checked every 40 ticks. (The anchor stays
    // put while stuck, so jostling back and forth in a jam is not
    // progress: round 3, Peggy N1.)
    if (++e.progressTimer >= 40) {
        e.progressTimer = 0;
        bool stuck = dist2(e.pos, e.progressAnchor) < int64_t(TILE_SUB / 2) * (TILE_SUB / 2);
        if (!stuck) {
            e.progressAnchor = e.pos;
            e.stuckCount = 0;
        } else if (++e.stuckCount >= 3 &&
                   (e.order.type == OrderType::Move || e.order.type == OrderType::AttackMove)) {
            stopMoving(e);
            e.arrived = true;
        } else if (!e.useFlow) {
            e.needPath = true;
        }
    }
}

void World::separate() {
    const int W = grid_.w, H = grid_.h;
    // Bucket units by tile (counting sort keeps ID order inside a cell).
    std::vector<int32_t> unitIdx;
    for (size_t i = 0; i < ents_.size(); ++i)
        if (ents_[i].alive && K(*data_, ents_[i]).isUnit()) unitIdx.push_back(int32_t(i));
    std::vector<int32_t> cellStart(size_t(W) * H + 1, 0);
    std::vector<int32_t> cellOf(unitIdx.size());
    for (size_t k = 0; k < unitIdx.size(); ++k) {
        const Entity& e = ents_[size_t(unitIdx[k])];
        int cx = clampI(tileOf(e.pos.x), 0, W - 1), cy = clampI(tileOf(e.pos.y), 0, H - 1);
        cellOf[k] = cy * W + cx;
        ++cellStart[size_t(cellOf[k]) + 1];
    }
    for (size_t c = 1; c < cellStart.size(); ++c) cellStart[c] += cellStart[c - 1];
    std::vector<int32_t> cells(unitIdx.size());
    {
        std::vector<int32_t> fill(cellStart.begin(), cellStart.end() - 1);
        for (size_t k = 0; k < unitIdx.size(); ++k) cells[size_t(fill[size_t(cellOf[k])]++)] = int32_t(k);
    }

    std::vector<int64_t> px(unitIdx.size(), 0), py(unitIdx.size(), 0);
    std::vector<uint8_t> arrive(unitIdx.size(), 0);

    for (size_t a = 0; a < unitIdx.size(); ++a) {
        const Entity& ea = ents_[size_t(unitIdx[a])];
        const int32_t ra = K(*data_, ea).radius;
        int cx = cellOf[a] % W, cy = cellOf[a] / W;
        for (int ny = cy - 1; ny <= cy + 1; ++ny)
            for (int nx = cx - 1; nx <= cx + 1; ++nx) {
                if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
                int c = ny * W + nx;
                for (int32_t s = cellStart[size_t(c)]; s < cellStart[size_t(c) + 1]; ++s) {
                    size_t b = size_t(cells[size_t(s)]);
                    if (b <= a) continue;  // each pair once, a < b by ID order
                    const Entity& eb = ents_[size_t(unitIdx[b])];
                    if (workersPass(*data_, ea, eb)) continue;
                    if (passWorker(ea, eb) || passWorker(eb, ea)) continue;
                    const int32_t R = ra + K(*data_, eb).radius;
                    int64_t dx = int64_t(eb.pos.x) - ea.pos.x, dy = int64_t(eb.pos.y) - ea.pos.y;
                    int64_t d2 = dx * dx + dy * dy;
                    if (d2 >= int64_t(R) * R) continue;
                    int32_t d = isqrt32(d2);
                    int64_t ux, uy;
                    if (d == 0) {
                        // Stacked exactly (a new unit on the spawn tile):
                        // the later one steps diagonally forward in its
                        // owner's frame, so mirrored players split alike.
                        const Frame fa = frameOf(ea.owner);
                        ux = 181 * fa.sx;
                        uy = 181 * fa.sy;
                    } else {
                        ux = dx * 256 / d;
                        uy = dy * 256 / d;
                    }
                    int64_t overlap = R - d;
                    // Shares in quarters: equal states split 2/2; a moving
                    // unit pushing a still one takes 1 and gives 3.
                    int wa = 2, wb = 2;
                    if (ea.moving && !eb.moving) wa = 1, wb = 3;
                    if (!ea.moving && eb.moving) wa = 3, wb = 1;
                    // An idle teammate steps right out of the way (round 3:
                    // workers idle at the drop-off kept a returning one
                    // from reaching it).
                    if (ea.moving && idleMate(ea, eb)) wa = 0, wb = 4;
                    if (eb.moving && idleMate(eb, ea)) wa = 4, wb = 0;
                    px[a] -= ux * overlap * wa / (256 * 4);
                    py[a] -= uy * overlap * wa / (256 * 4);
                    px[b] += ux * overlap * wb / (256 * 4);
                    py[b] += uy * overlap * wb / (256 * 4);
                    // Group arrival: touching an arrived member near the goal.
                    auto groupArrive = [&](const Entity& m, const Entity& o, size_t mi) {
                        if (!m.moving || !m.moveGroup || o.moveGroup != m.moveGroup) return;
                        if (o.moving || !o.arrived) return;
                        int64_t r = m.groupRadius;
                        if (dist2(m.pos, goalCenter(m.pathGoal)) <= r * r) arrive[mi] = 1;
                    };
                    groupArrive(ea, eb, a);
                    groupArrive(eb, ea, b);
                }
            }
    }
    const int64_t maxPush = TILE_SUB / 4;
    for (size_t k = 0; k < unitIdx.size(); ++k) {
        Entity& e = ents_[size_t(unitIdx[k])];
        int64_t mx = px[k] < -maxPush ? -maxPush : (px[k] > maxPush ? maxPush : px[k]);
        int64_t my = py[k] < -maxPush ? -maxPush : (py[k] > maxPush ? maxPush : py[k]);
        e.pos.x += int32_t(mx);
        e.pos.y += int32_t(my);
        offEdge(e);
        if (arrive[k] && (e.order.type == OrderType::Move || e.order.type == OrderType::AttackMove)) {
            stopMoving(e);
            e.arrived = true;
        }
    }
}

void World::resolveTerrain() {
    const int32_t maxX = grid_.w * TILE_SUB, maxY = grid_.h * TILE_SUB;
    for (auto& e : ents_) {
        if (!e.alive) continue;
        const KindDef& kd = K(*data_, e);
        if (!kd.isUnit()) continue;
        const int32_t r = kd.radius;
        e.pos.x = clampI(e.pos.x, r, maxX - r);
        e.pos.y = clampI(e.pos.y, r, maxY - r);
        int tx = tileOf(e.pos.x), ty = tileOf(e.pos.y);
        if (!grid_.passable(tx, ty)) {
            // Centre inside a wall or new footprint: nearest open tile.
            bool done = false;
            const Frame fr = frameOf(e.owner);
            for (int rad = 1; rad < 64 && !done; ++rad) {
                int64_t best = INT64_MAX;
                int32_t bestKey = INT32_MAX;
                int bx = 0, by = 0;
                for (int y = ty - rad; y <= ty + rad; ++y)
                    for (int x = tx - rad; x <= tx + rad; ++x) {
                        if (y != ty - rad && y != ty + rad && x != tx - rad && x != tx + rad) continue;
                        if (!grid_.passable(x, y)) continue;
                        int64_t d = dist2(e.pos, tileCenterVec(x, y));
                        int32_t key = fr.canon(grid_, x, y);
                        if (d < best || (d == best && key < bestKey)) {
                            best = d;
                            bestKey = key;
                            bx = x;
                            by = y;
                        }
                    }
                if (best != INT64_MAX) {
                    e.pos = tileCenterVec(bx, by);
                    done = true;
                    if (e.moving && !e.useFlow) e.needPath = true;
                }
            }
            tx = tileOf(e.pos.x);
            ty = tileOf(e.pos.y);
        }
        // Push the circle out of neighbouring blocked tiles: every push is
        // measured from the same position and the pushes are added, so
        // the order the tiles are visited in does not matter (it did, and
        // a unit and its mirror image ended up a sub-unit apart).
        const Vec2 p0 = e.pos;
        int32_t pushX = 0, pushY = 0;
        for (int y = ty - 1; y <= ty + 1; ++y)
            for (int x = tx - 1; x <= tx + 1; ++x) {
                if ((x == tx && y == ty) || grid_.passable(x, y)) continue;
                int32_t x0 = x * TILE_SUB, y0 = y * TILE_SUB;
                Vec2 c{clampI(p0.x, x0, x0 + TILE_SUB), clampI(p0.y, y0, y0 + TILE_SUB)};
                int64_t d2 = dist2(p0, c);
                if (d2 >= int64_t(r) * r || d2 == 0) continue;
                int32_t d = isqrt32(d2);
                pushX += int32_t(int64_t(p0.x - c.x) * (r - d) / d);
                pushY += int32_t(int64_t(p0.y - c.y) * (r - d) / d);
            }
        e.pos.x += pushX;
        e.pos.y += pushY;
        // The push must never move the centre into a blocked tile (inside
        // the tile, off both edges: the same margin on either side).
        if (!grid_.passable(tileOf(e.pos.x), tileOf(e.pos.y))) {
            e.pos.x = clampI(e.pos.x, tx * TILE_SUB + 1, tx * TILE_SUB + TILE_SUB - 1);
            e.pos.y = clampI(e.pos.y, ty * TILE_SUB + 1, ty * TILE_SUB + TILE_SUB - 1);
        }
        offEdge(e);
    }
}

// Spawn on the open ring tile nearest the map centre (ties: the first
// tile in the owner's frame; the default frame goes clockwise from the
// top-left). Facing the centre keeps mirrored starts equal; a fixed
// corner favoured one side. The random map generator checks with the
// default frame that both HQs spawn on mirror-image tiles (left as it
// was, so every seed still makes the same map).
bool trainSpawnTile(const Grid& g, int tx, int ty, int s, int& ox, int& oy, Frame fr) {
    int x0 = tx - 1, y0 = ty - 1, x1 = tx + s, y1 = ty + s;
    std::vector<std::pair<int, int>> ring;
    for (int x = x0; x <= x1; ++x) ring.push_back({x, y0});
    for (int y = y0 + 1; y <= y1; ++y) ring.push_back({x1, y});
    for (int x = x1 - 1; x >= x0; --x) ring.push_back({x, y1});
    for (int y = y1 - 1; y > y0; --y) ring.push_back({x0, y});
    const Vec2 centre{g.w * TILE_SUB / 2, g.h * TILE_SUB / 2};
    int64_t bestD = INT64_MAX;
    int32_t bestKey = INT32_MAX;
    for (auto& [x, y] : ring) {
        if (!g.passable(x, y)) continue;
        int64_t d = dist2(tileCenterVec(x, y), centre);
        // Ties: the first tile in the owner's frame (clockwise order is
        // mirrored on a left-right map, so it favoured one side).
        int32_t key = fr.canon(g, x, y);
        if (d < bestD || (d == bestD && key < bestKey)) {
            bestD = d;
            bestKey = key;
            ox = x;
            oy = y;
        }
    }
    return bestD != INT64_MAX;
}

void World::updateBuildings() {
    const GameData& D = *data_;
    for (size_t p = 1; p < players_.size(); ++p) {
        players_[p].pop = 0;
        players_[p].popCap = 0;
    }
    for (auto& e : ents_) {
        if (!e.alive || e.owner == 0) continue;
        const KindDef& kd = K(D, e);
        if (kd.isUnit()) ++players_[e.owner].pop;
        else if (kd.isBuilding() && e.built) players_[e.owner].popCap += kd.popProvided;
    }
    for (size_t p = 1; p < players_.size(); ++p)
        players_[p].popCap = std::min(players_[p].popCap, D.popMax);

    struct SpawnReq {
        uint16_t kind;
        int owner, x, y;
        EntityId from;
    };
    std::vector<SpawnReq> spawns;
    for (auto& b : ents_) {
        if (!b.alive || !b.built || b.trainQ.empty()) continue;
        Player& P = players_[b.owner];
        if (P.pop >= P.popCap) continue;
        TrainItem& head = b.trainQ.front();
        if (head.ticksLeft > 0) --head.ticksLeft;
        if (head.ticksLeft > 0) continue;
        int bx = 0, by = 0;
        if (trainSpawnTile(grid_, b.tx, b.ty, K(D, b).size, bx, by, frameOf(b.owner))) {
            spawns.push_back({head.kind, b.owner, bx, by, b.id});
            ++P.pop;
            b.trainQ.erase(b.trainQ.begin());
        }
    }
    for (auto& s : spawns) {
        EntityId id = spawn(s.kind, s.owner, s.x, s.y, true);
        const Entity* b = find(s.from);
        Entity* u = findMut(id);
        if (!b || !u || !b->hasRally) continue;
        // Off to the rally point: gatherers to its node, others (or if
        // the node is gone) to the tile.
        const Entity* n = b->rallyNode ? find(b->rallyNode) : nullptr;
        Order o;
        if (n && n->alive && K(D, *u).carry > 0) {
            o.type = OrderType::Gather;
            o.target = n->id;
            o.x = K(D, *n).resource;
        } else {
            o.type = OrderType::Move;
            o.x = b->rallyX;
            o.y = b->rallyY;
        }
        assignOrder(*u, o, false);
    }
}

void World::removeDead() {
    ents_.erase(std::remove_if(ents_.begin(), ents_.end(), [](const Entity& e) { return !e.alive; }),
                ents_.end());
}

void World::updateFog() {
    const int W = grid_.w, H = grid_.h;
    for (size_t p = 1; p < players_.size(); ++p)
        for (auto& f : players_[p].fog) f &= uint8_t(~1u);
    for (auto& e : ents_) {
        if (!e.alive || e.owner == 0) continue;
        const KindDef& kd = K(*data_, e);
        int r = sightOf(kd) + (kd.isUnit() ? 0 : kd.size / 2);
        // Doubled coordinates: the circle is centred on the true centre
        // (a tile centre for a unit or an odd footprint, a tile corner
        // for an even one), so mirrored buildings see mirrored tiles.
        int c2x = kd.isUnit() ? 2 * tileOf(e.pos.x) + 1 : 2 * e.tx + kd.size;
        int c2y = kd.isUnit() ? 2 * tileOf(e.pos.y) + 1 : 2 * e.ty + kd.size;
        int cx = c2x / 2, cy = c2y / 2;
        auto& fog = players_[e.owner].fog;
        int r2 = 4 * (r * r + r);
        for (int y = std::max(0, cy - r - 1); y <= std::min(H - 1, cy + r); ++y)
            for (int x = std::max(0, cx - r - 1); x <= std::min(W - 1, cx + r); ++x) {
                int ddx = 2 * x + 1 - c2x, ddy = 2 * y + 1 - c2y;
                if (ddx * ddx + ddy * ddy <= r2) fog[size_t(y * W + x)] |= 3;
            }
    }
    // Scenario "reveal": seen while the reveal lasts.
    for (auto& r : reveals_) {
        if (r.until <= tick_ || r.player < 1 || r.player >= int(players_.size())) continue;
        auto& fog = players_[size_t(r.player)].fog;
        for (int y = std::max(0, r.y0); y <= std::min(H - 1, r.y1); ++y)
            for (int x = std::max(0, r.x0); x <= std::min(W - 1, r.x1); ++x)
                fog[size_t(y * W + x)] |= 3;
    }
}

void World::checkVictory() {
    std::vector<int> owned(players_.size(), 0);
    for (auto& e : ents_)
        if (e.alive && e.owner) ++owned[e.owner];
    int alive = 0, last = 0;
    for (size_t p = 1; p < players_.size(); ++p) {
        // A scenario with "victory none" ends only by its triggers (or a
        // player conceding).
        if (!players_[p].defeated && owned[p] == 0 && scen_.standardVictory)
            players_[p].defeated = true;
        if (!players_[p].defeated) {
            ++alive;
            last = int(p);
        }
    }
    if (winner_ < 0 && numPlayers() >= 2 && alive <= 1) winner_ = alive == 1 ? last : 0;
    // A mission (a map with a scenario) is over once player 1, the one
    // the story speaks to, is defeated, by a concede too: with two or
    // more rivals left, or none (a one-player lesson: Peggy's review,
    // conceding tutorial 2 left it running), it ends with no winner.
    if (winner_ < 0 && scen_.present && numPlayers() != 2 && players_[1].defeated) winner_ = 0;
    if (winner_ < 0 && numPlayers() >= 3 && scen_.standardVictory &&
        tick_ >= lastFight_ + STALEMATE_TICKS)
        endStalemate(tick_ >= lastFight_ + 3 * STALEMATE_TICKS);
}

// Free-for-all backstop (Bill CHECK 2-2: two AIs with no buildings ran
// on for 447 game minutes). In a match of 3+ players under standard
// victory, once some player still in it owns no buildings and nobody
// has hurt anybody for STALEMATE_TICKS (or nobody has for three times
// that, buildings or not: two broke economies that can no longer train
// a soldier, seen on random:canyon:12:ffa4), the match ends: the
// player still in it whose entities are worth the most (the sum of
// their kinds' costs) wins; a tie at the top is no winner (0). Two-
// player matches never get here, so their hashes are unchanged;
// lastFight_ is a pure function of the match so far and is not hashed.
void World::endStalemate(bool anyway) {
    std::vector<int64_t> worth(players_.size(), 0);
    std::vector<int> buildings(players_.size(), 0);
    for (auto& e : ents_) {
        if (!e.alive || !e.owner) continue;
        const KindDef& kd = data_->kinds[e.kind];
        for (int r = 0; r < NUM_RES; ++r) worth[e.owner] += kd.cost[r];
        if (kd.isBuilding()) ++buildings[e.owner];
    }
    bool homeless = false;
    for (size_t p = 1; p < players_.size(); ++p)
        if (!players_[p].defeated && buildings[p] == 0) homeless = true;
    if (!homeless && !anyway) return;
    int best = 0;
    int64_t top = -1;
    bool tie = false;
    for (size_t p = 1; p < players_.size(); ++p) {
        if (players_[p].defeated) continue;
        if (worth[p] > top) {
            top = worth[p];
            best = int(p);
            tie = false;
        } else if (worth[p] == top) {
            tie = true;
        }
    }
    winner_ = tie ? 0 : best;
    stalemate_ = true;
}

uint64_t World::computeHash() const {
    Hasher h;
    h.u32(tick_);
    h.u64(rng_.state());
    h.u32(grid_.version);
    h.u32(nextId_);
    h.u32(nextGroup_);
    for (EntityId c : pathCursors_) h.u32(c);
    h.i32(winner_);
    for (size_t p = 1; p < players_.size(); ++p) {
        const Player& P = players_[p];
        for (int r = 0; r < NUM_RES; ++r) h.i32(P.stock[r]);
        h.i32(P.pop);
        h.i32(P.popCap);
        h.u8(P.defeated);
        h.bytes(P.fog.data(), P.fog.size());
    }
    for (auto& e : ents_) {
        h.u32(e.id);
        h.u32(e.kind);
        h.u8(e.owner);
        h.i32(e.pos.x);
        h.i32(e.pos.y);
        h.i32(e.hp);
        h.u8(uint8_t(e.order.type));
        h.u32(e.order.target);
        h.i32(e.order.x);
        h.i32(e.order.y);
        h.u32(uint32_t(e.queue.size()));
        h.u8(e.moving);
        h.u8(e.needPath);
        h.u8(e.useFlow);
        h.u32(uint32_t(e.path.size()));
        h.u32(e.pathIdx);
        h.u32(e.moveGroup);
        h.u8(e.hasSlot);
        h.i32(e.slot.x);
        h.i32(e.slot.y);
        h.u8(e.carryKind);
        h.i32(e.carry);
        h.i32(e.gatherAcc);
        h.i32(e.cooldown);
        h.u8(e.built);
        h.i32(e.progress);
        h.u32(uint32_t(e.trainQ.size()));
        for (auto& t : e.trainQ) {
            h.u32(t.kind);
            h.i32(t.ticksLeft);
        }
        h.i32(e.amount);
        h.u8(e.stuckCount);
        h.u32(e.avoidTarget);
        h.u32(e.avoidUntil);
        h.u32(e.waitUntil);
        h.u32(e.approachTarget);
        h.u32(uint32_t(uint16_t(e.approachX)) | uint32_t(uint16_t(e.approachY)) << 16);
        if (e.hasRally) {  // only when set, so older hashes still hold
            h.i32(e.rallyX);
            h.i32(e.rallyY);
            h.u32(e.rallyNode);
        }
    }
    if (scen_.present) hashScenario(h);
    if (hasWeather()) {
        h.u8(stormPhase_);
        h.u32(stormNext_);
        h.u32(stormLen_);
        h.u64(weatherRng_.state());
    }
    return h.value();
}

}  // namespace rts
