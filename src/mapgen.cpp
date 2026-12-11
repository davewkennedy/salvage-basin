// Random map generator (see rts/mapgen.h, SDD section 4a). Integer maths
// only (SDD rule D2); the only randomness is a PCG32 stream seeded from
// the spec, so a map is a pure function of its spec.
//
// How a map is made:
//   1. Terrain features of the style are drawn anywhere on the map.
//   2. Half A (rotation: the top half; mirror: the left half) is copied
//      onto half B through the symmetry, so the map is exactly fair.
//   3. Player 1's base area is cleared and its HQ, start workers and
//      nearby resources placed in half A; each also goes to its image.
//      Contested resources go near the centre, also in pairs.
//   4. Checks: one open region holds both HQ rings, every node side and
//      every start worker (else the layout is redrawn); open pockets
//      nobody can reach become rock; both HQs spawn trained units on
//      image tiles (World's spawn rule could break a tie differently).
#include "rts/mapgen.h"

#include <algorithm>
#include <cstdlib>
#include <sstream>

#include "rts/path.h"
#include "rts/rng.h"
#include "rts/world.h"

namespace rts {

namespace {

constexpr int HQ_SIZE = 3;
const char* const kNodeKind[NUM_RES] = {"node_a", "node_b", "node_c", "node_d"};


// Units a generated map starts with (they stand on a tile, no footprint).
bool isStartUnit(const std::string& k) { return k == "worker" || k == "melee_a" || k == "ranged_a"; }

struct Gen {
    MapGenParams p;
    int W = 0, H = 0;
    Rng rng;
    std::vector<uint8_t> t;     // terrain
    std::vector<uint8_t> occ;   // 1 = node or HQ footprint
    std::vector<uint8_t> keep;  // 1 = keep clear (around HQs, workers)
    std::vector<MapEntity> ents;
    int hx = 0, hy = 0;  // player 1 HQ top-left

    int idx(int x, int y) const { return y * W + x; }
    bool inside(int x, int y) const { return x >= 0 && y >= 0 && x < W && y < H; }
    bool inA(int x, int y) const {
        if (quad()) return x < W / 2 && y < H / 2;
        return p.sym == MapSym::Rotate ? idx(x, y) < W * H / 2 : x < W / 2;
    }
    void img(int x, int y, int& ox, int& oy) const {
        ox = W - 1 - x;
        oy = p.sym == MapSym::Rotate ? H - 1 - y : y;
    }
    void imgFoot(int x, int y, int s, int& ox, int& oy) const {
        ox = W - x - s;
        oy = p.sym == MapSym::Rotate ? H - y - s : y;
    }
    bool quad() const { return p.sym == MapSym::Quad; }
    // All images of a tile under the symmetry, itself first (2 or 4).
    int imgs(int x, int y, int* ox, int* oy) const {
        ox[0] = x;
        oy[0] = y;
        if (!quad()) {
            img(x, y, ox[1], oy[1]);
            return 2;
        }
        ox[1] = W - 1 - x, oy[1] = H - 1 - y;  // opposite corner (player 2)
        ox[2] = W - 1 - x, oy[2] = y;          // right (player 3)
        ox[3] = x, oy[3] = H - 1 - y;          // bottom (player 4)
        return 4;
    }
    // Same for a s x s footprint's top-left corner.
    int imgsFoot(int x, int y, int s, int* ox, int* oy) const {
        ox[0] = x;
        oy[0] = y;
        if (!quad()) {
            imgFoot(x, y, s, ox[1], oy[1]);
            return 2;
        }
        ox[1] = W - x - s, oy[1] = H - y - s;
        ox[2] = W - x - s, oy[2] = y;
        ox[3] = x, oy[3] = H - y - s;
        return 4;
    }
    int rnd(int lo, int hi) {  // inclusive
        return hi <= lo ? lo : lo + int(rng.below(uint32_t(hi - lo + 1)));
    }

    void disk(int cx, int cy, int r, uint8_t v) {
        int r2 = r * r + r;
        for (int y = cy - r; y <= cy + r; ++y)
            for (int x = cx - r; x <= cx + r; ++x)
                if (inside(x, y) && (x - cx) * (x - cx) + (y - cy) * (y - cy) <= r2)
                    t[size_t(idx(x, y))] = v;
    }
    // A lumpy shape: a few overlapping disks around a centre.
    void blob(int cx, int cy, int r, uint8_t v) {
        disk(cx, cy, r, v);
        int n = rnd(1, 3);
        for (int i = 0; i < n; ++i) {
            int dx = rnd(-r, r), dy = rnd(-r, r);
            disk(cx + dx, cy + dy, r > 1 ? r - rnd(0, 1) : 1, v);
        }
    }
    // A wall from the top edge to the bottom edge near column x0, two
    // tiles thick, with `gaps` openings of 3-4 tiles (choke points).
    void ridge(int x0, int gaps, int thick) {
        int gy[3] = {-100, -100, -100}, gl[3] = {0, 0, 0};
        for (int g = 0; g < gaps && g < 3; ++g) {
            int band = H / gaps;
            gy[g] = g * band + rnd(3, band - 7 > 3 ? band - 7 : 3);
            gl[g] = rnd(3, 4);
        }
        int x = x0;
        for (int y = 0; y < H; ++y) {
            if (y % 3 == 0) x += rnd(-1, 1);
            if (x < x0 - 4) x = x0 - 4;
            if (x > x0 + 4) x = x0 + 4;
            bool gap = false;
            for (int g = 0; g < 3; ++g)
                if (y >= gy[g] && y < gy[g] + gl[g]) gap = true;
            if (gap) continue;
            for (int k = 0; k < thick; ++k)
                if (inside(x + k, y)) t[size_t(idx(x + k, y))] = T_BLOCKED;
        }
    }
    void symmetrize() {
        for (int y = 0; y < H; ++y)
            for (int x = 0; x < W; ++x) {
                if (!inA(x, y)) continue;
                int ix[4], iy[4], n = imgs(x, y, ix, iy);
                for (int k = 1; k < n; ++k) t[size_t(idx(ix[k], iy[k]))] = t[size_t(idx(x, y))];
            }
    }

    void terrain(MapStyle style) {
        t.assign(size_t(W) * H, T_OPEN);
        if (style == MapStyle::Basin) {
            // Scattered rock outcrops and a few small ponds.
            int rocks = rnd(7, 11);
            for (int i = 0; i < rocks; ++i) blob(rnd(2, W - 3), rnd(2, H / 2), rnd(1, 2), T_BLOCKED);
            int mesas = rnd(1, 2);
            for (int i = 0; i < mesas; ++i)
                blob(rnd(W / 4, W - W / 4), rnd(H / 4, H / 2), 3, T_BLOCKED);
            int ponds = rnd(2, 3);
            for (int i = 0; i < ponds; ++i) blob(rnd(4, W - 5), rnd(3, H / 2), rnd(1, 2), T_WATER);
        } else if (style == MapStyle::Canyon) {
            // Two winding cliffs between the bases with narrow passes,
            // rough canyon rims along the top and bottom, a central mesa.
            ridge(W / 3 + rnd(-2, 2), 2, 2);
            ridge(2 * W / 3 + rnd(-2, 2), 2, 2);
            int depth = rnd(1, 3);
            for (int x = 0; x < W; ++x) {
                if (x % 2 == 0) depth += rnd(-1, 1);
                if (depth < 0) depth = 0;
                if (depth > 4) depth = 4;
                for (int y = 0; y < depth; ++y) t[size_t(idx(x, y))] = T_BLOCKED;
            }
            disk(W / 2 + rnd(-1, 1), H / 2 + rnd(-3, 3), rnd(2, 3), T_BLOCKED);
            int rocks = rnd(3, 6);
            for (int i = 0; i < rocks; ++i) blob(rnd(2, W - 3), rnd(2, H / 2), 1, T_BLOCKED);
        } else {
            // Dry lakes: big shallow lakes (still water, impassable) with
            // salt on their shores, and dunes of rock between them.
            int lakes = rnd(3, 4);
            for (int i = 0; i < lakes; ++i) blob(rnd(6, W - 7), rnd(4, H / 2), rnd(3, 5), T_WATER);
            blob(W / 2 + rnd(-3, 3), H / 2 + rnd(-2, 2), rnd(2, 4), T_WATER);
            int rocks = rnd(3, 5);
            for (int i = 0; i < rocks; ++i) blob(rnd(2, W - 3), rnd(2, H / 2), 1, T_BLOCKED);
        }
    }

    bool freeTile(int x, int y) const {
        return inside(x, y) && t[size_t(idx(x, y))] == T_OPEN && !occ[size_t(idx(x, y))] &&
               !keep[size_t(idx(x, y))];
    }

    // A rows x cols cluster of one node kind, top-left in half A, whose
    // centre lies dmin..dmax tiles from (px,py); placed with its image.
    // The cluster and a one-tile margin must be free (so it cannot seal
    // a pass by itself). False if no spot was found.
    bool cluster(int res, int cols, int rows, int px, int py, int dmin, int dmax) {
        for (int tries = 0; tries < 120; ++tries) {
            int x = rnd(px - dmax, px + dmax), y = rnd(py - dmax, py + dmax);
            int cx = 2 * x + cols - 1, cy = 2 * y + rows - 1;  // doubled centre
            int dx = cx - 2 * px, dy = cy - 2 * py;
            int d2 = dx * dx + dy * dy;
            if (d2 < 4 * dmin * dmin || d2 > 4 * dmax * dmax) continue;
            bool ok = true;
            for (int yy = y - 1; yy <= y + rows && ok; ++yy)
                for (int xx = x - 1; xx <= x + cols && ok; ++xx) {
                    bool core = xx >= x && xx < x + cols && yy >= y && yy < y + rows;
                    if (!inside(xx, yy)) { ok = !core; continue; }
                    int ix[4], iy[4], n = imgs(xx, yy, ix, iy);
                    if (core && !inA(xx, yy)) ok = false;
                    for (int k = 0; k < n && ok; ++k) {
                        if (core && !freeTile(ix[k], iy[k])) ok = false;
                        if (!core && occ[size_t(idx(ix[k], iy[k]))]) ok = false;
                    }
                }
            if (!ok) continue;
            for (int yy = y; yy < y + rows; ++yy)
                for (int xx = x; xx < x + cols; ++xx) {
                    int ix[4], iy[4], n = imgs(xx, yy, ix, iy);
                    for (int k = 0; k < n; ++k) occ[size_t(idx(ix[k], iy[k]))] = 1;
                    for (int k = 0; k < n; ++k) ents.push_back({kNodeKind[res], 0, ix[k], iy[k], 0});
                }
            return true;
        }
        return false;
    }

    // One layout; false if it fails a check (the caller redraws).
    bool attempt(MapStyle style, std::string& why, MapGenReport& rep) {
        terrain(style);
        occ.assign(size_t(W) * H, 0);
        keep.assign(size_t(W) * H, 0);
        ents.clear();
        // Player 1's base: the left side; with rotation, the upper left.
        hx = rnd(5, 8);
        hy = quad() ? rnd(5, H / 2 - 14) : p.sym == MapSym::Rotate ? rnd(5, H / 2 - 10) : rnd(8, H - 11);
        int cx = hx + 1, cy = hy + 1;
        disk(cx, cy, 7, T_OPEN);
        symmetrize();
        // Owner of each image slot: 1, 2 (opposite), 3, 4; ffa3 leaves
        // slot 4 (bottom left) empty.
        const int owners[4] = {1, 2, 3, p.players >= 4 ? 4 : 0};
        for (int y = hy - 2; y < hy + HQ_SIZE + 2; ++y)
            for (int x = hx - 2; x < hx + HQ_SIZE + 2; ++x) {
                int ix[4], iy[4], n = imgs(x, y, ix, iy);
                for (int k = 0; k < n; ++k) keep[size_t(idx(ix[k], iy[k]))] = 1;
            }
        int fx[4], fy[4], nf = imgsFoot(hx, hy, HQ_SIZE, fx, fy);
        for (int k = 0; k < nf; ++k) {
            if (!owners[k]) continue;
            for (int y = fy[k]; y < fy[k] + HQ_SIZE; ++y)
                for (int x = fx[k]; x < fx[k] + HQ_SIZE; ++x) occ[size_t(idx(x, y))] = 1;
            ents.push_back({"hq", owners[k], fx[k], fy[k], 0});
        }
        for (int i = 0; i < 3; ++i) {
            int x = hx + HQ_SIZE + 1, y = hy + i, ix[4], iy[4], n = imgs(x, y, ix, iy);
            for (int k = 0; k < n; ++k) {
                keep[size_t(idx(ix[k], iy[k]))] = 1;
                if (owners[k]) ents.push_back({"worker", owners[k], ix[k], iy[k], 0});
            }
        }
        // "armed": two foot soldiers and a slinger left of each HQ (in
        // its cleared disk).
        if (p.mod == "armed") {
            for (int i = 0; i < 3; ++i) {
                int x = hx - 1, y = hy + i, ix[4], iy[4], n = imgs(x, y, ix, iy);
                for (int k = 0; k < n; ++k) {
                    keep[size_t(idx(ix[k], iy[k]))] = 1;
                    if (owners[k]) ents.push_back({i < 2 ? "melee_a" : "ranged_a", owners[k], ix[k], iy[k], 0});
                }
            }
            // And a lean-to for their room (Peggy, 12-11: the three
            // started over the cap, "Pop 6 of 5", and the panel blamed a
            // lost building).
            int sx[4], sy[4], ns = imgsFoot(hx - 4, hy, 2, sx, sy);
            for (int k = 0; k < ns; ++k) {
                for (int y = sy[k]; y < sy[k] + 2; ++y)
                    for (int x = sx[k]; x < sx[k] + 2; ++x) {
                        occ[size_t(idx(x, y))] = 1;
                        keep[size_t(idx(x, y))] = 1;
                    }
                if (owners[k]) ents.push_back({"shelter", owners[k], sx[k], sy[k], 0});
            }
        }
        // Near each base: a water hole, scrap, crops and salt.
        bool ok = cluster(0, 2, 2, cx, cy, 5, 8) && cluster(1, 3, 3, cx, cy, 7, 10) &&
                  cluster(3, 2, 1, cx, cy, 6, 10) && cluster(2, 1, 2, cx, cy, 7, 11) &&
                  cluster(1, 3, 2, cx, cy, 10, 15);
        if (!ok) {
            why = "no room for the base resources";
            return false;
        }
        // Contested, rich spots near the middle (one side of the centre
        // line each; their images are the other side's).
        int mx = W / 2, my = H / 2;
        ok = cluster(0, 3, 2, mx, my, 3, 10) && cluster(3, 2, 2, mx, my, 4, 12) &&
             cluster(2, 2, 2, mx, my, 5, 13) && cluster(1, 3, 3, mx, my, 8, 18);
        if (style == MapStyle::Lakes) {
            for (int i = 0; i < 2 && ok; ++i) ok = cluster(2, 2, 1, mx, my, 10, 22);
        }
        if (!ok) {
            why = "no room for the contested resources";
            return false;
        }
        return checkAndFill(why, rep);
    }

    // Flood fill from player 1's HQ ring over open, unoccupied tiles
    // (4-neighbour: the pathfinder never cuts corners, so diagonal links
    // add nothing). Unreached open tiles become rock.
    bool checkAndFill(std::string& why, MapGenReport& rep) {
        std::vector<uint8_t> seen(size_t(W) * H, 0);
        std::vector<int> stack;
        auto pass = [&](int x, int y) {
            return inside(x, y) && t[size_t(idx(x, y))] == T_OPEN && !occ[size_t(idx(x, y))];
        };
        for (int y = hy - 1; y <= hy + HQ_SIZE; ++y)
            for (int x = hx - 1; x <= hx + HQ_SIZE; ++x)
                if (pass(x, y) && !seen[size_t(idx(x, y))]) {
                    seen[size_t(idx(x, y))] = 1;
                    stack.push_back(idx(x, y));
                }
        while (!stack.empty()) {
            int i = stack.back();
            stack.pop_back();
            int x = i % W, y = i / W;
            const int dx[4] = {1, -1, 0, 0}, dy[4] = {0, 0, 1, -1};
            for (int k = 0; k < 4; ++k) {
                int nx = x + dx[k], ny = y + dy[k];
                if (pass(nx, ny) && !seen[size_t(idx(nx, ny))]) {
                    seen[size_t(idx(nx, ny))] = 1;
                    stack.push_back(idx(nx, ny));
                }
            }
        }
        auto touches = [&](int x0, int y0, int s) {
            for (int y = y0 - 1; y <= y0 + s; ++y)
                for (int x = x0 - 1; x <= x0 + s; ++x)
                    if (inside(x, y) && seen[size_t(idx(x, y))]) return true;
            return false;
        };
        // A node walled in only by other nodes (the inner heap of a 3x3
        // wreck field) is fine: it opens up as its neighbours run out.
        for (bool more = true; more;) {
            more = false;
            for (auto& e : ents) {
                if (e.kind == "hq" || isStartUnit(e.kind) || seen[size_t(idx(e.x, e.y))]) continue;
                if (touches(e.x, e.y, 1)) {
                    seen[size_t(idx(e.x, e.y))] = 2;
                    more = true;
                }
            }
        }
        for (auto& e : ents) {
            bool isHq = e.kind == "hq", isUnit = isStartUnit(e.kind);
            bool ok = isUnit ? seen[size_t(idx(e.x, e.y))] != 0
                             : touches(e.x, e.y, isHq ? HQ_SIZE : 1);
            if (!ok) {
                why = e.kind + " at " + std::to_string(e.x) + "," + std::to_string(e.y) +
                      " is cut off";
                return false;
            }
        }
        rep.pocketsFilled = 0;
        for (int i = 0; i < W * H; ++i)
            if (t[size_t(i)] == T_OPEN && !occ[size_t(i)] && !seen[size_t(i)]) {
                t[size_t(i)] = T_BLOCKED;
                ++rep.pocketsFilled;
            }
        // Trained units must appear on image tiles for both HQs.
        Grid g;
        g.w = W;
        g.h = H;
        g.terrain = t;
        g.occ = occ;
        int fx[4], fy[4], nf = imgsFoot(hx, hy, HQ_SIZE, fx, fy);
        int sx[4], sy[4], tx[4], ty[4];
        for (int k = 0; k < nf; ++k)
            if (!trainSpawnTile(g, fx[k], fy[k], HQ_SIZE, sx[k], sy[k])) {
                why = "an HQ has no open side";
                return false;
            }
        imgs(sx[0], sy[0], tx, ty);
        for (int k = 1; k < nf; ++k)
            if (tx[k] != sx[k] || ty[k] != sy[k]) {
                why = "the HQs would train units on unequal tiles";
                return false;
            }
        rep.reachable = true;
        return true;
    }
};

int resOf(const std::string& kind) {
    for (int r = 0; r < NUM_RES; ++r)
        if (kind == kNodeKind[r]) return r;
    return -1;
}

}  // namespace

const char* mapStyleName(MapStyle s) {
    switch (s) {
        case MapStyle::Basin: return "basin";
        case MapStyle::Canyon: return "canyon";
        case MapStyle::Lakes: return "lakes";
    }
    return "basin";
}

bool parseMapSpec(const std::string& specIn, MapGenParams& out) {
    std::string spec = specIn;
    auto slash = spec.find_last_of('/');
    if (slash != std::string::npos) spec = spec.substr(slash + 1);
    if (spec.rfind("random:", 0) != 0) return false;
    std::vector<std::string> part;
    std::istringstream in(spec);
    std::string tok;
    while (std::getline(in, tok, ':')) part.push_back(tok);
    if (part.size() < 3 || part.size() > 5) return false;
    MapGenParams p;
    if (part[1] == "basin") p.style = MapStyle::Basin;
    else if (part[1] == "canyon") p.style = MapStyle::Canyon;
    else if (part[1] == "lakes") p.style = MapStyle::Lakes;
    else return false;
    const std::string& s = part[2];
    if (s.empty() || s.size() > 10) return false;
    for (char c : s)
        if (c < '0' || c > '9') return false;
    unsigned long long v = std::strtoull(s.c_str(), nullptr, 10);
    if (v > 0xffffffffULL) return false;
    p.seed = uint32_t(v);
    if (part.size() == 5) {
        const auto& mods = mapMods();
        if (std::find(mods.begin(), mods.end(), part[4]) == mods.end()) return false;
        p.mod = part[4];
    }
    if (part.size() >= 4) {
        if (part[3] == "rot") p.sym = MapSym::Rotate;
        else if (part[3] == "mirror") p.sym = MapSym::Mirror;
        else if (part[3] == "ffa4" || part[3] == "ffa3") {
            p.sym = MapSym::Quad;
            p.players = part[3] == "ffa4" ? 4 : 3;
            p.w = 88;
            p.h = 72;
        } else return false;
    }
    out = p;
    return true;
}

std::string mapSpecName(const MapGenParams& p) {
    return std::string("random:") + mapStyleName(p.style) + ":" + std::to_string(p.seed) + ":" +
           (p.sym == MapSym::Rotate ? "rot" : p.sym == MapSym::Mirror ? "mirror"
            : p.players >= 4 ? "ffa4" : "ffa3") +
           (p.mod.empty() ? "" : ":" + p.mod);
}

const std::vector<std::string>& mapMods() {
    static const std::vector<std::string> mods = {"squalls", "calm", "drought", "lean", "rich", "armed"};
    return mods;
}

bool generateMap(const MapGenParams& p, MapDef& out, std::string& err, MapGenReport* report) {
    if (p.w < 48 || p.h < 40 || p.w > 160 || p.h > 160 || p.w % 2 || p.h % 2 ||
        (p.sym == MapSym::Quad && (p.players < 3 || p.players > 4))) {
        err = "random map size must be even, 48..160 x 40..160";
        return false;
    }
    Gen g;
    g.p = p;
    g.W = p.w;
    g.H = p.h;
    // The style and symmetry pick their own stream, so "canyon:5" and
    // "lakes:5" are not the same layout redrawn.
    g.rng.reseed(p.seed, 0x52414e44u + uint64_t(p.style) * 2 + uint64_t(p.sym));
    MapGenReport rep;
    std::string why;
    bool ok = false;
    for (int a = 0; a < 12 && !ok; ++a) {
        ++rep.attempts;
        // After eight failed tries of the style, an open basin, which
        // has no long walls and so always connects.
        ok = g.attempt(a < 8 ? p.style : MapStyle::Basin, why, rep);
    }
    if (!ok) {
        err = "random map " + mapSpecName(p) + ": " + why;
        return false;
    }
    MapDef m;
    m.w = g.W;
    m.h = g.H;
    m.terrain = g.t;
    MapPlayer mp;
    mp.stock[0] = 200;
    mp.stock[1] = 200;
    mp.stock[2] = 100;
    mp.stock[3] = 0;
    const int np = p.sym == MapSym::Quad ? p.players : 2;
    for (int i = 1; i <= np; ++i) {
        mp.id = i;
        m.players.push_back(mp);
    }
    m.entities = g.ents;
    // Random maps have the basin's weather: dust storms, and springs
    // that refill (water is the resource that lasts).
    m.storms = true;
    m.refill = true;
    // The daily challenge's twist (the layout above is the same).
    if (p.mod == "squalls") m.squalls = true;
    if (p.mod == "calm") m.storms = false;
    if (p.mod == "drought") m.refill = false;
    for (auto& pl : m.players) {
        if (p.mod == "lean")
            for (int r = 0; r < NUM_RES; ++r) pl.stock[r] /= 2;
        if (p.mod == "rich") pl.stock[1] = 400, pl.stock[2] = 200;
    }
    for (size_t i = 0; i < m.entities.size(); ++i) m.entities[i].line = int(i) + 1;
    if (report) {
        rep.nearAmount.assign(size_t(np), std::vector<int32_t>(NUM_RES, 0));
        int hq[4][2] = {{0, 0}, {0, 0}, {0, 0}, {0, 0}};
        for (auto& e : m.entities)
            if (e.kind == "hq") {
                hq[e.owner - 1][0] = 2 * e.x + HQ_SIZE - 1;
                hq[e.owner - 1][1] = 2 * e.y + HQ_SIZE - 1;
            }
        int R = rep.fairRadius;
        for (auto& e : m.entities) {
            int r = resOf(e.kind);
            if (r < 0) continue;
            for (int pl = 0; pl < np; ++pl) {
                int dx = 2 * e.x - hq[pl][0], dy = 2 * e.y - hq[pl][1];
                if (dx * dx + dy * dy <= 4 * R * R) ++rep.nearAmount[size_t(pl)][size_t(r)];
            }
        }
        rep.waterTiles = rep.rockTiles = rep.chokeTiles = 0;
        auto blocked = [&](int x, int y) {
            return x < 0 || y < 0 || x >= m.w || y >= m.h ||
                   m.terrain[size_t(y * m.w + x)] != T_OPEN;
        };
        for (int y = 0; y < m.h; ++y)
            for (int x = 0; x < m.w; ++x) {
                uint8_t v = m.terrain[size_t(y * m.w + x)];
                if (v == T_WATER) ++rep.waterTiles;
                if (v == T_BLOCKED) ++rep.rockTiles;
                if (v != T_OPEN) continue;
                bool lr = (blocked(x - 1, y) || blocked(x - 2, y)) &&
                          (blocked(x + 1, y) || blocked(x + 2, y));
                bool ud = (blocked(x, y - 1) || blocked(x, y - 2)) &&
                          (blocked(x, y + 1) || blocked(x, y + 2));
                if ((lr || ud) && x > 1 && y > 1 && x < m.w - 2 && y < m.h - 2) ++rep.chokeTiles;
            }
        *report = rep;
    }
    out = std::move(m);
    return true;
}

bool checkMapReachable(const MapDef& m, std::string& why) {
    std::vector<uint8_t> occ(size_t(m.w) * m.h, 0);
    auto sizeOf = [](const std::string& k) {
        if (isStartUnit(k) || k.rfind("unit", 0) == 0) return 0;
        return k == "hq" ? HQ_SIZE : 1;
    };
    for (auto& e : m.entities) {
        int s = sizeOf(e.kind);
        for (int y = e.y; y < e.y + s; ++y)
            for (int x = e.x; x < e.x + s; ++x)
                if (x < m.w && y < m.h) occ[size_t(y * m.w + x)] = 1;
    }
    auto pass = [&](int x, int y) {
        return x >= 0 && y >= 0 && x < m.w && y < m.h && m.terrain[size_t(y * m.w + x)] == T_OPEN &&
               !occ[size_t(y * m.w + x)];
    };
    std::vector<int> region(size_t(m.w) * m.h, 0);
    int next = 0;
    for (int i = 0; i < m.w * m.h; ++i) {
        if (region[size_t(i)] || !pass(i % m.w, i / m.w)) continue;
        ++next;
        std::vector<int> st{i};
        region[size_t(i)] = next;
        while (!st.empty()) {
            int j = st.back();
            st.pop_back();
            int x = j % m.w, y = j / m.w;
            const int dx[4] = {1, -1, 0, 0}, dy[4] = {0, 0, 1, -1};
            for (int k = 0; k < 4; ++k) {
                int nx = x + dx[k], ny = y + dy[k];
                if (pass(nx, ny) && !region[size_t(ny * m.w + nx)]) {
                    region[size_t(ny * m.w + nx)] = next;
                    st.push_back(ny * m.w + nx);
                }
            }
        }
    }
    // The main region: the one around the first HQ (else the first
    // entity's).
    int main = -1;
    for (int pass2 = 0; pass2 < 2 && main < 0; ++pass2)
        for (auto& e : m.entities) {
            if (main >= 0 || (pass2 == 0 && e.kind != "hq")) continue;
            int s = sizeOf(e.kind);
            for (int y = e.y - 1; y <= e.y + s && main < 0; ++y)
                for (int x = e.x - 1; x <= e.x + s && main < 0; ++x)
                    if (pass(x, y)) main = region[size_t(y * m.w + x)];
        }
    std::vector<uint8_t> good(size_t(m.w) * m.h, 0);
    for (size_t i = 0; i < good.size(); ++i) good[i] = region[i] == main && main > 0;
    auto touches = [&](int x0, int y0, int s) {
        for (int y = y0 - 1; y <= y0 + s; ++y)
            for (int x = x0 - 1; x <= x0 + s; ++x)
                if (x >= 0 && y >= 0 && x < m.w && y < m.h && good[size_t(y * m.w + x)]) return true;
        return false;
    };
    // Nodes walled in only by other nodes open up as those run out.
    for (bool more = true; more;) {
        more = false;
        for (auto& e : m.entities) {
            if (sizeOf(e.kind) != 1 || e.kind == "hq" || good[size_t(e.y * m.w + e.x)]) continue;
            if (touches(e.x, e.y, 1)) {
                good[size_t(e.y * m.w + e.x)] = 1;
                more = true;
            }
        }
    }
    for (auto& e : m.entities) {
        int s = sizeOf(e.kind);
        bool ok = s == 0 ? good[size_t(e.y * m.w + e.x)] != 0 : touches(e.x, e.y, s);
        if (!ok) {
            why = e.kind + " at " + std::to_string(e.x) + "," + std::to_string(e.y) +
                  " is not in the main open region";
            return false;
        }
    }
    return true;
}

std::string mapToText(const MapDef& m, const std::string& comment) {
    std::string s = "map 1\n";
    if (!comment.empty()) s += "// " + comment + "\n";
    s += "size " + std::to_string(m.w) + " " + std::to_string(m.h) + "\nrows\n";
    for (int y = 0; y < m.h; ++y) {
        for (int x = 0; x < m.w; ++x) {
            uint8_t v = m.terrain[size_t(y * m.w + x)];
            s += v == T_BLOCKED ? '#' : v == T_WATER ? '~' : '.';
        }
        s += '\n';
    }
    s += "end\n";
    if (m.storms) s += m.squalls ? "weather squalls\n" : "weather storms\n";
    if (m.refill) s += "springs refill\n";
    for (auto& p : m.players) {
        s += "player " + std::to_string(p.id) + " stock";
        for (int r = 0; r < NUM_RES; ++r) s += " " + std::to_string(p.stock[r]);
        s += "\n";
    }
    for (auto& e : m.entities)
        s += "entity " + e.kind + " " + std::to_string(e.owner) + " " + std::to_string(e.x) + " " +
             std::to_string(e.y) + "\n";
    return s;
}

}  // namespace rts
