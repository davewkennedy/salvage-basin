// Hand-made map text format (SRS-MAP-001..004). See SDD section 4.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

#include "rts/data.h"
#include "rts/scenario.h"

namespace rts {

enum Terrain : uint8_t { T_OPEN = 0, T_BLOCKED = 1, T_WATER = 2 };

struct MapPlayer {
    int id = 0;
    int32_t stock[NUM_RES] = {0, 0, 0, 0};
    // Computer player for this slot when no person plays it: 0 none,
    // 1 easy, 2 normal, 3 hard ("player ... ai none|easy|normal|hard").
    int ai = 2;
    // "player <id> name <text>": what the story calls this side (a clan
    // name, e.g. "Ash Wind"); empty = the view's default. Display only.
    std::string name;
    // "player <id> civil": a side of townsfolk. Player 1's idle units
    // do not pick its units as targets (mission 7's field folk).
    bool civil = false;
    // "player <id> style <plain|rusher|boomer|turtle>": the computer
    // player's personality on this map (SRS-AI-008); '' = the default
    // (plain on a mission). Easy and hard only. Not hashed.
    std::string style;
};

struct MapEntity {
    std::string kind;
    int owner = 0;
    int x = 0;  // tile; top-left for buildings and nodes
    int y = 0;
    int line = 0;
};

struct MapDef {
    int w = 0;
    int h = 0;
    std::vector<uint8_t> terrain;  // row-major, w*h
    std::vector<MapPlayer> players;
    std::vector<MapEntity> entities;
    ScenarioDef scenario;  // triggers (rts/scenario.h); empty on most maps
    // "weather storms": dust storms come and go (World, SDD 13).
    bool storms = false;
    // "weather squalls": storms, and closer together (the daily
    // challenge's "squalls"): the first at 2-3 min, then every 2.5-3.5.
    bool squalls = false;
    // "springs refill": water nodes (resource 0) slowly fill up again.
    bool refill = false;

    static bool parse(const std::string& text, const std::string& file, MapDef& out,
                      std::string& err);
    static bool loadFile(const std::string& path, MapDef& out, std::string& err);
};

}  // namespace rts
