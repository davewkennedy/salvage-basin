// Live match runner for tools/live_server.js (playable mode). Runs the
// sim in real time (20 ticks per second): player 1 is a person, whose
// commands arrive on stdin; every other player is the basic AI. Frames
// go to stdout in the replay format (docs/REPLAY-FORMAT.txt), and the
// whole match, with every command, is saved as a replay file.
//
//   rts_live [--map F] [--data F] [--seed N] [--names F] [--every N]
//            [--out F] [--rate TICKS_PER_SECOND] [--ai 1|2|3 | --ai A,B,C]
//                           (one skill for every AI, or one each for
//                           players 2, 3, ...: free-for-all)
//            [--flags a,b]  match flags for the scenario ("when flag")
//            [--style S[,S...]]  AI personality: plain|rusher|boomer|turtle|auto
//            [--mopup]      a beaten AI ends the match (last stand, then
//                           concede; meta mopup=1)
//   rts_live --verify F     re-run a saved live replay from its commands
//                           and check the final hash (determinism).
//                           F may be a full replay or commands-only.
//   rts_live --compact F OUT  write F as a commands-only replay (RTSC 1:
//                           commands and hash checkpoints, a few KB)
//   rts_live --expand F OUT re-run F (either kind), check it as --verify
//                           does, and write the full replay to OUT
//   rts_live --lockstep ... no clock: stdin is read in order, and each
//                           line "tick" is one pass of the live loop (a
//                           sim step unless paused). The output is what
//                           real time prints for the same input at the
//                           same ticks (tools/wasm_parity.js uses it).
//
// stdin, one per line:
//   cmd <type> <units|-> <x> <y> <target> <kind> <queue>
//       (type: 0 Move, 1 Stop, 2 Gather, 3 Attack, 4 Build, 5 Train,
//        6 Rally: units = buildings, target = node or 0, 7 Concede,
//        8 AttackMove: to x, y, fighting what it sees on the way)
//   full      also send the next frame as a keyframe (new viewer)
//   go        run (the match starts paused, waiting for a viewer)
//   pause     stop the clock (the sim does not step while paused)
//   quit
// stdout, blocks of lines, each ended by "@.":
//   @H (header)  @K <tick> (keyframe)  @D <tick> (delta)  @E (end line)
//   @V <tick>    player 1's events from that tick (World::events), one
//                per line: <type> <cmd> <reason> <unit> <target> <a> <b>
//                <c> <d>  (EventType, CmdType/OrderType, RejectReason)
//   @P <0|1>     the clock is running (0) or paused (1)
//   @T <tick>    scenario lines (rts/scenario.h), one per line:
//                title <text> | msg <text> | obj <id> <0|1|2> <text>
//                (active, done, failed) | mark <id> <x> <y> <text> |
//                unmark <id> | storm warn <s> | storm on <s> |
//                storm off (dust storms) | reset (the lines after it are the whole
//                state: sent with the first keyframe and every "full")
// Commands are stamped for the next tick to be simulated and applied by
// World like any other command, so the saved replay re-simulates.
// The per-tick work is LiveMatch (tools/live_match.h), shared with the
// WebAssembly build (tools/rts_wasm.cpp, docs/WASM.txt).
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <csignal>
#include <iostream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "live_match.h"

using namespace rts;

namespace {

std::mutex g_mu;
std::vector<std::string> g_lines;
std::atomic<bool> g_eof{false};
volatile std::sig_atomic_t g_stop = 0;  // SIGINT / SIGTERM: finish cleanly

extern "C" void onSignal(int) { g_stop = 1; }

void readStdin() {
    std::string l;
    while (std::getline(std::cin, l)) {
        std::lock_guard<std::mutex> lk(g_mu);
        g_lines.push_back(l);
    }
    g_eof = true;
}

void writeOut(const std::string& s) {
    std::fwrite(s.data(), 1, s.size(), stdout);
    std::fflush(stdout);
}

int verify(const std::string& path, const LiveSetup& s, const std::string& expandTo = "") {
    std::string text, result, warnings;
    if (!readTextFile(path, text)) {
        std::fprintf(stderr, "cannot read %s\n", path.c_str());
        return 1;
    }
    std::FILE* out = nullptr;
    if (!expandTo.empty() && !(out = std::fopen(expandTo.c_str(), "wb"))) {
        std::fprintf(stderr, "cannot write %s\n", expandTo.c_str());
        return 1;
    }
    bool ok = verifyLiveReplay(text, path, s, result, warnings, out);
    if (out) std::fclose(out);
    std::fputs(warnings.c_str(), stderr);
    if (result.rfind("error: ", 0) == 0) {
        std::fprintf(stderr, "%s\n", result.c_str());
        return 1;
    }
    std::printf("%s\n", result.c_str());
    return ok ? 0 : 1;
}

}  // namespace

int main(int argc, char** argv) {
    LiveSetup s;
    std::string outPath = "build/live-last.rtsr", verifyPath, convertTo;
    bool compact = false;
    int rate = TICKS_PER_SEC;
    bool lockstep = false;
    for (int i = 1; i < argc; ++i) {
        auto next = [&]() -> const char* {
            if (i + 1 >= argc) {
                std::fprintf(stderr, "missing value for %s\n", argv[i]);
                std::exit(2);
            }
            return argv[++i];
        };
        if (!std::strcmp(argv[i], "--map")) s.mapPath = next();
        else if (!std::strcmp(argv[i], "--ai")) {
            std::string v = next();
            if (v.find(',') != std::string::npos) s.aiLevels = parseAiLevels(v);
            else s.aiLevel = std::atoi(v.c_str());
        }
        else if (!std::strcmp(argv[i], "--flags")) s.flags = next();
        else if (!std::strcmp(argv[i], "--style")) s.styles = next();
        else if (!std::strcmp(argv[i], "--mopup")) s.mopUp = true;
        else if (!std::strcmp(argv[i], "--data")) s.dataPath = next();
        else if (!std::strcmp(argv[i], "--seed")) s.seed = std::strtoull(next(), nullptr, 10);
        else if (!std::strcmp(argv[i], "--names")) s.namesPath = next();
        else if (!std::strcmp(argv[i], "--every")) s.every = std::atoi(next());
        else if (!std::strcmp(argv[i], "--out")) outPath = next();
        else if (!std::strcmp(argv[i], "--rate")) rate = std::atoi(next());
        else if (!std::strcmp(argv[i], "--verify")) verifyPath = next();
        else if (!std::strcmp(argv[i], "--compact") || !std::strcmp(argv[i], "--expand")) {
            compact = !std::strcmp(argv[i], "--compact");
            verifyPath = next();
            convertTo = next();
        }
        else if (!std::strcmp(argv[i], "--lockstep")) lockstep = true;
        else {
            std::fprintf(stderr, "usage: see the comment at the top of tools/rts_live.cpp\n");
            return 2;
        }
    }
    if (compact) {
        std::string text;
        std::FILE* out = nullptr;
        if (!readTextFile(verifyPath, text) || !(out = std::fopen(convertTo.c_str(), "wb"))) {
            std::fprintf(stderr, "cannot read %s or write %s\n", verifyPath.c_str(),
                         convertTo.c_str());
            return 1;
        }
        std::string c = compactLiveReplay(text);
        std::fwrite(c.data(), 1, c.size(), out);
        std::fclose(out);
        std::printf("%s: %zu bytes -> %s: %zu bytes\n", verifyPath.c_str(), text.size(),
                    convertTo.c_str(), c.size());
        return 0;
    }
    if (!verifyPath.empty()) return verify(verifyPath, s, convertTo);
    if (s.every < 1) s.every = 1;
    if (rate < 1) rate = 1;

    // A bad map or data file is reported before the replay file is made.
    {
        World probe;
        std::string err;
        if (!makeLiveWorld(s, probe, err)) {
            std::fprintf(stderr, "error: %s\n", err.c_str());
            return 1;
        }
    }
    std::FILE* rf = std::fopen(outPath.c_str(), "wb");
    if (!rf) {
        std::fprintf(stderr, "error: cannot write %s\n", outPath.c_str());
        return 1;
    }
    LiveMatch m;
    std::string err;
    if (!m.start(s, rf, writeOut, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }

    if (lockstep) {
        // As in real time: lines are read until the tick after a quit
        // (or the tick that ends the match).
        std::string l;
        while (std::getline(std::cin, l)) {
            if (l != "tick") {
                m.input(l);
                continue;
            }
            m.tick();
            if (!m.running()) break;
        }
        std::string end = m.finish();
        std::fclose(rf);
        std::fprintf(stderr, "rts_live: %s\n", end.c_str());
        return 0;
    }

    std::signal(SIGINT, onSignal);
    std::signal(SIGTERM, onSignal);
    std::thread reader(readStdin);
    reader.detach();
    std::fprintf(stderr, "rts_live: seed %llu, map %s, saving %s\n",
                 (unsigned long long)s.seed, m.mapName().c_str(), outPath.c_str());

    using clock = std::chrono::steady_clock;
    auto nextTick = clock::now();
    const auto dt = std::chrono::microseconds(1000000 / rate);
    while (m.running()) {
        std::vector<std::string> lines;
        {
            std::lock_guard<std::mutex> lk(g_mu);
            lines.swap(g_lines);
        }
        for (auto& l : lines) m.input(l);
        if (g_eof || g_stop) m.requestQuit();
        m.tick();  // paused: only a pending keyframe
        if (m.paused()) {
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
            nextTick = clock::now();
            continue;
        }
        nextTick += dt;
        auto now = clock::now();
        if (nextTick > now) std::this_thread::sleep_for(nextTick - now);
        else if (now - nextTick > std::chrono::seconds(1)) nextTick = now;  // fell behind
    }
    std::string end = m.finish();
    std::fclose(rf);
    std::fprintf(stderr, "rts_live: %s\n", end.c_str());
    std::_Exit(0);  // the stdin reader thread may still be blocked
}
