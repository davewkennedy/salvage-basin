// Kind definitions loaded from data files (SRS-DAT-001..003).
// Every unit, building and node kind is data; names are neutral keys.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

namespace rts {

constexpr int NUM_RES = 4;

enum class Category : uint8_t { Unit, Building, Node };

struct KindDef {
    std::string name;
    Category cat = Category::Unit;
    int32_t hp = 1;
    int32_t sight = 0;        // tiles
    int32_t armor = 0;
    int32_t cost[NUM_RES] = {0, 0, 0, 0};
    int32_t cls = 0;          // counter class index

    // Units
    int32_t radius = 64;      // sub-units
    int32_t speed = 0;        // sub-units per tick (converted at load)
    int32_t trainTicks = 0;
    int32_t attack = 0;
    int32_t range = 0;        // sub-units beyond contact
    int32_t reloadTicks = 20;
    int32_t accuracy = 100;   // percent
    int32_t carry = 0;        // 0 = cannot gather
    int32_t gatherRate = 0;   // resource per 10 seconds
    bool canBuild = false;

    // Buildings and nodes
    int32_t size = 1;         // footprint edge in tiles
    int32_t buildTicks = 0;
    uint32_t dropoffMask = 0; // bit r = accepts resource r
    std::vector<uint16_t> trains;
    int32_t popProvided = 0;
    bool canTrade = false;    // a Conversion Depot: trades one resource for another

    // Nodes
    int32_t resource = 0;
    int32_t amount = 0;

    bool isUnit() const { return cat == Category::Unit; }
    bool isBuilding() const { return cat == Category::Building; }
    bool isNode() const { return cat == Category::Node; }
};

struct GameData {
    std::vector<KindDef> kinds;
    std::vector<std::string> classes;          // counter classes
    std::vector<std::vector<int32_t>> counters; // [atk][tgt] percent
    std::string resNames[NUM_RES] = {"res_a", "res_b", "res_c", "res_d"};
    int32_t popMax = 200;

    // Conversion Depot trade (SRS-TRD-001). A trade of `lot` units of one
    // resource yields floor(lot * value[from] * (100-fee) / (value[to] *
    // 100)) of another. Relative values set the exchange rate; the fee is
    // the house cut taken on every trade. Defaults: equal values, no cut
    // (a depot kind in the data turns trading on; the fee makes it cost).
    int32_t tradeValue[NUM_RES] = {1, 1, 1, 1};
    int32_t tradeFeePct = 0;   // 0..95
    int32_t tradeLot = 100;    // input units per lot

    // Returns kind index or -1.
    int find(const std::string& name) const;
    int32_t counter(int32_t atkCls, int32_t tgtCls) const;

    // Parse the INI-like kinds format. On error returns false and sets
    // err to "file:line: problem".
    static bool parse(const std::string& text, const std::string& file,
                      GameData& out, std::string& err);
    static bool loadFile(const std::string& path, GameData& out, std::string& err);
};

bool readTextFile(const std::string& path, std::string& out);

}  // namespace rts
