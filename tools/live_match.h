// One live match, tick by tick (playable mode). Shared by tools/rts_live
// (real time, stdin/stdout) and tools/rts_wasm (WebAssembly, driven by a
// JavaScript timer). The caller owns the clock: it feeds input lines and
// calls tick() once per loop pass; LiveMatch does everything else and
// sends each output block (the rts_live stdout language, see the comment
// at the top of tools/rts_live.cpp) to the sink it was given.
#pragma once
#include <cstdint>
#include <cstdio>
#include <functional>
#include <string>
#include <vector>

#include "replay.h"
#include "rts/ai.h"
#include "rts/world.h"

namespace rts {

struct LiveSetup {
    std::string mapPath = "maps/skirmish_01.txt", dataPath = "data/kinds.txt";
    std::string namesPath = "data/names-salvage-basin.txt";
    uint64_t seed = 1;
    int every = 2;  // ticks between delta frames (and replay frames)
    // Computer player skill for every AI slot: 1 easy, 2 normal, 3 hard;
    // 0 = what the map says (MapPlayer::ai). Saved in the replay's meta
    // line as ai=N (only when set), so --verify replays it the same.
    int aiLevel = 0;
    // Per computer player, players 2, 3, ... (free-for-all: each its own
    // skill); overrides aiLevel where given. Meta line: ai=3,1,2.
    std::vector<int> aiLevels;
    // AI personalities (SRS-AI-008): "rusher", or one per computer player
    // ("rusher,auto,turtle"); "" or "auto" = the default (the map's, or
    // the seed's pick on a skirmish map). Meta line: style=<this>.
    std::string styles;
    // Match flags for the scenario ("when flag"), comma-separated, e.g.
    // "won_campaign_1,won_campaign_2". Saved in the meta line as flags=.
    std::string flags;
    // Mop-up (AiConfig::mopUp) for every computer player: a beaten AI
    // makes a last stand, then concedes. Meta line: mopup=1 (only when
    // on, so older replays verify as before).
    bool mopUp = false;
};

// "cmd <type> <units|-> <x> <y> <target> <kind> <queue>" -> Command.
bool parseLiveCmd(const std::string& line, Command& c);

// The computer players of a match: players 2+ whose map slot has an AI
// (MapPlayer::ai; "ai none" in a scenario leaves a slot idle).
std::vector<BasicAi> makeLiveAis(const World& w, uint64_t seed, int aiLevel = 0,
                                 const std::vector<int>& aiLevels = {},
                                 const std::string& styles = "", bool mopUp = false);
// "rusher,auto" -> {1, -1}; unknown names become -1 (auto).
std::vector<int> parseAiStyles(const std::string& s);
// Header lines naming each computer player's personality, for the view:
// "pstyle <p> <id> <name>|<text>" (none for plain).
std::string aiStyleLines(const std::vector<BasicAi>& ais);
// "3,1,2" -> {3, 1, 2}; values outside 1..3 become 0 (the map's).
std::vector<int> parseAiLevels(const std::string& s);

// Scenario lines for the @T block (see tools/rts_live.cpp): the last
// step's story lines, or with all = true the whole state ("reset", the
// title, every objective and marker) for a viewer that joins.
std::string storyText(const World& w, bool all);

// Loads the data file and map and makes the world for a setup.
bool makeLiveWorld(const LiveSetup& s, World& w, std::string& err);

// Re-runs a saved live replay (its text) from its commands and checks
// every frame hash and the end hash. `label` names it in warnings, which
// go to `warnings` (one per line); `result` gets the one-line verdict
// ending in MATCH or MISMATCH. Returns true on MATCH.
// With `expand` set, also writes the full replay (RTSR, frames every
// <every> ticks as in the meta line) of the rerun there: that turns a
// commands-only file back into one the viewer can play.
// A replay whose last tick is past this (4 hours) is refused before the
// re-run: an edited file could otherwise keep it busy for days.
constexpr uint32_t MAX_REPLAY_TICKS = 4 * 3600 * TICKS_PER_SEC;
bool verifyLiveReplay(const std::string& text, const std::string& label, LiveSetup s,
                      std::string& result, std::string& warnings, std::FILE* expand = nullptr);

// A commands-only replay ("RTSC 1", docs/REPLAY-FORMAT.txt) from a full
// live replay or another RTSC: the meta line, every command, a hash
// checkpoint every `checkEvery` ticks (and the last), the end line.
// Kilobytes instead of megabytes; rts_live --verify and --expand read it.
std::string compactLiveReplay(const std::string& text, uint32_t checkEvery = 200);

class LiveMatch {
public:
    using Sink = std::function<void(const std::string&)>;

    // Makes the world and writes the replay header to `replay` (open
    // until finish(); not owned). Sends @H and the first @K. The match
    // starts paused.
    bool start(const LiveSetup& s, std::FILE* replay, Sink sink, std::string& err);

    // One input line: cmd ..., full, go, pause, quit. A bad cmd line is
    // reported on stderr and ignored.
    void input(const std::string& line);
    // Asks the match to end (like "quit"): running() is false after the
    // next tick().
    void requestQuit() { quit_ = true; }

    // One pass of the live loop after the input: paused, sends a pending
    // keyframe; running, steps the sim one tick and sends its blocks.
    void tick();

    // False once the match is over (a winner) or quit was asked for.
    bool running() const { return !finished_ && !quit_ && w_.winner() < 0; }
    bool paused() const { return paused_; }
    bool finished() const { return finished_; }

    // Writes the replay end and sends @E. Returns the end line.
    std::string finish();

    const World& world() const { return w_; }
    const std::string& mapName() const { return mapName_; }

private:
    void block(const std::string& head, const std::string& body);

    World w_;
    LiveSetup s_;
    std::string mapName_;
    DisplayNames names_;
    std::FILE* rf_ = nullptr;
    ReplayWriter file_, stream_;
    std::vector<BasicAi> ais_;
    Sink sink_;
    uint32_t seq_ = 0;
    bool wantKey_ = false, quit_ = false, paused_ = true, finished_ = false;
};

}  // namespace rts
