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
bool symmetric(const MapDef& m, MapSym sym, std::string& why) {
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
                                 "[:rot|mirror])\n", spec.c_str());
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
        std::printf("// attempts=%d pockets_filled=%d rock=%d water=%d choke=%d near(r=%d) "
                    "P1=%d/%d/%d/%d P2=%d/%d/%d/%d\n",
                    r.attempts, r.pocketsFilled, r.rockTiles, r.waterTiles, r.chokeTiles,
                    r.fairRadius, r.nearAmount[0][0], r.nearAmount[0][1], r.nearAmount[0][2],
                    r.nearAmount[0][3], r.nearAmount[1][0], r.nearAmount[1][1],
                    r.nearAmount[1][2], r.nearAmount[1][3]);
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
        for (int sy = 0; sy < 2; ++sy)
            for (int s = 1; s <= check; ++s) {
                MapGenParams p;
                p.style = MapStyle(st);
                p.sym = MapSym(sy);
                p.seed = uint32_t(s);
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
                if (!symmetric(a, p.sym, why)) bad("not symmetric: " + why);
                if (!checkMapReachable(a, why)) bad("reachability: " + why);
                if (r.nearAmount[0] != r.nearAmount[1]) bad("unequal resources near the HQs");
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
