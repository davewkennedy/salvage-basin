// WebAssembly entry points (docs/WASM.txt): the playable match of
// tools/rts_live, driven from JavaScript with no server and no threads.
// The caller's timer calls rts_tick() 20 times a second; each call is one
// pass of the rts_live loop (LiveMatch, tools/live_match.h), so the text
// it returns is byte for byte what rts_live prints for the same seed and
// the same input lines at the same ticks.
//
//   int rts_start_map(unsigned seed, const char* map)
//                                      new match on a map file or a
//                                      random map spec (rts/mapgen.h)
//   void rts_set_ai(int level)         AI skill for later matches (0
//                                      the map's, 1 easy .. 3 hard)
//   void rts_set_mopup(int on)         1 = a beaten AI ends later
//                                      matches (last stand, concede)
//   int rts_start(unsigned seed)       new match (default map, data and
//                                      names; player 1 human, the rest
//                                      basic AI), paused; 0 = ok
//   void rts_input(const char* line)   one rts_live stdin line
//   const char* rts_tick()             one tick if running; all output
//                                      since the last rts_tick/rts_start
//   const char* rts_replay()           the replay file so far
//   const char* rts_verify(const char* text)
//                                      rts_live --verify on replay text:
//                                      warnings, then the verdict line
// Returned pointers stay valid until the next call of the same function
// (rts_tick, rts_replay or rts_verify).
#include <cctype>
#include <cstdio>
#include <memory>
#include <string>

#include <emscripten/emscripten.h>

#include "live_match.h"

using namespace rts;

namespace {

const char* kReplayPath = "/live.rtsr";  // in the in-memory file system

std::unique_ptr<LiveMatch> g_match;
std::FILE* g_rf = nullptr;
std::string g_out;      // output not yet returned by rts_tick
std::string g_ret;      // what rts_tick returned last
std::string g_replay;   // what rts_replay returned last
std::string g_verify;   // what rts_verify returned last
std::string g_conv;     // what rts_compact / rts_expand returned last
const char* kExpandPath = "/expand.rtsr";
int g_aiLevel = 0;      // rts_set_ai: for the next match
std::string g_flags;    // rts_set_flags: for the next match
std::vector<int> g_aiLevels;  // rts_set_ai_list: for the next match
std::string g_styles;         // rts_set_styles: for the next match
bool g_mopUp = false;         // rts_set_mopup: for the next match

void endMatch() {
    g_match.reset();
    if (g_rf) std::fclose(g_rf);
    g_rf = nullptr;
}

}  // namespace

extern "C" {

// A new match on a map: a file under maps/ ("maps/tutorial_1.txt") or a
// random map spec ("random:canyon:42", rts/mapgen.h). Empty or null =
// the default map. Otherwise as rts_start. 3 = the map did not load.
EMSCRIPTEN_KEEPALIVE int rts_start_map(unsigned seed, const char* map) {
    endMatch();
    g_out.clear();
    LiveSetup s;
    s.seed = seed;
    if (map && *map) s.mapPath = map;
    s.aiLevel = g_aiLevel;
    s.flags = g_flags;
    s.aiLevels = g_aiLevels;
    s.styles = g_styles;
    s.mopUp = g_mopUp;
    g_rf = std::fopen(kReplayPath, "wb");
    if (!g_rf) return 2;
    auto m = std::make_unique<LiveMatch>();
    std::string err;
    if (!m->start(s, g_rf, [](const std::string& b) { g_out += b; }, err)) {
        std::fprintf(stderr, "rts_start: %s\n", err.c_str());
        g_out.clear();
        endMatch();
        return map && *map ? 3 : 1;
    }
    g_match = std::move(m);
    return 0;
}

EMSCRIPTEN_KEEPALIVE int rts_start(unsigned seed) { return rts_start_map(seed, nullptr); }

// The computer players' skill for the matches started after it: 1 easy,
// 2 normal, 3 hard, 0 = the map's (the default).
EMSCRIPTEN_KEEPALIVE void rts_set_ai(int level) { g_aiLevel = level >= 0 && level <= 3 ? level : 0; }
// One skill per computer player (players 2, 3, ...) for the next match:
// "3,1,2"; "" = back to rts_set_ai's one level for all.
EMSCRIPTEN_KEEPALIVE void rts_set_ai_list(const char* list) {
    g_aiLevels.clear();
    if (list && *list) g_aiLevels = parseAiLevels(list);
}
// AI personalities for the next match (SRS-AI-008): "turtle", or one
// per computer player "rusher,auto"; "" = the default (the seed picks on
// a skirmish map). Kept to letters, digits, '-' and ','.
EMSCRIPTEN_KEEPALIVE void rts_set_styles(const char* list) {
    g_styles.clear();
    for (const char* p = list ? list : ""; *p && g_styles.size() < 64; ++p)
        if (std::isalnum(static_cast<unsigned char>(*p)) || *p == ',' || *p == '-') g_styles += *p;
}
// Mop-up for the next match (AiConfig::mopUp): 1 on, 0 off.
EMSCRIPTEN_KEEPALIVE void rts_set_mopup(int on) { g_mopUp = on != 0; }
// Match flags for the next rts_start / rts_start_map ("a,b"; "" = none).
EMSCRIPTEN_KEEPALIVE void rts_set_flags(const char* flags) {
    g_flags.clear();
    for (const char* p = flags ? flags : ""; *p; ++p)
        if (std::isalnum(static_cast<unsigned char>(*p)) || *p == '_' || *p == ',') g_flags += *p;
}

EMSCRIPTEN_KEEPALIVE void rts_input(const char* line) {
    if (!g_match || !line) return;
    std::string l = line;
    while (!l.empty() && (l.back() == '\n' || l.back() == '\r')) l.pop_back();
    g_match->input(l);
}

EMSCRIPTEN_KEEPALIVE const char* rts_tick() {
    if (g_match && !g_match->finished()) {
        g_match->tick();
        if (!g_match->running()) {
            g_match->finish();
            std::fflush(g_rf);
        }
    }
    g_ret.swap(g_out);
    g_out.clear();
    return g_ret.c_str();
}

EMSCRIPTEN_KEEPALIVE const char* rts_replay() {
    g_replay.clear();
    if (!g_rf) return g_replay.c_str();
    std::fflush(g_rf);
    readTextFile(kReplayPath, g_replay);
    return g_replay.c_str();
}

EMSCRIPTEN_KEEPALIVE const char* rts_verify(const char* text) {
    std::string result, warnings;
    LiveSetup s;
    verifyLiveReplay(text ? text : "", "replay", s, result, warnings);
    g_verify = warnings + result + "\n";
    return g_verify.c_str();
}

// The current match's replay as commands only ("RTSC 1", a few KB;
// docs/REPLAY-FORMAT.txt). "" when there is no match.
EMSCRIPTEN_KEEPALIVE const char* rts_compact() {
    g_conv.clear();
    if (!g_rf) return g_conv.c_str();
    std::fflush(g_rf);
    std::string text;
    readTextFile(kReplayPath, text);
    g_conv = compactLiveReplay(text);
    return g_conv.c_str();
}

// A replay (commands-only or full) re-run and written out in full
// ("RTSR 1 ..."), as rts_live --expand does. If it does not verify
// (another build made it, or it was edited) the result is one line,
// "error: <why>", instead. Pass big text via _malloc, as for rts_verify.
EMSCRIPTEN_KEEPALIVE const char* rts_expand(const char* text) {
    std::string result, warnings;
    LiveSetup s;
    std::FILE* out = std::fopen(kExpandPath, "wb");
    if (!out) {
        g_conv = "error: cannot write the expanded replay";
        return g_conv.c_str();
    }
    bool ok = verifyLiveReplay(text ? text : "", "replay", s, result, warnings, out);
    std::fclose(out);
    g_conv.clear();
    if (ok) readTextFile(kExpandPath, g_conv);
    else g_conv = result.rfind("error: ", 0) == 0 ? result : "error: " + result;
    std::remove(kExpandPath);
    return g_conv.c_str();
}

}  // extern "C"
