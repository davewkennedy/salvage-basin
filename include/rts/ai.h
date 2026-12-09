// Basic skirmish AI (SRS-AI-001..003, SDD section 11). Reads a const
// World and returns Commands; it never touches sim state directly.
#pragma once
#include <cstdint>
#include <vector>

#include "rts/command.h"
#include "rts/rng.h"
#include "rts/world.h"

namespace rts {

struct AiConfig {
    int workerTarget = 14;
    int armySize = 8;
    int thinkEvery = 10;  // ticks
    // The AI thinks when (tick + thinkPhase) % thinkEvery == 0. Every
    // player uses the same phase by default (SRS-AI-006). The old default
    // offset the phase by player number, so player 1 thought one tick
    // after player 2 and saw player 2's fresh orders already applied,
    // while player 2 saw player 1's only nine ticks late: player 1 won
    // 57% of mirrored matches (tools/sidebias.sh). Diagnostics may
    // still set different phases (rts_headless --phase A,B).
    int thinkPhase = 0;
    // Diagnostics (tools/mirror_check): the same random stream for
    // every player.
    bool sharedRng = false;
};

class BasicAi {
public:
    BasicAi(int player, uint64_t matchSeed, AiConfig cfg = {});

    // Call once per tick before world.step(); returns commands stamped
    // for world.tick(). Empty on ticks the AI does not think.
    std::vector<Command> think(const World& w);

    int player() const { return player_; }
    // True on the ticks at which think() does its work.
    bool thinksAt(uint32_t tick) const;

private:
    struct Known {
        EntityId id;
        Vec2 pos;
    };
    Command make(const World& w, CmdType t);
    bool findSpot(const World& w, uint16_t kind, Vec2 near, int& ox, int& oy);

    int player_;
    Rng rng_;
    AiConfig cfg_;
    uint32_t seq_ = 0;
    std::vector<Known> knownEnemy_;  // enemy buildings seen so far
    int scoutX_ = -1, scoutY_ = -1;  // current scouting destination
    int sentX_ = -1, sentY_ = -1;    // last scout order actually sent
    std::vector<EntityId> sentUnits_;
    // Gather bookkeeping: the last node each worker was sent to, and
    // nodes that workers keep failing to gather from (unreachable).
    struct SentGather {
        EntityId worker, node;
        uint32_t tick;
    };
    std::vector<SentGather> lastGather_;
    std::vector<EntityId> badNodes_;
};

}  // namespace rts
