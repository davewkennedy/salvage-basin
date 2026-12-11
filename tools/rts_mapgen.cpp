// Random map tool (docs/SDD-draft.txt section 4a).
//   rts_mapgen SPEC              print the map (hand-made map format) and
//                                what the generator checked, e.g.
//                                rts_mapgen random:canyon:42
//   rts_mapgen --check N         fairness and safety over seeds 1..N for
//                                every style and symmetry: same spec ->
//                                same map; exact symmetry of terrain and
//                                entities; one open region holds every
//                                HQ, node side and worker; equal resource
//                                nodes near each HQ; the world loads.
//                                Exit 1 on any failure.
//   [--data F]                   kinds file for the load check
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>

#include "rts/mapgen.h"
#include "rts/world.h"

using namespace rts;

namespace {

bool sameMap(const MapDef& a, const MapDef& b) {
    if (a.w != b.w || a.h != b.h || a.terrain != b.terrain) return false;
    if (a.entities.size() != b.entities.size()) return false;
    for (size_t i = 0; i < a.entities.size(); ++i) {
        const auto &x = a.entities[i], &y = b.entities[i];
        if (x.kind != y.kind || x.owner != y.owner || x.x != y.x || x.y != y.y) return false;
    }
    return true;
}

// Every tile equals its image; every entity has an image entity of the
// same kind (owner 1 <-> 2, nodes stay neutral).
bool symmetricQuad(const MapDef& m, int players, std::string& why);

bool symmetric(const MapDef& m, MapSym sym, std::string& why, int players = 2) {
    if (sym == MapSym::Quad) return symmetricQuad(m, players, why);
    auto imgT = [&](int x, int y, int& ox, int& oy) {
        ox = m.w - 1 - x;
        oy = sym == MapSym::Rotate ? m.h - 1 - y : y;
    };
    for (int y = 0; y < m.h; ++y)
        for (int x = 0; x < m.w; ++x) {
            int ix, iy;
            imgT(x, y, ix, iy);
            if (m.terrain[size_t(y * m.w + x)] != m.terrain[size_t(iy * m.w + ix)]) {
                why = "terrain differs at " + std::to_string(x) + "," + std::to_string(y);
                return false;
            }
        }
    for (auto& e : m.entities) {
        int s = e.kind == "hq" ? 3 : 1;
        int ox = m.w - e.x - s, oy = sym == MapSym::Rotate ? m.h - e.y - s : e.y;
        int owner = e.owner == 0 ? 0 : 3 - e.owner;
        bool found = false;
        for (auto& f : m.entities)
            if (f.kind == e.kind && f.owner == owner && f.x == ox && f.y == oy) found = true;
        if (!found) {
            why = e.kind + " at " + std::to_string(e.x) + "," + std::to_string(e.y) +
                  " has no image";
            return false;
        }
    }
    return true;
}

// Free-for-all: terrain and nodes mirror left-right and top-bottom;
// player p's entities are player 1's under the flip of its corner (2
// both, 3 left-right, 4 top-bottom); with 3 players the bottom-left
// corner holds no player's entities.
bool symmetricQuad(const MapDef& m, int players, std::string& why) {
    for (int y = 0; y < m.h; ++y)
        for (int x = 0; x < m.w; ++x) {
            uint8_t v = m.terrain[size_t(y * m.w + x)];
            if (v != m.terrain[size_t(y * m.w + (m.w - 1 - x))] ||
                v != m.terrain[size_t((m.h - 1 - y) * m.w + x)]) {
                why = "terrain differs at " + std::to_string(x) + "," + std::to_string(y);
                return false;
            }
        }
    auto has = [&](const std::string& kind, int owner, int x, int y) {
        for (auto& f : m.entities)
            if (f.kind == kind && f.owner == owner && f.x == x && f.y == y) return true;
        return false;
    };
    int perPlayer[5] = {0, 0, 0, 0, 0};
    for (auto& e : m.entities) {
        int s = e.kind == "hq" ? 3 : 1;
        int fx = m.w - e.x - s, fy = m.h - e.y - s;
        if (e.owner == 0) {
            if (!has(e.kind, 0, fx, e.y) || !has(e.kind, 0, e.x, fy)) {
                why = e.kind + " at " + std::to_string(e.x) + "," + std::to_string(e.y) +
                      " has no image";
                return false;
            }
            continue;
        }
        if (e.owner < 1 || e.owner > players) {
            why = "owner " + std::to_string(e.owner);
            return false;
        }
        ++perPlayer[e.owner];
        if (e.owner != 1) continue;
        const int ox[4] = {0, fx, fx, e.x}, oy[4] = {0, fy, e.y, fy};
        for (int p = 2; p <= players; ++p)
            if (!has(e.kind, p, ox[p - 1], oy[p - 1])) {
                why = e.kind + " of player 1 at " + std::to_string(e.x) + "," +
                      std::to_string(e.y) + " has no image for player " + std::to_string(p);
                return false;
            }
    }
    for (int p = 2; p <= players; ++p)
        if (perPlayer[p] != perPlayer[1]) {
            why = "player " + std::to_string(p) + " starts with a different count";
            return false;
        }
    return true;
}

}  // namespace

int main(int argc, char** argv) {
    std::string dataPath = "data/kinds.txt", spec;
    int check = 0;
    for (int i = 1; i < argc; ++i) {
        if (!std::strcmp(argv[i], "--check") && i + 1 < argc) check = std::atoi(argv[++i]);
        else if (!std::strcmp(argv[i], "--data") && i + 1 < argc) dataPath = argv[++i];
        else if (argv[i][0] != '-') spec = argv[i];
        else {
            std::fprintf(stderr, "usage: rts_mapgen SPEC | --check N [--data F]\n");
            return 2;
        }
    }
    if (!check) {
        MapGenParams p;
        if (!parseMapSpec(spec, p)) {
            std::fprintf(stderr, "not a map spec: '%s' (random:<basin|canyon|lakes>:<seed>"
                                 "[:rot|mirror|ffa4|ffa3])\n", spec.c_str());
            return 2;
        }
        MapDef m;
        MapGenReport r;
        std::string err;
        if (!generateMap(p, m, err, &r)) {
            std::fprintf(stderr, "error: %s\n", err.c_str());
            return 1;
        }
        std::printf("%s", mapToText(m, mapSpecName(p)).c_str());
        std::printf("// attempts=%d pockets_filled=%d rock=%d water=%d choke=%d near(r=%d)",
                    r.attempts, r.pocketsFilled, r.rockTiles, r.waterTiles, r.chokeTiles,
                    r.fairRadius);
        for (size_t pl = 0; pl < r.nearAmount.size(); ++pl)
            std::printf(" P%zu=%d/%d/%d/%d", pl + 1, r.nearAmount[pl][0], r.nearAmount[pl][1],
                        r.nearAmount[pl][2], r.nearAmount[pl][3]);
        std::printf("\n");
        return 0;
    }
    auto data = std::make_shared<GameData>();
    std::string err;
    if (!GameData::loadFile(dataPath, *data, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }
    int failures = 0, maps = 0, fallbacks = 0, maxAttempts = 0;
    long chokeSum[3] = {0, 0, 0}, waterSum[3] = {0, 0, 0}, rockSum[3] = {0, 0, 0};
    long cnt[3] = {0, 0, 0};
    for (int st = 0; st < 3; ++st)
        for (int sy = 0; sy < 4; ++sy)
            for (int s = 1; s <= check; ++s) {
                static const char* const kSym[4] = {"rot", "mirror", "ffa4", "ffa3"};
                MapGenParams p;
                parseMapSpec(std::string("random:") + mapStyleName(MapStyle(st)) + ":" +
                                 std::to_string(s) + ":" + kSym[sy],
                             p);
                std::string name = mapSpecName(p), why;
                auto bad = [&](const std::string& w) {
                    if (++failures <= 20) std::printf("FAIL %s: %s\n", name.c_str(), w.c_str());
                };
                MapDef a, b;
                MapGenReport r;
                ++maps;
                if (!generateMap(p, a, err, &r)) {
                    bad(err);
                    continue;
                }
                if (r.attempts > 8) ++fallbacks;
                if (r.attempts > maxAttempts) maxAttempts = r.attempts;
                chokeSum[st] += r.chokeTiles;
                waterSum[st] += r.waterTiles;
                rockSum[st] += r.rockTiles;
                ++cnt[st];
                if (!MapDef::loadFile(name, b, err) || !sameMap(a, b))
                    bad("the same spec gave a different map");
                if (!symmetric(a, p.sym, why, p.players)) bad("not symmetric: " + why);
                if (!checkMapReachable(a, why)) bad("reachability: " + why);
                for (size_t pl = 1; pl < r.nearAmount.size(); ++pl)
                    if (r.nearAmount[0] != r.nearAmount[pl]) bad("unequal resources near the HQs");
                int near = 0;
                for (int v : r.nearAmount[0]) near += v;
                if (r.nearAmount[0][0] < 4 || r.nearAmount[0][1] < 9) bad("too few base resources");
                (void)near;
                World w;
                if (!World::create(data, a, 1, w, err)) bad("world: " + err);
            }
    for (int st = 0; st < 3; ++st)
        if (cnt[st])
            std::printf("%-6s maps=%ld avg rock=%ld water=%ld choke=%ld\n",
                        mapStyleName(MapStyle(st)), cnt[st], rockSum[st] / cnt[st],
                        waterSum[st] / cnt[st], chokeSum[st] / cnt[st]);
    std::printf("checked %d maps: %d failures, %d fell back to basin, max attempts %d\n", maps,
                failures, fallbacks, maxAttempts);
    return failures ? 1 : 0;
}
