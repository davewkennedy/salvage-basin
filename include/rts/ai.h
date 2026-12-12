// Basic skirmish AI (SRS-AI-001..003, SDD section 11). Reads a const
// World and returns Commands; it never touches sim state directly.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

#include "rts/command.h"
#include "rts/rng.h"
#include "rts/world.h"

namespace rts {

struct AiConfig {
    // Skill (SRS-AI-007): 1 easy, 2 normal, 3 hard. Normal is the basic
    // AI exactly as before (old replays still verify). The BasicAi
    // constructor sets the numbers below for easy and hard:
    //   easy:  thinks every two seconds, 7 workers, at most 6 soldiers,
    //          waits 10 minutes before it attacks, in groups of 5;
    //   hard:  20 workers, a second trainer, trains what counters the
    //          army it has seen, attacks in groups of 10 (the first at
    //          7), hunts enemy units when it knows no buildings, scouts
    //          the part of the map it saw longest ago, and builds
    //          drop-offs next to resources far from home, and attacks
    //          under cover of a dust storm with half a group.
    int level = 2;
    // Personality (SRS-AI-008), easy and hard only: AI_STYLE_PLAIN (0)
    // is the level as described above; rusher, boomer and turtle change
    // its plan (see aiStyleInfo). Normal ignores it, so it stays the old
    // AI byte for byte. Skirmish matches pick one per player from the
    // match seed (resolveAiStyle); missions stay plain unless their map
    // says "player <id> style <name>".
    int style = 0;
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
    // Mop-up (opt-in, any level; meant for normal, whose own play is
    // frozen). Normal gets easy and hard's last stand: with no way to
    // grow (no hall, or under 3 workers, and nothing it can pay for),
    // its soldiers go at the nearest enemy building it knows of. And
    // with no hall and no soldiers, when it cannot pay for a soldier
    // (or has no workers either), any level concedes. A beaten AI then
    // ends the match instead of leaving a lone shed or an idle
    // straggler to be found. Off by default, so every old replay and
    // the normal hash stay as they were (live meta: mopup=1).
    bool mopUp = false;
};

// AI personalities (SRS-AI-008). The id is a key (map lines, links,
// replay meta); the name and text are what the player learns.
enum AiStyle { AI_STYLE_PLAIN = 0, AI_STYLE_RUSHER, AI_STYLE_BOOMER, AI_STYLE_TURTLE, AI_STYLE_COUNT };
struct AiStyleInfo {
    const char* id;    // "plain", "rusher", "boomer", "turtle"
    const char* name;  // "Raiders", ...: "the Rust Gate are Raiders today"
    const char* text;  // one sentence on how they play
};
const AiStyleInfo& aiStyleInfo(int style);
// "rusher" or "1" -> 1; "auto" or "" -> -1 (pick); anything else -> -2.
int aiStyleFromText(const std::string& s);
// The seed's pick for a player, 1..3 (never plain).
int pickAiStyle(uint64_t matchSeed, int player);
// The style a computer player plays: normal is always plain; else a
// forced style (>= 0, from a link or --style) wins; else the map's
// "player <id> style"; else a mission (a map with a scenario) is plain
// and a skirmish map picks from the seed.
int resolveAiStyle(const World& w, int player, int level, uint64_t matchSeed, int forced = -1);

class BasicAi {
public:
    BasicAi(int player, uint64_t matchSeed, AiConfig cfg = {});

    // Call once per tick before world.step(); returns commands stamped
    // for world.tick(). Empty on ticks the AI does not think.
    std::vector<Command> think(const World& w);

    int player() const { return player_; }
    int style() const { return cfg_.style; }  // AI_STYLE_*; plain for normal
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
    int armyCap_ = 0;            // easy: no more soldiers than this (0 = none)
    uint32_t firstAttack_ = 0;   // easy: no attack before this tick
    int trainQMax_ = 2;          // soldiers queued per trainer (easy: 1)
    int firstWave_ = 0;          // hard: size of the first attack
    bool attacked_ = false;
    int enemyArmyMax_ = 0;       // hard: most enemy soldiers seen at once
    // Hard: when each 8 x 8 tile cell was last in view (scouting goes to
    // the cell seen longest ago), and depots ordered near far resources.
    std::vector<uint32_t> cellSeen_;
    int depotsOrdered_ = 0;
    // Plan knobs. Their defaults are the plain levels; a style
    // (AiConfig::style) changes them in the constructor.
    int trainerAt_ = 6;          // workers before the first trainer
    int trainer2At_ = 0;         // workers before a second trainer (0 = never)
    int trainersMax_ = 1;
    int depotsMax_ = 0;          // drop-offs by far resources
    uint32_t defendUntil_ = 0;   // defends home until this tick
    int outnumberBy_ = -1;       // need >= biggest enemy army + this (-1 = off)
    int needCap_ = 16;           // ... but never more than this
    int wallsMax_ = 0;           // turtle: lean-tos in a line toward the enemy
    int wallsOrdered_ = 0;
    int raidSize_ = 0;           // turtle: riders raid in groups of this
    uint32_t raidFrom_ = 0;
    bool stream_ = false;        // rusher: after the first attack, small groups
    int rebalance_ = 2;          // hard: workers moved off a surplus every 30 s
    int32_t surplus_ = 600;      // ... a stock of at least this (2 x PLENTY)
    // Conversion Depot (SRS-TRD-001), hard only. The AI builds one once
    // its economy is built out (full worker count), then sells a resource
    // it has far too much of for one it is short of. 0 = never (easy,
    // normal and every old replay are untouched).
    int tradePostsMax_ = 0;      // Barter Posts to build (0 = none)
    int tradePostsOrdered_ = 0;
    int32_t tradeSurplus_ = 0;   // only sell a resource with at least this
    int32_t tradeNeed_ = 0;      // ... to buy one it has less than this of
    int tradeMaxLots_ = 0;       // at most this many lots per trade
    uint32_t tradeFromTick_ = 0; // no depot or trade before this tick, so
                                 // the opening and its defence are untouched
    uint32_t leanUntil_ = 0;     // boomer: until this tick, at most
    int leanArmy_ = 0;           // ... this many soldiers (greed)
    // Bill round 6. A hit on the camp: alarmAt_ or more enemy soldiers in
    // view within 14 tiles of our buildings. It lifts the lean cap for
    // alarmTicks_ (hard boomer), and while they outnumber the soldiers at
    // home, pullWorkers_ workers per raider join in (hard boomer and
    // turtle; 0 = never).
    uint32_t alarmTicks_ = 0;
    uint32_t alarmUntil_ = 0;
    int pullWorkers_ = 0;
    int alarmAt_ = 1;
    // Hard rusher (Bill round 6): each raid sent makes the next group
    // streamGrow_ bigger, up to streamCap_ (0 = the old half groups).
    int streamGrow_ = 0;
    int streamCap_ = 0;
    int raidsSent_ = 0;
    std::vector<EntityId> raidGroup_;  // rusher and turtle: soldiers out raiding
};

}  // namespace rts
