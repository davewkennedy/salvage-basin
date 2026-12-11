// Tile grid, A*, connectivity and flow fields (SDD section 5).
#pragma once
#include <cstdint>
#include <vector>

#include "rts/fixed.h"

namespace rts {

struct Grid {
    int w = 0;
    int h = 0;
    std::vector<uint8_t> terrain;  // Terrain per tile
    std::vector<uint8_t> occ;      // 1 = covered by a building or node
    uint32_t version = 1;          // bumps on any occupancy change

    bool inside(int x, int y) const { return x >= 0 && y >= 0 && x < w && y < h; }
    int idx(int x, int y) const { return y * w + x; }
    // Land movement class (the only one in phase 1).
    bool passable(int x, int y) const {
        return inside(x, y) && terrain[size_t(idx(x, y))] == 0 && occ[size_t(idx(x, y))] == 0;
    }
};

// A goal is a tile rectangle (inclusive). With ring = true the goal is
// the passable tiles touching the rectangle (8-neighbourhood), e.g. "walk
// up to that building".
struct Goal {
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    bool ring = false;
    static Goal tile(int x, int y) { return {x, y, x, y, false}; }
    static Goal around(int x, int y, int size) { return {x, y, x + size - 1, y + size - 1, true}; }
    bool contains(int x, int y) const;
};

struct FlowField {
    int gx = -1, gy = -1;
    uint32_t version = 0;
    uint32_t lastUse = 0;
    std::vector<uint32_t> cost;  // integrated cost to goal; UINT32_MAX = none
};

// A player's frame: which way its start faces, as signs (+1 or -1) on x
// and y (from where its start sits against the map centre). Ties that
// would otherwise go by tile index or direction order are broken in the
// frame instead, so on a symmetric map mirrored players make mirrored
// choices (fairness: a tile-index tie always favours up/left).
struct Frame {
    int8_t sx = 1, sy = 1;
    // Tile index as seen from this frame.
    int32_t canon(const Grid& g, int x, int y) const {
        return (sy > 0 ? y : g.h - 1 - y) * g.w + (sx > 0 ? x : g.w - 1 - x);
    }
    // The tile of a sub-unit coordinate, a point on a tile edge counted
    // in the tile on this frame's near side (the centre of an even-sized
    // building is a tile corner: plain rounding sent every player's
    // armies to the corner tile below-right of it).
    int32_t tileX(int32_t v) const { return sx > 0 || v <= 0 ? v / TILE_SUB : (v - 1) / TILE_SUB; }
    int32_t tileY(int32_t v) const { return sy > 0 || v <= 0 ? v / TILE_SUB : (v - 1) / TILE_SUB; }
};

class Pathfinder {
public:
    // A* from tile (sx,sy) to goal. If the goal is unreachable, plans to
    // the nearest reachable tile instead (SRS-MOV-002). Output waypoints
    // are string-pulled tile centres, excluding the start tile; a
    // shortcut is taken only if a body of radius `clearance` (sub-units)
    // fits along it. Returns false only if the start tile is blocked.
    bool findPath(const Grid& g, int sx, int sy, const Goal& goal, std::vector<Vec2>& out,
                  int32_t clearance = 0, Frame fr = Frame());

    // True if a unit can walk the straight line between two tile centres
    // (supercover; corner touches need both side tiles open).
    static bool lineClear(const Grid& g, int x0, int y0, int x1, int y1);

    // Exact segment test in sub-units: every tile the segment a-b touches
    // is passable (corner crossings need both side tiles).
    static bool segmentClear(const Grid& g, Vec2 a, Vec2 b);
    // Segment test for a body of radius r: the centre line and the two
    // parallel lines offset by r are all clear.
    static bool thickClear(const Grid& g, Vec2 a, Vec2 b, int32_t r);

    // Connectivity region id of a passable tile (0 = impassable).
    int region(const Grid& g, int x, int y);

    // Nearest passable tile in region r to the centre of the tile
    // rectangle x0..x1, y0..y1; ties go to the tile nearest (refx,refy).
    // Returns false if none.
    bool nearestInRegion(const Grid& g, int x0, int y0, int x1, int y1, int r, int refx, int refy,
                         int& ox, int& oy, Frame fr = Frame());

    // Shared flow field for a goal tile (cached, LRU of 8).
    const FlowField& flow(const Grid& g, int gx, int gy, uint32_t now);

    // Steering target for a unit at `from` (radius r) using a flow field:
    // the furthest tile up to 8 steps downhill that its body can reach in
    // a straight line. Returns false if the unit's tile has no route.
    static bool flowSteer(const Grid& g, const FlowField& f, Vec2 from, int32_t r, int& ox,
                          int& oy, Frame fr = Frame());

    uint64_t searches = 0;     // stats, not state
    uint64_t flowBuilds = 0;

private:
    void ensureRegions(const Grid& g);
    std::vector<int32_t> gScore_;
    std::vector<int32_t> parent_;
    std::vector<uint32_t> stamp_;
    std::vector<uint32_t> closed_;
    uint32_t gen_ = 0;
    std::vector<int32_t> regions_;
    std::vector<uint8_t> penalty_;  // per-tile wall-hugging cost
    uint32_t regionVersion_ = 0;
    int regionW_ = 0, regionH_ = 0;
    std::vector<FlowField> flows_;
};

}  // namespace rts
