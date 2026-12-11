// Unit counter sweep (balance check for data/kinds.txt). For every pair
// of soldier kinds, puts two armies of about the same total cost on the
// open middle of random maps and lets them fight: each idle soldier
// attacks the nearest enemy, nothing else. Prints, per pair, how often
// each side won and what share of its army's cost the winner kept.
// The counter triangle in kinds.txt should show up as clear wins.
//
//   counter_sweep [--data F] [--seeds N] [--budget B] [--count N]
// --budget: each army is as many soldiers as B buys (default 1120, a
// cost both 80 and 140 divide). --count N: N soldiers a side instead.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#include "rts/map.h"
#include "rts/mapgen.h"
#include "rts/world.h"

using namespace rts;

namespace {

int costOf(const KindDef& k) {
    int c = 0;
    for (int r = 0; r < NUM_RES; ++r) c += k.cost[r];
    return c;
}

// Open tiles for a block of n soldiers, filled outward from (cx, cy) on
// the cx side only (dir -1 left, +1 right). Returns false if too few.
bool place(const MapDef& m, int cx, int cy, int dir, int n, int owner, const std::string& kind,
           std::vector<MapEntity>& out) {
    int placed = 0;
    for (int col = 0; col < 12 && placed < n; ++col)
        for (int row = 0; row < 9 && placed < n; ++row) {
            int x = cx + dir * col;
            int y = cy + (row % 2 ? (row + 1) / 2 : -(row / 2));
            if (x < 1 || y < 1 || x >= m.w - 1 || y >= m.h - 1) continue;
            if (m.terrain[size_t(y * m.w + x)] != T_OPEN) continue;
            bool taken = false;
            for (auto& e : m.entities) taken |= e.x == x && e.y == y;
            for (auto& e : out) taken |= e.x == x && e.y == y;
            if (taken) continue;
            out.push_back({kind, owner, x, y, 0});
            ++placed;
        }
    return placed == n;
}

struct Result {
    int winner = 0;      // 1, 2 or 0 (both gone, or time out)
    int keptPct = 0;     // winner's surviving cost, % of its start
};

Result fight(std::shared_ptr<GameData> data, const std::string& spec, uint64_t seed, int ka,
             int na, int kb, int nb) {
    MapDef m;
    std::string err;
    Result res;
    if (!MapDef::loadFile(spec, m, err)) return res;
    // Keep the terrain and the resource nodes, drop every owned thing.
    std::vector<MapEntity> keep;
    for (auto& e : m.entities)
        if (e.owner == 0) keep.push_back(e);
    m.entities = keep;
    m.storms = false;
    for (auto& p : m.players)
        for (int r = 0; r < NUM_RES; ++r) p.stock[r] = 0;
    // Find an open middle row: the two armies start 8 tiles apart.
    const int cy0 = m.h / 2;
    std::vector<MapEntity> add;
    bool ok = false;
    for (int dy = 0; dy < m.h / 3 && !ok; ++dy)
        for (int s = -1; s <= 1 && !ok; s += 2) {
            int cy = cy0 + s * dy;
            add.clear();
            ok = place(m, m.w / 2 - 4, cy, -1, na, 1, data->kinds[size_t(ka)].name, add) &&
                 place(m, m.w / 2 + 4, cy, +1, nb, 2, data->kinds[size_t(kb)].name, add);
        }
    if (!ok) return res;
    for (auto& e : add) m.entities.push_back(e);
    World w;
    if (!World::create(data, m, seed, w, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return res;
    }
    uint32_t seq = 0;
    while (w.winner() < 0 && w.tick() < 4 * 60 * TICKS_PER_SEC) {
        for (int p = 1; p <= 2; ++p) {
            for (auto& e : w.entities()) {
                if (e.owner != p || !e.alive || e.order.type != OrderType::Idle) continue;
                const Entity* t = nullptr;
                int64_t bd = INT64_MAX;
                for (auto& o : w.entities()) {
                    if (o.owner != 3 - p || !o.alive) continue;
                    int64_t d = dist2(o.pos, e.pos);
                    if (d < bd) {
                        bd = d;
                        t = &o;
                    }
                }
                if (!t) continue;
                Command c;
                c.tick = w.tick();
                c.player = uint8_t(p);
                c.seq = seq++;
                c.type = CmdType::Attack;
                c.units = {e.id};
                c.target = t->id;
                w.submit(c);
            }
        }
        w.step();
    }
    res.winner = w.winner() < 0 ? 0 : w.winner();
    if (res.winner > 0) {
        int kept = 0;
        for (auto& e : w.entities())
            if (e.owner == res.winner && e.alive) {
                const KindDef& k = data->kinds[e.kind];
                kept += costOf(k) * e.hp / (k.hp > 0 ? k.hp : 1);
            }
        const int start = res.winner == 1 ? na * costOf(data->kinds[size_t(ka)])
                                          : nb * costOf(data->kinds[size_t(kb)]);
        res.keptPct = start > 0 ? kept * 100 / start : 0;
    }
    return res;
}

}  // namespace

int main(int argc, char** argv) {
    std::string dataPath = "data/kinds.txt";
    int seeds = 10, budget = 1120, count = 0;
    for (int i = 1; i + 1 < argc; i += 2) {
        if (!std::strcmp(argv[i], "--data")) dataPath = argv[i + 1];
        else if (!std::strcmp(argv[i], "--seeds")) seeds = std::atoi(argv[i + 1]);
        else if (!std::strcmp(argv[i], "--budget")) budget = std::atoi(argv[i + 1]);
        else if (!std::strcmp(argv[i], "--count")) count = std::atoi(argv[i + 1]);
    }
    auto data = std::make_shared<GameData>();
    std::string err;
    if (!GameData::loadFile(dataPath, *data, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }
    std::vector<int> soldiers;
    for (size_t k = 0; k < data->kinds.size(); ++k)
        if (data->kinds[k].isUnit() && data->kinds[k].carry == 0) soldiers.push_back(int(k));
    const char* styles[] = {"basin", "canyon", "lakes"};
    std::printf("%s, %d seeds x 3 styles x both sides\n",
                count ? ("count " + std::to_string(count)).c_str()
                      : ("budget " + std::to_string(budget)).c_str(),
                seeds);
    for (size_t i = 0; i < soldiers.size(); ++i)
        for (size_t j = i; j < soldiers.size(); ++j) {
            const int ka = soldiers[i], kb = soldiers[j];
            const int na = count ? count : budget / costOf(data->kinds[size_t(ka)]);
            const int nb = count ? count : budget / costOf(data->kinds[size_t(kb)]);
            int winA = 0, winB = 0, none = 0, keptA = 0, keptB = 0;
            for (int s = 1; s <= seeds; ++s)
                for (auto* st : styles)
                    for (int side = 0; side < 2; ++side) {
                        std::string spec = std::string("random:") + st + ":" + std::to_string(s);
                        Result r = side == 0 ? fight(data, spec, uint64_t(s), ka, na, kb, nb)
                                             : fight(data, spec, uint64_t(s), kb, nb, ka, na);
                        int wA = side == 0 ? r.winner == 1 : r.winner == 2;
                        int wB = side == 0 ? r.winner == 2 : r.winner == 1;
                        if (wA) {
                            ++winA;
                            keptA += r.keptPct;
                        } else if (wB) {
                            ++winB;
                            keptB += r.keptPct;
                        } else {
                            ++none;
                        }
                    }
            std::printf("%-9s x%-2d vs %-9s x%-2d: %3d - %3d (none %d), winner keeps %3d%% / %3d%%\n",
                        data->kinds[size_t(ka)].name.c_str(), na,
                        data->kinds[size_t(kb)].name.c_str(), nb, winA, winB, none,
                        winA ? keptA / winA : 0, winB ? keptB / winB : 0);
        }
    return 0;
}
