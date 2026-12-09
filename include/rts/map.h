// Hand-made map text format (SRS-MAP-001..004). See SDD section 4.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

#include "rts/data.h"

namespace rts {

enum Terrain : uint8_t { T_OPEN = 0, T_BLOCKED = 1, T_WATER = 2 };

struct MapPlayer {
    int id = 0;
    int32_t stock[NUM_RES] = {0, 0, 0, 0};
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

    static bool parse(const std::string& text, const std::string& file, MapDef& out,
                      std::string& err);
    static bool loadFile(const std::string& path, MapDef& out, std::string& err);
};

}  // namespace rts
