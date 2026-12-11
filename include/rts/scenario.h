// Scenarios: data-driven triggers in a map file (SRS-TRG-001..010, SDD
// section 12). A trigger has conditions (all must hold) and actions; it
// fires once, or again every N seconds while its conditions hold. The
// sim runs them each tick, deterministically, like everything else.
//
// Map file lines (after the rows; '#' and '//' rules as for maps):
//   title <text>                     mission title (shown at the start)
//   victory standard|none            none: only triggers win or lose
//   night                            sight 3/5 all match (a storm still
//                                    takes it to 2/5)
//   dawn <seconds>                   when the night ends (for the view's
//                                    light only; triggers do the rest)
//   convoy <player> <what> [<name>]  the units of <what> that player
//                                    starts with are a scripted convoy
//                                    (mission 4's bearers): the view is
//                                    told their ids and halts; <name>
//                                    (one word, plural) is what the halt
//                                    line calls them ("The bearers halt")
//   leash <p> <x0> <y0> <x1> <y1>    computer player p's army stays in it
//                                    (for an "ai none" player the sim
//                                    holds its soldiers there itself)
//   ford <id> <x0> <y0> <x1> <y1> <name>   a low crossing that floods at
//                                    high water: its open tiles turn to
//                                    water, and units standing in it are
//                                    swept away; no building on it
//   tide <first s> <high s> <low s>  the fords flood at <first> seconds,
//                                    stay up <high> s, drain for <low> s,
//                                    and so on; warned 20 s ahead
//   trigger <id> [every <s>] [hold <s>]  starts a trigger (hold: its
//                                    conditions must hold that long
//                                    without a break); then its lines:
//   when time >= <seconds>
//   when units <player> <what> <cmp> <n>      alive units
//   when buildings <player> <what> <cmp> <n>  finished buildings
//   when area <player> <what> <x0> <y0> <x1> <y1> [<cmp> <n>]
//                                    units (or building centres) in the
//                                    tiles; default ">= 1"
//   when seen <player> <what> <x0> <y0> <x1> <y1> [<cmp> <n>]
//                                    as area, counting only units that
//                                    player 1 can see now
//   when stock <player> <res> <cmp> <n>       res: name or 0..3
//   when gathered <player> <res> <cmp> <n>    delivered since the start
//                                    (spending does not take it back)
//   when fired <trigger id> [<seconds>]       fired (that long ago)
//   when fired !<trigger id> [<seconds>]      not fired in the last
//                                    <seconds> (or never)
//   when lost <player> <what> <cmp> <n>       units/buildings it lost
//   when flooded [!]<ford id>        that ford is under water (! = dry)
//   when held <player> <x0> <y0> <x1> <y1>   that player has a soldier
//                                    in the tiles and no other player has
//                                    any unit there (player 0: nobody
//                                    holds them: empty, or contested)
//   when convoy due                  the convoy is halted and its press-on
//                                    time has come
//   when flag [!]<name>              a match flag is set (! = is not);
//                                    flags come with the match setup,
//                                    e.g. won_campaign_1 (carry-over)
//   do message <text>                 a line for player 1 to read
//   do objective <id> <text>          a new objective
//   do complete <id>  |  do fail <id>
//   do spawn <kind> <owner> <x> <y> [count]
//   do reveal <player> <x0> <y0> <x1> <y1> [seconds]
//   do give <player> <res> <n>       (negative takes)
//   do send <player> <x> <y> [<what>] its army (default), or its units
//                                    of <what>, move there (mission 4:
//                                    "worker" walks the caravan on);
//                                    a unit already walking to that
//                                    tile is left alone
//   do stop <player> [<what>]         its army (or <what>) stops
//   do halt <player> <what> <seconds> <reason>   the convoy halts (once:
//                                    repeats while halted do nothing),
//                                    and says why and when it presses on
//   do go <player> <x> <y> [<what>]  the convoy is no longer halted; its
//                                    idle units of <what> walk there
//                                    (units under a player's order are
//                                    left alone until they idle)
//   do mark <id> <x> <y> <text>   |   do unmark <id>   (map marker)
//   do win <player>  |  do lose <player>  (player 1 losing in a match of
//                                    3+ ends it, no winner)
//   do storm <warning seconds> <storm seconds>   a dust storm now
//   do convert <from> <to> <x0> <y0> <x1> <y1> [<what>]   the units (and
//                                    buildings) of <what> (default any)
//                                    that player <from> has in the tiles
//                                    change sides to <to>, orders cleared
//   do flood <ford>  |  do drain <ford>   a ford floods or drains now
//                                    (as the tide does; no warning)
// <what>: a kind name, or any (units and buildings), army (units that
// cannot gather), worker (units that can), building. <cmp>: >= <= == > <
// !=. Coordinates are tiles. Text runs to the end of the line.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

namespace rts {

enum class CondType : uint8_t {
    Time, Units, Buildings, Area, Stock, Fired, Lost, Flag, Flooded, Gathered, Held, ConvoyDue
};
enum class ActType : uint8_t {
    Message, Objective, Complete, Fail, Spawn, Reveal, Give, Send, Mark, Unmark, Win, Lose,
    Storm, Stop, Halt, Go, Convert, Flood, Drain
};
enum class Cmp : uint8_t { Ge, Le, Eq, Gt, Lt, Ne };

// Special <what> values (else a kind index).
constexpr int WHAT_ANY = -1, WHAT_ARMY = -2, WHAT_WORKER = -3, WHAT_BUILDING = -4;

struct TrigCond {
    CondType type = CondType::Time;
    int player = 0;
    std::string what;     // as written; resolved by World::create
    int whatKind = WHAT_ANY;
    Cmp cmp = Cmp::Ge;
    int32_t n = 0;        // count, amount, or ticks (time, fired)
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    int res = 0;
    std::string ref;      // trigger id (fired)
    int refIndex = -1;
    bool neg = false;     // fired !<id>
    bool seen = false;    // area: only units player 1 can see ("seen")
};

struct TrigAct {
    ActType type = ActType::Message;
    std::string text;     // message / objective / marker text
    std::string id;       // objective or marker id
    std::string kind;     // spawn
    int kindIndex = -1;
    int player = 0;
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    int32_t n = 0;        // count, amount, or ticks (reveal)
    int res = 0;
};

struct TriggerDef {
    std::string id;
    int32_t everyTicks = 0;  // 0 = fires once
    int32_t holdTicks = 0;   // conditions must hold this long first
    std::vector<TrigCond> when;
    std::vector<TrigAct> acts;
    int line = 0;
};

struct ScenarioDef {
    bool present = false;          // any scenario line in the map
    std::string title;
    bool standardVictory = true;
    bool night = false;            // "night": sight 3/5 (mission 4)
    int32_t dawnTicks = 0;         // "dawn <s>": when the night ends (0 none)
    int convoyPlayer = 0;          // "convoy <player> <what>" (0 none)
    std::string convoyWhat;
    std::string convoyName;        // "" = "The {worker}s" / "They"
    std::vector<TriggerDef> triggers;
    // "leash <player> <x0> <y0> <x1> <y1>": that computer player's army
    // fights only inside the tile rectangle (it guards it, and never
    // marches on the far base). Mission 1: the Rust Gate holds the
    // Hollow instead of chasing a beaten army home. A player with no
    // computer player ("ai none") is held by the sim instead
    // (World::holdLeashes): mission 4's ambushers stay by the road.
    struct Leash {
        int player = 0, x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    };
    std::vector<Leash> leashes;
    // "ford" and "tide" (mission 6): crossings that flood on a cycle.
    struct Ford {
        std::string id, name;
        int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    };
    std::vector<Ford> fords;
    // Zones the view draws with who holds them (map line "zone <id> <x0>
    // <y0> <x1> <y1> <name>"; mission 9's Market Stones). The rule is
    // "when held"'s; only what the view is told, never hashed.
    struct Zone {
        std::string id, name;
        int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    };
    std::vector<Zone> zones;
    int32_t tideFirst = 0, tideHigh = 0, tideLow = 0;  // ticks; 0 = no tide
    // Match flags, set by the caller before World::create (not from the
    // map file): what earlier missions left behind. Recorded in replays.
    std::vector<std::string> flags;
};

// Parses one scenario line: w = its words, raw = the line (texts are
// taken from it as written). Returns false and sets err if the line is
// malformed; `known` is false when the first word is not a scenario
// keyword at all. Kind names are checked later, by World::create.
bool parseScenarioLine(const std::vector<std::string>& w, const std::string& raw, int line,
                       ScenarioDef& sc, std::string& err, bool& known);

// What the player is told (World::story(), output only, never hashed).
// Weather: id "warn" (a storm comes in `state` seconds), "on" (it lasts
// `state` seconds), "off".
// Spawn: id = the new entity ids, comma-separated (trigger spawns, so a
// view can tell them from trained units).
// Night: text "dawn=<tick>" (said at tick 0 on a "night" map).
// Convoy: text "ids <id,id,...>" (at tick 0 and when one dies),
// "halted since=<tick> press=<tick> <reason>" or "moving".
// Flood: text "<id> <0|1> <x0> <y0> <x1> <y1> next=<tick> <name>" (each
// ford at tick 0 and whenever it floods or drains; 1 = under water;
// next = the tick of the next tide change, 0 none).
enum class StoryType : uint8_t {
    Message, Objective, Mark, Unmark, Title, Weather, Spawn, Night, Convoy, Flood, Zone,
    Conceded  // id = the player who conceded (round 6, Bill)
};
struct StoryLine {
    StoryType type = StoryType::Message;
    std::string id;
    std::string text;
    int state = 0;  // objective: 0 active, 1 done, 2 failed
    int x = 0, y = 0;
};

}  // namespace rts
