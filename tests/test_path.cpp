// Pathfinding (SRS-MOV-001, MOV-002; SDD section 5).
#include "test.h"

using namespace rts;

namespace {

Grid gridFrom(const std::vector<std::string>& rows) {
    Grid g;
    g.h = int(rows.size());
    g.w = int(rows[0].size());
    g.terrain.resize(size_t(g.w) * g.h);
    g.occ.assign(size_t(g.w) * g.h, 0);
    for (int y = 0; y < g.h; ++y)
        for (int x = 0; x < g.w; ++x) g.terrain[size_t(g.idx(x, y))] = rows[size_t(y)][size_t(x)] == '#';
    return g;
}

// Every leg between consecutive waypoints (from the start) is walkable.
bool pathValid(const Grid& g, int sx, int sy, const std::vector<Vec2>& p) {
    int px = sx, py = sy;
    for (auto& v : p) {
        int x = tileOf(v.x), y = tileOf(v.y);
        if (!Pathfinder::lineClear(g, px, py, x, y)) return false;
        px = x;
        py = y;
    }
    return true;
}

}  // namespace

TEST(astar_straight_line_is_one_waypoint) {
    Grid g = gridFrom(std::vector<std::string>(32, std::string(32, '.')));
    Pathfinder pf;
    std::vector<Vec2> p;
    REQUIRE(pf.findPath(g, 1, 1, Goal::tile(20, 9), p));
    REQUIRE(p.size() == 1);
    CHECK(p[0] == tileCenterVec(20, 9));
}

TEST(astar_goes_around_wall_through_gap) {
    std::vector<std::string> rows(32, std::string(32, '.'));
    for (int y = 0; y < 30; ++y) rows[size_t(y)][10] = '#';  // gap at y = 30, 31
    Grid g = gridFrom(rows);
    Pathfinder pf;
    std::vector<Vec2> p;
    REQUIRE(pf.findPath(g, 2, 2, Goal::tile(20, 2), p));
    REQUIRE(!p.empty());
    CHECK(p.back() == tileCenterVec(20, 2));
    CHECK(pathValid(g, 2, 2, p));
    bool usedGap = false;
    for (auto& v : p) usedGap |= tileOf(v.y) >= 30;
    CHECK(usedGap);
}

TEST(astar_no_corner_cutting) {
    std::vector<std::string> rows(32, std::string(32, '.'));
    rows[5][5] = '#';
    rows[6][6] = '#';
    Grid g = gridFrom(rows);
    CHECK(!Pathfinder::lineClear(g, 5, 6, 6, 5));  // squeezes between corners
    CHECK(Pathfinder::lineClear(g, 4, 4, 4, 9));
    Pathfinder pf;
    std::vector<Vec2> p;
    REQUIRE(pf.findPath(g, 5, 6, Goal::tile(6, 5), p));
    CHECK(p.size() >= 2);
    CHECK(pathValid(g, 5, 6, p));
}

TEST(astar_unreachable_goal_goes_to_nearest) {  // SRS-MOV-002
    std::vector<std::string> rows(32, std::string(32, '.'));
    for (int i = 18; i <= 24; ++i) {
        rows[18][size_t(i)] = rows[24][size_t(i)] = '#';
        rows[size_t(i)][18] = rows[size_t(i)][24] = '#';
    }
    Grid g = gridFrom(rows);
    Pathfinder pf;
    std::vector<Vec2> p;
    REQUIRE(pf.findPath(g, 2, 21, Goal::tile(21, 21), p));  // inside the box
    REQUIRE(!p.empty());
    // Nearest open tiles outside the box are 4 tiles straight out.
    int ex = tileOf(p.back().x), ey = tileOf(p.back().y);
    CHECK((ex - 21) * (ex - 21) + (ey - 21) * (ey - 21) == 16);
    CHECK(pathValid(g, 2, 21, p));
    CHECK(pf.region(g, 2, 21) != pf.region(g, 21, 21));
}

TEST(astar_ring_goal_stops_next_to_footprint) {
    std::vector<std::string> rows(32, std::string(32, '.'));
    for (int y = 10; y < 13; ++y)
        for (int x = 10; x < 13; ++x) rows[size_t(y)][size_t(x)] = '#';
    Grid g = gridFrom(rows);
    Pathfinder pf;
    std::vector<Vec2> p;
    REQUIRE(pf.findPath(g, 1, 1, Goal::around(10, 10, 3), p));
    REQUIRE(!p.empty());
    int ex = tileOf(p.back().x), ey = tileOf(p.back().y);
    CHECK(Goal::around(10, 10, 3).contains(ex, ey));
    CHECK(ex == 9 && ey == 9);  // nearest ring tile from the north-west
}

TEST(flow_field_leads_to_goal) {
    std::vector<std::string> rows(40, std::string(40, '.'));
    for (int y = 0; y < 35; ++y) rows[size_t(y)][20] = '#';
    Grid g = gridFrom(rows);
    Pathfinder pf;
    const FlowField& f = pf.flow(g, 35, 5, 0);
    CHECK(f.cost[size_t(g.idx(35, 5))] == 0);
    // Follow the steering targets from the far side; must reach the goal.
    int x = 2, y = 2, steps = 0;
    while ((x != 35 || y != 5) && steps < 100) {
        int ox, oy;
        REQUIRE(Pathfinder::flowSteer(g, f, tileCenterVec(x, y), 64, ox, oy));
        REQUIRE(Pathfinder::lineClear(g, x, y, ox, oy));
        REQUIRE(ox != x || oy != y);
        x = ox;
        y = oy;
        ++steps;
    }
    CHECK(x == 35 && y == 5);
    CHECK(steps < 30);
    // Cached: asking again does not rebuild.
    uint64_t builds = pf.flowBuilds;
    pf.flow(g, 35, 5, 1);
    CHECK(pf.flowBuilds == builds);
}
