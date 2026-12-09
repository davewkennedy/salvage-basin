// Live match runner for tools/live_server.js (playable mode). Runs the
// sim in real time (20 ticks per second): player 1 is a person, whose
// commands arrive on stdin; every other player is the basic AI. Frames
// go to stdout in the replay format (docs/REPLAY-FORMAT.txt), and the
// whole match, with every command, is saved as a replay file.
//
//   rts_live [--map F] [--data F] [--seed N] [--names F] [--every N]
//            [--out F] [--rate TICKS_PER_SECOND]
//   rts_live --verify F     re-run a saved live replay from its commands
//                           and check the final hash (determinism).
//
// stdin, one per line:
//   cmd <type> <units|-> <x> <y> <target> <kind> <queue>
//       (type: 0 Move, 1 Stop, 2 Gather, 3 Attack, 4 Build, 5 Train,
//        6 Rally: units = buildings, target = node or 0)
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
// Commands are stamped for the next tick to be simulated and applied by
// World like any other command, so the saved replay re-simulates.
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <csignal>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "replay.h"
#include "rts/ai.h"
#include "rts/world.h"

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

void block(const std::string& head, const std::string& body) {
    std::string s = head + "\n" + body;
    if (!s.empty() && s.back() != '\n') s += '\n';
    s += "@.\n";
    std::fwrite(s.data(), 1, s.size(), stdout);
    std::fflush(stdout);
}

// "cmd <type> <units|-> <x> <y> <target> <kind> <queue>" -> Command.
bool parseCmd(const std::string& line, Command& c) {
    std::istringstream in(line);
    std::string tag, units;
    int type = -1, queue = 0;
    long long x = 0, y = 0, target = 0, kind = 0;
    if (!(in >> tag >> type >> units >> x >> y >> target >> kind >> queue)) return false;
    if (tag != "cmd" || type < 0 || type >= NUM_CMD_TYPES) return false;
    if (x < -100000 || x > 100000 || y < -100000 || y > 100000) return false;
    if (target < 0 || target > 0xffffffffLL || kind < 0 || kind > 0xffff) return false;
    c.type = CmdType(type);
    c.x = int32_t(x);
    c.y = int32_t(y);
    c.target = EntityId(target);
    c.kind = uint16_t(kind);
    c.queue = queue != 0;
    c.units.clear();
    if (units != "-") {
        std::istringstream u(units);
        std::string id;
        while (std::getline(u, id, ',')) {
            char* end = nullptr;
            unsigned long v = std::strtoul(id.c_str(), &end, 10);
            if (id.empty() || *end) return false;
            c.units.push_back(EntityId(v));
            if (c.units.size() > 500) return false;
        }
    }
    return true;
}

struct Setup {
    std::string mapPath = "maps/skirmish_01.txt", dataPath = "data/kinds.txt";
    std::string namesPath = "data/names-salvage-basin.txt";
    uint64_t seed = 1;
};

bool makeWorld(const Setup& s, World& w, std::string& err) {
    auto data = std::make_shared<GameData>();
    MapDef map;
    if (!GameData::loadFile(s.dataPath, *data, err) || !MapDef::loadFile(s.mapPath, map, err))
        return false;
    return World::create(data, map, s.seed, w, err);
}

// Re-run a saved live replay: same seed and map, the AI for players 2+,
// player 1's recorded commands at their ticks. Prints both hashes.
int verify(const std::string& path, Setup s) {
    std::string text;
    if (!readTextFile(path, text)) {
        std::fprintf(stderr, "cannot read %s\n", path.c_str());
        return 1;
    }
    std::istringstream in(text);
    std::string line, wantHash;
    std::vector<Command> cmds;
    uint32_t endTick = 0;
    std::map<uint32_t, uint64_t> frameHash;  // "F <tick> <hash>" lines
    size_t lineNo = 0, skipped = 0;
    // Round 3: a command line this build cannot use (unknown type from a
    // newer build, or malformed) is reported, not skipped silently.
    auto skip = [&](const std::string& why) {
        if (++skipped <= 5)
            std::fprintf(stderr, "warning: %s line %zu: %s; command skipped\n", path.c_str(),
                         lineNo, why.c_str());
    };
    while (std::getline(in, line)) {
        ++lineNo;
        if (line.rfind("F ", 0) == 0) {
            unsigned t;
            unsigned long long h;
            if (std::sscanf(line.c_str(), "F %u %llx", &t, &h) == 2) frameHash[t] = h;
            continue;
        }
        if (line.rfind("meta ", 0) == 0) {
            auto p = line.find(" seed=");
            if (p != std::string::npos) s.seed = std::strtoull(line.c_str() + p + 6, nullptr, 10);
            auto m = line.find(" map=");
            if (m != std::string::npos) {
                std::string name = line.substr(m + 5, line.find(' ', m + 5) - m - 5);
                s.mapPath = "maps/" + name;
            }
        } else if (line.rfind("C ", 0) == 0) {
            Command c;
            unsigned tick, player, seq, type, target, kind;
            int x, y, q;
            char units[8192];
            if (std::sscanf(line.c_str(), "C %u %u %u %u %8191s %d %d %u %u %d", &tick, &player,
                            &seq, &type, units, &x, &y, &target, &kind, &q) != 10) {
                skip("malformed command");
                continue;
            }
            if (type >= unsigned(NUM_CMD_TYPES)) {
                skip("unknown command type " + std::to_string(type) + " (made by a newer build?)");
                continue;
            }
            std::string cl = "cmd " + std::to_string(type) + " " + units + " " +
                             std::to_string(x) + " " + std::to_string(y) + " " +
                             std::to_string(target) + " " + std::to_string(kind) + " " +
                             std::to_string(q);
            if (!parseCmd(cl, c)) {
                skip("bad command fields");
                continue;
            }
            c.tick = tick;
            c.player = uint8_t(player);
            c.seq = seq;
            cmds.push_back(c);
        } else if (line.rfind("end ", 0) == 0) {
            std::sscanf(line.c_str(), "end tick=%u", &endTick);
            auto h = line.find("hash=");
            if (h != std::string::npos) wantHash = line.substr(h + 5, 16);
        }
    }
    World w;
    std::string err;
    if (!makeWorld(s, w, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }
    std::vector<BasicAi> ais;
    for (int p = 2; p <= w.numPlayers(); ++p) ais.emplace_back(p, s.seed);
    // Without an end line (match killed), check up to the last frame.
    uint32_t last = endTick;
    if (wantHash.empty() && !frameHash.empty()) last = frameHash.rbegin()->first;
    size_t next = 0, checked = 0;
    long firstBad = -1;
    auto check = [&] {
        auto it = frameHash.find(w.tick());
        if (it == frameHash.end()) return;
        ++checked;
        if (it->second != w.hash() && firstBad < 0) firstBad = long(w.tick());
    };
    check();
    while (w.tick() < last) {
        while (next < cmds.size() && cmds[next].tick == w.tick()) w.submit(cmds[next++]);
        for (auto& ai : ais)
            for (auto& c : ai.think(w)) w.submit(c);
        w.step();
        check();
    }
    char got[17];
    std::snprintf(got, sizeof got, "%016llx", (unsigned long long)w.hash());
    if (skipped > 5) std::fprintf(stderr, "warning: %zu command lines skipped in all\n", skipped);
    bool ok = firstBad < 0 && checked > 0 && (wantHash.empty() || wantHash == got);
    std::string bad = firstBad >= 0 ? " first_mismatch_tick=" + std::to_string(firstBad) : "";
    std::printf("commands=%zu skipped=%zu frames_checked=%zu last_tick=%u end_hash=%s "
                "rerun_hash=%s%s %s\n",
                cmds.size(), skipped, checked, last,
                wantHash.empty() ? "(none: match was cut off)" : wantHash.c_str(), got,
                bad.c_str(), ok ? "MATCH" : "MISMATCH");
    return ok ? 0 : 1;
}

}  // namespace

int main(int argc, char** argv) {
    Setup s;
    std::string outPath = "build/live-last.rtsr", verifyPath;
    int every = 2, rate = TICKS_PER_SEC;
    for (int i = 1; i < argc; ++i) {
        auto next = [&]() -> const char* {
            if (i + 1 >= argc) {
                std::fprintf(stderr, "missing value for %s\n", argv[i]);
                std::exit(2);
            }
            return argv[++i];
        };
        if (!std::strcmp(argv[i], "--map")) s.mapPath = next();
        else if (!std::strcmp(argv[i], "--data")) s.dataPath = next();
        else if (!std::strcmp(argv[i], "--seed")) s.seed = std::strtoull(next(), nullptr, 10);
        else if (!std::strcmp(argv[i], "--names")) s.namesPath = next();
        else if (!std::strcmp(argv[i], "--every")) every = std::atoi(next());
        else if (!std::strcmp(argv[i], "--out")) outPath = next();
        else if (!std::strcmp(argv[i], "--rate")) rate = std::atoi(next());
        else if (!std::strcmp(argv[i], "--verify")) verifyPath = next();
        else {
            std::fprintf(stderr, "usage: see the comment at the top of tools/rts_live.cpp\n");
            return 2;
        }
    }
    if (!verifyPath.empty()) return verify(verifyPath, s);
    if (every < 1) every = 1;
    if (rate < 1) rate = 1;

    World w;
    std::string err;
    if (!makeWorld(s, w, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }
    DisplayNames names;
    if (!names.load(s.namesPath, err)) names.names.clear();
    std::string mapName = s.mapPath.substr(s.mapPath.find_last_of('/') + 1);

    std::FILE* rf = std::fopen(outPath.c_str(), "wb");
    if (!rf) {
        std::fprintf(stderr, "error: cannot write %s\n", outPath.c_str());
        return 1;
    }
    ReplayWriter file, stream;
    file.begin(rf, w, mapName, s.seed, every, &names, "live");
    block("@H", ReplayWriter::headerText(w, mapName, s.seed, every, &names, "live"));
    block("@K " + std::to_string(w.tick()), stream.frameText(w, false));

    std::vector<BasicAi> ais;
    for (int p = 2; p <= w.numPlayers(); ++p) ais.emplace_back(p, s.seed);

    std::signal(SIGINT, onSignal);
    std::signal(SIGTERM, onSignal);
    std::thread reader(readStdin);
    reader.detach();
    std::fprintf(stderr, "rts_live: seed %llu, map %s, saving %s\n",
                 (unsigned long long)s.seed, mapName.c_str(), outPath.c_str());

    uint32_t seq = 0;
    bool wantKey = false, quit = false, paused = true;
    using clock = std::chrono::steady_clock;
    auto nextTick = clock::now();
    const auto dt = std::chrono::microseconds(1000000 / rate);
    while (!quit && w.winner() < 0) {
        std::vector<std::string> lines;
        {
            std::lock_guard<std::mutex> lk(g_mu);
            lines.swap(g_lines);
        }
        for (auto& l : lines) {
            if (l == "quit") quit = true;
            else if (l == "full") wantKey = true;
            else if (l == "go" || l == "pause") {
                paused = l == "pause";
                block(std::string("@P ") + (paused ? "1" : "0"), "");
            }
            else {
                Command c;
                if (!parseCmd(l, c)) {
                    std::fprintf(stderr, "rts_live: bad command line: %s\n", l.c_str());
                    continue;
                }
                c.tick = w.tick();
                c.player = 1;
                c.seq = seq++;
                file.command(c);
                w.submit(c);
            }
        }
        if (g_eof || g_stop) quit = true;
        if (paused) {
            if (wantKey) {
                ReplayWriter fresh;
                block("@K " + std::to_string(w.tick()), fresh.frameText(w, true));
                wantKey = false;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
            nextTick = clock::now();
            continue;
        }
        for (auto& ai : ais)
            for (auto& c : ai.think(w)) w.submit(c);
        w.step();
        file.afterStep(w);
        {
            std::string ev;
            char buf[128];
            for (const Event& e : w.events()) {
                if (e.player != 1) continue;
                std::snprintf(buf, sizeof buf, "%d %d %d %u %u %d %d %d %d\n", int(e.type),
                              int(e.cmd), int(e.reason), e.unit, e.target, e.a, e.b, e.c, e.d);
                ev += buf;
            }
            if (!ev.empty()) block("@V " + std::to_string(w.tick() - 1), ev);
        }
        if (w.tick() % TICKS_PER_SEC == 0) std::fflush(rf);  // a killed match keeps its replay
        if (w.tick() % uint32_t(every) == 0 || w.winner() >= 0) {
            std::string tk = std::to_string(w.tick());
            if (wantKey) {
                ReplayWriter fresh;
                block("@K " + tk, fresh.frameText(w, true));
                wantKey = false;
            }
            block("@D " + tk, stream.frameText(w, false));
        }
        nextTick += dt;
        auto now = clock::now();
        if (nextTick > now) std::this_thread::sleep_for(nextTick - now);
        else if (now - nextTick > std::chrono::seconds(1)) nextTick = now;  // fell behind
    }
    file.end(w);
    std::fclose(rf);
    char end[96];
    std::snprintf(end, sizeof end, "end tick=%u winner=%d hash=%016llx", w.tick(), w.winner(),
                  (unsigned long long)w.hash());
    block("@E", end);
    std::fprintf(stderr, "rts_live: %s\n", end);
    std::_Exit(0);  // the stdin reader thread may still be blocked
}
