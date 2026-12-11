#include "rts/path.h"

#include <algorithm>
#include <climits>
#include <queue>

namespace rts {

namespace {

const int DX[8] = {1, 0, -1, 0, 1, -1, -1, 1};
const int DY[8] = {0, 1, 0, -1, 1, 1, -1, -1};
// The k-th direction in frame fr's order (direction order seen from that
// player's side of the map).
int frameDir(Frame fr, int k) {
    int dx = DX[k] * fr.sx, dy = DY[k] * fr.sy;
    for (int d = 0; d < 8; ++d)
        if (DX[d] == dx && DY[d] == dy) return d;
    return k;
}

struct HeapNode {
    int32_t f;
    int32_t h;
    int64_t cross;  // distance-like offset from the straight start-goal line
    int32_t key;    // last tie-break: the tile index in the mover's frame
    int32_t idx;
};
// Strict total order (f, h, cross, idx): pop order is fully determined
// (D6). Ties on f and h go to the node nearest the straight line from
// start to goal. That rule looks the same from every side, unlike a
// bare tile-index tie-break, which always prefers up/left and gave the
// top-left player a clear edge in AI self-play (SRS-AI-006).
struct HeapGreater {
    bool operator()(const HeapNode& a, const HeapNode& b) const {
        if (a.f != b.f) return a.f > b.f;
        if (a.h != b.h) return a.h > b.h;
        if (a.cross != b.cross) return a.cross > b.cross;
        return a.key > b.key;
    }
};

// Extra cost for tiles that hug obstacles, so routes prefer open lanes
// over one-tile squeezes and corners (bodies clip corners; crowds jam in
// narrow gaps). Only raises costs, so the octile heuristic stays
// admissible.
int32_t wallPenalty(const Grid& g, int x, int y) {
    int n = 0;
    for (int d = 0; d < 8; ++d) n += !g.passable(x + DX[d], y + DY[d]);
    return 4 * n;
}

bool stepAllowed(const Grid& g, int x, int y, int d) {
    int nx = x + DX[d], ny = y + DY[d];
    if (!g.passable(nx, ny)) return false;
    if (d >= 4 && (!g.passable(x + DX[d], y) || !g.passable(x, y + DY[d]))) return false;
    return true;
}

}  // namespace

bool Goal::contains(int x, int y) const {
    if (!ring) return x >= x0 && x <= x1 && y >= y0 && y <= y1;
    bool inOuter = x >= x0 - 1 && x <= x1 + 1 && y >= y0 - 1 && y <= y1 + 1;
    bool inInner = x >= x0 && x <= x1 && y >= y0 && y <= y1;
    return inOuter && !inInner;
}

bool Pathfinder::lineClear(const Grid& g, int x0, int y0, int x1, int y1) {
    int dx = x1 - x0, dy = y1 - y0;
    int nx = dx < 0 ? -dx : dx, ny = dy < 0 ? -dy : dy;
    int sx = dx < 0 ? -1 : 1, sy = dy < 0 ? -1 : 1;
    int x = x0, y = y0;
    if (!g.passable(x, y)) return false;
    for (int ix = 0, iy = 0; ix < nx || iy < ny;) {
        int64_t decision = int64_t(1 + 2 * ix) * ny - int64_t(1 + 2 * iy) * nx;
        if (decision == 0) {
            if (!g.passable(x + sx, y) || !g.passable(x, y + sy)) return false;
            x += sx;
            y += sy;
            ++ix;
            ++iy;
        } else if (decision < 0) {
            x += sx;
            ++ix;
        } else {
            y += sy;
            ++iy;
        }
        if (!g.passable(x, y)) return false;
    }
    return true;
}

bool Pathfinder::segmentClear(const Grid& g, Vec2 a, Vec2 b) {
    if (a.x < 0 || a.y < 0 || b.x < 0 || b.y < 0) return false;
    const int64_t dx = int64_t(b.x) - a.x, dy = int64_t(b.y) - a.y;
    const int sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1;
    // A point exactly on a tile edge: a segment starting there begins in
    // the tile it heads into, and one ending there only touches the edge
    // (it does not enter the next tile). The same rule either way, so a
    // segment and its mirror image cover mirror-image tiles.
    auto first = [](int32_t v, int64_t d) {
        return d < 0 && v % TILE_SUB == 0 ? v / TILE_SUB - 1 : v / TILE_SUB;
    };
    auto last = [](int32_t v, int64_t d) {
        return d > 0 && v % TILE_SUB == 0 ? v / TILE_SUB - 1 : v / TILE_SUB;
    };
    int tx = first(a.x, dx), ty = first(a.y, dy);
    const int ex = last(b.x, dx), ey = last(b.y, dy);
    if (!g.passable(tx, ty)) return false;
    const int64_t adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy;
    for (int guard = 0; (tx != ex || ty != ey) && guard < 4096; ++guard) {
        // Distance along each axis to the next tile boundary line, the
        // same measure both ways (a "+1" on the negative side made a ray
        // and its mirror image cross edges at different points).
        int64_t nx = sx > 0 ? int64_t(tx + 1) * TILE_SUB - a.x : int64_t(a.x) - int64_t(tx) * TILE_SUB;
        int64_t ny = sy > 0 ? int64_t(ty + 1) * TILE_SUB - a.y : int64_t(a.y) - int64_t(ty) * TILE_SUB;
        int step;  // 0 = x, 1 = y, 2 = corner
        if (adx == 0) step = 1;
        else if (ady == 0) step = 0;
        else {
            int64_t lhs = nx * ady, rhs = ny * adx;  // compare nx/adx with ny/ady
            step = lhs < rhs ? 0 : (lhs > rhs ? 1 : 2);
        }
        if (step == 2) {
            if (!g.passable(tx + sx, ty) || !g.passable(tx, ty + sy)) return false;
            tx += sx;
            ty += sy;
        } else if (step == 0) {
            tx += sx;
        } else {
            ty += sy;
        }
        if (!g.passable(tx, ty)) return false;
    }
    return true;
}

bool Pathfinder::thickClear(const Grid& g, Vec2 a, Vec2 b, int32_t r) {
    if (!segmentClear(g, a, b)) return false;
    if (r <= 0) return true;
    int64_t dx = int64_t(b.x) - a.x, dy = int64_t(b.y) - a.y;
    int32_t len = isqrt32(dx * dx + dy * dy);
    if (len == 0) return true;
    int32_t px = int32_t(-dy * r / len), py = int32_t(dx * r / len);
    return segmentClear(g, {a.x + px, a.y + py}, {b.x + px, b.y + py}) &&
           segmentClear(g, {a.x - px, a.y - py}, {b.x - px, b.y - py});
}

void Pathfinder::ensureRegions(const Grid& g) {
    if (regionVersion_ == g.version && regionW_ == g.w && regionH_ == g.h &&
        regions_.size() == size_t(g.w) * g.h)
        return;
    regionVersion_ = g.version;
    regionW_ = g.w;
    regionH_ = g.h;
    regions_.assign(size_t(g.w) * g.h, 0);
    penalty_.assign(size_t(g.w) * g.h, 0);
    for (int y = 0; y < g.h; ++y)
        for (int x = 0; x < g.w; ++x) penalty_[size_t(g.idx(x, y))] = uint8_t(wallPenalty(g, x, y));
    int next = 1;
    std::vector<int32_t> stack;
    for (int y = 0; y < g.h; ++y)
        for (int x = 0; x < g.w; ++x) {
            int i = g.idx(x, y);
            if (regions_[i] || !g.passable(x, y)) continue;
            regions_[i] = next;
            stack.push_back(i);
            while (!stack.empty()) {
                int c = stack.back();
                stack.pop_back();
                int cx = c % g.w, cy = c / g.w;
                for (int d = 0; d < 4; ++d) {
                    int nx = cx + DX[d], ny = cy + DY[d];
                    if (!g.passable(nx, ny)) continue;
                    int ni = g.idx(nx, ny);
                    if (regions_[ni]) continue;
                    regions_[ni] = next;
                    stack.push_back(ni);
                }
            }
            ++next;
        }
}

int Pathfinder::region(const Grid& g, int x, int y) {
    if (!g.passable(x, y)) return 0;
    ensureRegions(g);
    return regions_[g.idx(x, y)];
}

bool Pathfinder::nearestInRegion(const Grid& g, int x0, int y0, int x1, int y1, int r, int refx,
                                 int refy, int& ox, int& oy, Frame fr) {
    ensureRegions(g);
    // Doubled coordinates: the centre of an even-sized rectangle is exact.
    const int64_t cx2 = x0 + x1, cy2 = y0 + y1;
    const int x = int(cx2 / 2), y = int(cy2 / 2);
    const int maxR = std::max(g.w, g.h);
    int64_t best = INT64_MAX, bestRef = INT64_MAX;
    int32_t bestKey = INT32_MAX;
    int foundAt = -1;
    for (int rad = 0; rad <= maxR; ++rad) {
        // A tile in the next ring can still be nearer in straight-line
        // distance, so scan one ring past the first hit.
        if (foundAt >= 0 && rad > foundAt + 1) break;
        for (int yy = y - rad; yy <= y + rad; ++yy)
            for (int xx = x - rad; xx <= x + rad; ++xx) {
                if (rad > 0 && yy != y - rad && yy != y + rad && xx != x - rad && xx != x + rad)
                    continue;  // ring only
                if (!g.passable(xx, yy) || regions_[g.idx(xx, yy)] != r) continue;
                int64_t d = (2 * xx - cx2) * (2 * xx - cx2) + (2 * yy - cy2) * (2 * yy - cy2);
                // Ties go to the tile nearest the unit (side-neutral); a
                // scan-order tie-break sent one side's armies around to
                // the far corner of the enemy base.
                int64_t dr = int64_t(xx - refx) * (xx - refx) + int64_t(yy - refy) * (yy - refy);
                int32_t key = fr.canon(g, xx, yy);
                if (d < best || (d == best && (dr < bestRef || (dr == bestRef && key < bestKey)))) {
                    best = d;
                    bestRef = dr;
                    bestKey = key;
                    ox = xx;
                    oy = yy;
                    if (foundAt < 0) foundAt = rad;
                }
            }
    }
    return foundAt >= 0;
}

bool Pathfinder::findPath(const Grid& g, int sx, int sy, const Goal& goal, std::vector<Vec2>& out,
                          int32_t clearance, Frame fr) {
    out.clear();
    if (!g.passable(sx, sy)) return false;
    ensureRegions(g);
    ++searches;
    const int sr = regions_[g.idx(sx, sy)];

    Goal eff = goal;
    bool reachable = false;
    int ex0 = goal.ring ? goal.x0 - 1 : goal.x0, ey0 = goal.ring ? goal.y0 - 1 : goal.y0;
    int ex1 = goal.ring ? goal.x1 + 1 : goal.x1, ey1 = goal.ring ? goal.y1 + 1 : goal.y1;
    for (int y = ey0; y <= ey1 && !reachable; ++y)
        for (int x = ex0; x <= ex1; ++x)
            if (goal.contains(x, y) && g.passable(x, y) && regions_[g.idx(x, y)] == sr) {
                reachable = true;
                break;
            }
    if (!reachable) {
        int nx = sx, ny = sy;
        nearestInRegion(g, goal.x0, goal.y0, goal.x1, goal.y1, sr, sx, sy, nx, ny, fr);
        eff = Goal::tile(nx, ny);
        ex0 = ex1 = nx;
        ey0 = ey1 = ny;
    }
    if (eff.contains(sx, sy)) return true;

    const size_t n = size_t(g.w) * g.h;
    if (stamp_.size() != n) {
        stamp_.assign(n, 0);
        closed_.assign(n, 0);
        gScore_.assign(n, 0);
        parent_.assign(n, -1);
        gen_ = 0;
    }
    if (++gen_ == 0) {
        std::fill(stamp_.begin(), stamp_.end(), 0);
        std::fill(closed_.begin(), closed_.end(), 0);
        gen_ = 1;
    }
    auto heur = [&](int x, int y) {
        int dx = x < ex0 ? ex0 - x : (x > ex1 ? x - ex1 : 0);
        int dy = y < ey0 ? ey0 - y : (y > ey1 ? y - ey1 : 0);
        return octile(dx, dy);
    };
    std::priority_queue<HeapNode, std::vector<HeapNode>, HeapGreater> open;
    int s = g.idx(sx, sy);
    stamp_[s] = gen_;
    gScore_[s] = 0;
    parent_[s] = -1;
    // Doubled coordinates keep the goal-rectangle centre an integer.
    const int64_t gx2 = ex0 + ex1, gy2 = ey0 + ey1;
    const int64_t sdx = 2 * sx - gx2, sdy = 2 * sy - gy2;
    auto cross = [&](int x, int y) {
        int64_t c = (2 * x - gx2) * sdy - (2 * y - gy2) * sdx;
        return c < 0 ? -c : c;
    };
    int h0 = heur(sx, sy);
    open.push({h0, h0, 0, fr.canon(g, sx, sy), s});
    int found = -1;
    while (!open.empty()) {
        HeapNode cur = open.top();
        open.pop();
        if (closed_[cur.idx] == gen_) continue;
        closed_[cur.idx] = gen_;
        int cx = cur.idx % g.w, cy = cur.idx / g.w;
        if (eff.contains(cx, cy)) {
            found = cur.idx;
            break;
        }
        for (int d = 0; d < 8; ++d) {
            if (!stepAllowed(g, cx, cy, d)) continue;
            int nx = cx + DX[d], ny = cy + DY[d];
            int ni = g.idx(nx, ny);
            if (closed_[ni] == gen_) continue;
            int32_t ng = gScore_[cur.idx] + (d >= 4 ? 14 : 10) + penalty_[size_t(ni)];
            if (stamp_[ni] != gen_ || ng < gScore_[ni]) {
                stamp_[ni] = gen_;
                gScore_[ni] = ng;
                parent_[ni] = cur.idx;
                int hh = heur(nx, ny);
                open.push({ng + hh, hh, cross(nx, ny), fr.canon(g, nx, ny), ni});
            }
        }
    }
    if (found < 0) return true;  // should not happen: goal was reachable

    std::vector<int32_t> tiles;
    for (int c = found; c != -1; c = parent_[c]) tiles.push_back(c);
    std::reverse(tiles.begin(), tiles.end());  // tiles[0] = start

    // String pulling: from each anchor, advance while the line stays clear.
    size_t cur = 0;
    while (cur + 1 < tiles.size()) {
        size_t j = cur + 1;
        int ax = tiles[cur] % g.w, ay = tiles[cur] / g.w;
        while (j + 1 < tiles.size() &&
               lineClear(g, ax, ay, tiles[j + 1] % g.w, tiles[j + 1] / g.w) &&
               thickClear(g, tileCenterVec(ax, ay),
                          tileCenterVec(tiles[j + 1] % g.w, tiles[j + 1] / g.w), clearance))
            ++j;
        out.push_back(tileCenterVec(tiles[j] % g.w, tiles[j] / g.w));
        cur = j;
    }
    return true;
}

const FlowField& Pathfinder::flow(const Grid& g, int gx, int gy, uint32_t now) {
    if (flows_.capacity() < 8) flows_.reserve(8);
    ensureRegions(g);
    for (auto& f : flows_)
        if (f.gx == gx && f.gy == gy && f.version == g.version &&
            f.cost.size() == size_t(g.w) * g.h) {
            f.lastUse = now;
            return f;
        }
    FlowField* slot;
    if (flows_.size() < 8) {
        flows_.emplace_back();
        slot = &flows_.back();
    } else {
        slot = &flows_[0];
        for (auto& f : flows_)
            if (f.lastUse < slot->lastUse) slot = &f;
    }
    ++flowBuilds;
    slot->gx = gx;
    slot->gy = gy;
    slot->version = g.version;
    slot->lastUse = now;
    slot->cost.assign(size_t(g.w) * g.h, UINT32_MAX);
    if (!g.passable(gx, gy)) return *slot;
    struct QN {
        uint32_t c;
        int32_t idx;
        bool operator>(const QN& o) const { return c != o.c ? c > o.c : idx > o.idx; }
    };
    std::priority_queue<QN, std::vector<QN>, std::greater<QN>> q;
    int gi = g.idx(gx, gy);
    slot->cost[gi] = 0;
    q.push({0, gi});
    while (!q.empty()) {
        QN c = q.top();
        q.pop();
        if (c.c != slot->cost[c.idx]) continue;
        int cx = c.idx % g.w, cy = c.idx / g.w;
        for (int d = 0; d < 8; ++d) {
            if (!stepAllowed(g, cx, cy, d)) continue;
            int ni = g.idx(cx + DX[d], cy + DY[d]);
            uint32_t nc = c.c + (d >= 4 ? 14u : 10u) + uint32_t(penalty_[size_t(c.idx)]);
            if (nc < slot->cost[ni]) {
                slot->cost[ni] = nc;
                q.push({nc, ni});
            }
        }
    }
    return *slot;
}

bool Pathfinder::flowSteer(const Grid& g, const FlowField& f, Vec2 from, int32_t r, int& ox,
                           int& oy, Frame fr) {
    const int tx = tileOf(from.x), ty = tileOf(from.y);
    if (!g.inside(tx, ty) || f.cost[g.idx(tx, ty)] == UINT32_MAX) return false;
    // Goal in plain view: head straight for it. Following the field's
    // 8-direction descent instead would funnel a whole group onto the
    // same diagonal and row (single-file "snake").
    if (lineClear(g, tx, ty, f.gx, f.gy) && thickClear(g, from, tileCenterVec(f.gx, f.gy), r)) {
        ox = f.gx;
        oy = f.gy;
        return true;
    }
    ox = tx;
    oy = ty;
    int cx = tx, cy = ty;
    for (int step = 0; step < 8; ++step) {
        uint32_t best = f.cost[g.idx(cx, cy)];
        int bd = -1;
        int64_t bestDot = 0;
        for (int k = 0; k < 8; ++k) {
            const int d = frameDir(fr, k);
            if (!stepAllowed(g, cx, cy, d)) continue;
            uint32_t c = f.cost[g.idx(cx + DX[d], cy + DY[d])];
            // Equal-cost steps: prefer the one pointing most toward the
            // goal (side-neutral, see HeapGreater), then direction order.
            int64_t dot = int64_t(DX[d]) * (f.gx - cx) + int64_t(DY[d]) * (f.gy - cy);
            if (d >= 4) dot = dot * 10 / 14;
            if (c < best || (c == best && bd >= 0 && dot > bestDot)) {
                best = c;
                bd = d;
                bestDot = dot;
            }
        }
        if (bd < 0) break;
        cx += DX[bd];
        cy += DY[bd];
        if (!lineClear(g, tx, ty, cx, cy) || !thickClear(g, from, tileCenterVec(cx, cy), r)) break;
        ox = cx;
        oy = cy;
    }
    if (ox == tx && oy == ty && f.cost[g.idx(tx, ty)] != 0) {
        // No clear line even one step down (should not happen): take it.
        for (int k = 0; k < 8; ++k) {
            const int d = frameDir(fr, k);
            if (stepAllowed(g, tx, ty, d) &&
                f.cost[g.idx(tx + DX[d], ty + DY[d])] < f.cost[g.idx(tx, ty)]) {
                ox = tx + DX[d];
                oy = ty + DY[d];
                break;
            }
        }
    }
    return true;
}

}  // namespace rts
