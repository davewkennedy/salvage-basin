// Random map generator (SRS-RMG-001..008, SDD section 4a). Seeded and in
// integer maths only, like the sim: the same spec always gives the same
// map, so a replay of a random map names only its spec.
//
// A spec is a map name the loader understands in place of a file:
//   random:<style>:<seed>[:<sym>[:<mod>]]
//     style  basin | canyon | lakes
//     seed   0 .. 4294967295
//     sym    rot (180-degree rotation, default) | mirror (left-right)
//            | ffa4 | ffa3: free-for-all, mirrored left-right and
//            top-bottom (four corner starts, 88 x 72); ffa3 leaves the
//            bottom-left corner empty (its resources stay)
//     mod    (optional, after sym) a twist for the daily challenge:
//            squalls (dust storms every ~3 min), calm (no storms),
//            drought (springs never refill), lean (half the starting
//            stock), rich (more scrap and salt at the start), armed
//            (each side starts with 2 melee_a and a ranged_a). The
//            layout is the same as without it.
// MapDef::loadFile("random:canyon:42") (also "maps/random:canyon:42")
// calls generateMap.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

#include "rts/map.h"

namespace rts {

enum class MapStyle : uint8_t { Basin = 0, Canyon = 1, Lakes = 2 };
enum class MapSym : uint8_t { Rotate = 0, Mirror = 1, Quad = 2 };

struct MapGenParams {
    MapStyle style = MapStyle::Basin;
    MapSym sym = MapSym::Rotate;
    uint32_t seed = 1;
    int w = 72, h = 56;   // Quad: 88 x 72 (parseMapSpec sets it)
    int players = 2;      // Quad: 3 or 4
    std::string mod;      // "" or one of mapMods() (the 5th spec part)
};

// The daily-challenge modifiers a spec may name, in a fixed order (the
// web build picks one by the date): squalls calm drought lean rich armed.
const std::vector<std::string>& mapMods();

// What the generator checked (and what the fairness test reads).
struct MapGenReport {
    int attempts = 0;          // layouts tried before one passed
    bool reachable = false;    // base to base, and every node and HQ ring
    int pocketsFilled = 0;     // cut-off open tiles turned to rock
    int fairRadius = 16;       // tiles around each HQ centre
    // Resource amount within fairRadius of each player's HQ.
    std::vector<std::vector<int32_t>> nearAmount;  // [player 0..n-1][res]
    int chokeTiles = 0;        // open tiles with rock on two opposite sides
    int waterTiles = 0;
    int rockTiles = 0;
};

bool parseMapSpec(const std::string& spec, MapGenParams& out);
std::string mapSpecName(const MapGenParams& p);  // "random:canyon:42:rot"
const char* mapStyleName(MapStyle s);

// Builds a 2-player map (3-4 for ffa). Never fails for a valid spec: if no layout of
// the style passes the checks in a few attempts, it falls back to an
// open basin, which always does.
bool generateMap(const MapGenParams& p, MapDef& out, std::string& err,
                 MapGenReport* report = nullptr);

// The checks the generator applies (also used by tests on any map):
// every open tile region that holds an HQ, a node side or a start unit
// is the same region; returns false and a reason if not.
bool checkMapReachable(const MapDef& m, std::string& why);

// The map as text in the hand-made format (maps/*.txt).
std::string mapToText(const MapDef& m, const std::string& comment);

}  // namespace rts
