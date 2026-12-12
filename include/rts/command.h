// Commands: the only way to change the simulation from outside
// (SRS-CMD-001..005, SDD section 7).
#pragma once
#include <cstdint>
#include <vector>

namespace rts {

using EntityId = uint32_t;

// Rally: units = the player's buildings; x, y = tile; target = a
// resource node (new gatherers go and gather it) or 0. A tile inside
// the building clears the rally point.
// Concede (round 3): the issuing player gives up the match (marked
// defeated; no other fields used).
// AttackMove (8, Bill round 5): walk to x, y, but fight what comes in
// sight on the way (units first, then buildings), then walk on.
// Trade (9): at a Conversion Depot (target), convert resources. x = the
// resource to spend, y = the resource to receive, kind = how many lots
// of the spend resource to trade (each lot = GameData::tradeLot units).
enum class CmdType : uint8_t { Move, Stop, Gather, Attack, Build, Train, Rally, Concede, AttackMove, Trade };
constexpr int NUM_CMD_TYPES = int(CmdType::Trade) + 1;

struct Command {
    uint32_t tick = 0;     // tick at which it is applied
    uint8_t player = 0;    // issuing player (1..8)
    uint32_t seq = 0;      // per-player sequence number (sort key)
    CmdType type = CmdType::Move;
    std::vector<EntityId> units;
    int32_t x = 0;         // tile (Move target, Build top-left)
    int32_t y = 0;
    EntityId target = 0;   // Gather node, Attack target, Train building,
                           // Build: existing foundation to help (0 = new)
    uint16_t kind = 0;     // Build / Train kind index
    bool queue = false;    // append instead of replace
};

}  // namespace rts
