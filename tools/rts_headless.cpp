// Headless skirmish runner (SRS-TOOL-001): AI vs AI on a map, prints a
// per-minute summary and the final tick, winner and state hash.
//
//   rts_headless [--map F] [--data F] [--seed N] [--minutes M]
//                [--swap-sides] [--rotate-seats N] [--phase A,B]
//                [--ai A,B[,C,D]] (1 easy..3 hard) [--flags a,b] (match flags)
//                [--style A,B[,C,D]] (plain|rusher|boomer|turtle|auto, per
//                player; easy and hard only; default auto: the seed's
//                pick on a skirmish map, plain on a mission)
//                [--mopup A,B[,C,D]] (1 = that AI ends a lost match:
//                last stand, then concede; AiConfig::mopUp)
//                [--replay F [--every N] [--names F]]
// --swap-sides gives player 1 the units, buildings and stock of player
// 2 and vice versa (2-player maps), to separate a map-side bias from a
// player-slot bias. --phase sets each AI's think phase (diagnostics; the
// default is the same phase for both).
// --replay writes a replay for the browser viewer (viewer/, format in
// docs/REPLAY-FORMAT.txt): a frame every N ticks (default 10), display
// names from F (default data/names-salvage-basin.txt). Its end line,
// like rts_live's and the web's, ends " conceded=2[,3]" when someone
// conceded (a mop-up AI); so does the final_tick line printed here.
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <utility>

#include "replay.h"
#include "rts/ai.h"
#include "rts/world.h"

using namespace rts;

static void summary(const World& w) {
    const GameData& D = w.data();
    std::printf("t=%4us", w.tick() / TICKS_PER_SEC);
    for (int p = 1; p <= w.numPlayers(); ++p) {
        int workers = 0, army = 0, buildings = 0;
        for (auto& e : w.entities()) {
            if (e.owner != p) continue;
            const KindDef& k = D.kinds[e.kind];
            if (k.isBuilding()) ++buildings;
            else if (k.carry > 0) ++workers;
            else ++army;
        }
        const Player& P = w.player(p);
        std::printf(" | P%d wk=%2d army=%2d bld=%d pop=%d/%d stock=%d/%d/%d/%d%s", p, workers,
                    army, buildings, P.pop, P.popCap, P.stock[0], P.stock[1], P.stock[2],
                    P.stock[3], P.defeated ? " DEFEATED" : "");
    }
    std::printf("\n");
}

int main(int argc, char** argv) {
    std::string mapPath = "maps/skirmish_01.txt", dataPath = "data/kinds.txt";
    uint64_t seed = 1;
    int minutes = 30;
    bool swapSides = false;
    int rotateSeats = 0;  // --rotate-seats N: player p takes seat p+N (free-for-all bias runs)
    int phase[3] = {0, 0, 0};  // diagnostics: AI think phase per player
    int level[5] = {2, 2, 2, 2, 2};  // AI skill per player (--ai A,B[,C,D])
    std::string replayPath, namesPath = "data/names-salvage-basin.txt";
    int every = 10;
    std::string flags;  // --flags a,b: match flags (mission carry-over)
    int style[5] = {-1, -1, -1, -1, -1};  // --style: AI personality per player (-1 auto)
    int mop[5] = {0, 0, 0, 0, 0};          // --mopup: 1 = mop-up on, per player
    for (int i = 1; i < argc; ++i) {
        auto next = [&]() -> const char* {
            if (i + 1 >= argc) {
                std::fprintf(stderr, "missing value for %s\n", argv[i]);
                std::exit(2);
            }
            return argv[++i];
        };
        if (!std::strcmp(argv[i], "--map")) mapPath = next();
        else if (!std::strcmp(argv[i], "--data")) dataPath = next();
        else if (!std::strcmp(argv[i], "--seed")) seed = std::strtoull(next(), nullptr, 10);
        else if (!std::strcmp(argv[i], "--minutes")) minutes = std::atoi(next());
        else if (!std::strcmp(argv[i], "--swap-sides")) swapSides = true;
        else if (!std::strcmp(argv[i], "--rotate-seats")) rotateSeats = std::atoi(next());
        else if (!std::strcmp(argv[i], "--ai")) {
            if (std::sscanf(next(), "%d,%d,%d,%d", &level[1], &level[2], &level[3], &level[4]) < 2) {
                std::fprintf(stderr, "--ai wants A,B[,C,D] (1 easy, 2 normal, 3 hard)\n");
                return 2;
            }
        }
        else if (!std::strcmp(argv[i], "--phase")) {
            if (std::sscanf(next(), "%d,%d", &phase[1], &phase[2]) != 2) {
                std::fprintf(stderr, "--phase wants A,B\n");
                return 2;
            }
        }
        else if (!std::strcmp(argv[i], "--replay")) replayPath = next();
        else if (!std::strcmp(argv[i], "--every")) every = std::atoi(next());
        else if (!std::strcmp(argv[i], "--names")) namesPath = next();
        else if (!std::strcmp(argv[i], "--flags")) flags = next();
        else if (!std::strcmp(argv[i], "--mopup")) {
            if (std::sscanf(next(), "%d,%d,%d,%d", &mop[1], &mop[2], &mop[3], &mop[4]) < 1) {
                std::fprintf(stderr, "--mopup wants A,B[,C,D] (0 or 1)\n");
                return 2;
            }
        }
        else if (!std::strcmp(argv[i], "--style")) {
            std::string v = next();
            size_t a = 0;
            for (int p = 1; p <= 4 && a <= v.size(); ++p) {
                size_t b = v.find(',', a);
                if (b == std::string::npos) b = v.size();
                style[p] = aiStyleFromText(v.substr(a, b - a));
                if (style[p] < -1) {
                    std::fprintf(stderr, "--style wants plain|rusher|boomer|turtle|auto\n");
                    return 2;
                }
                a = b + 1;
            }
        }
        else {
            std::fprintf(stderr, "usage: rts_headless [--map F] [--data F] [--seed N] "
                                 "[--minutes M] [--swap-sides] [--phase A,B] [--ai A,B] "
                                 "[--flags a,b] [--replay F [--every N] [--names F]]\n");
            return 2;
        }
    }
    auto data = std::make_shared<GameData>();
    MapDef map;
    std::string err;
    if (!GameData::loadFile(dataPath, *data, err) || !MapDef::loadFile(mapPath, map, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }
    if (rotateSeats != 0) {
        // Owner o plays from the start that was seat o+N's (mod the
        // number of players): with N = 1..n-1, every player tries every
        // corner, so a corner bias and a player-number bias come apart.
        const int np = int(map.players.size());
        auto seat = [&](int o) { return ((o - 1 - rotateSeats) % np + np) % np + 1; };
        for (auto& e : map.entities)
            if (e.owner >= 1 && e.owner <= np) e.owner = seat(e.owner);
        auto old = map.players;
        for (int o = 1; o <= np; ++o) map.players[size_t(seat(o) - 1)] = old[size_t(o - 1)];
    }
    if (swapSides) {
        if (map.players.size() != 2) {
            std::fprintf(stderr, "error: --swap-sides needs a 2-player map\n");
            return 1;
        }
        for (auto& e : map.entities)
            if (e.owner == 1 || e.owner == 2) e.owner = 3 - e.owner;
        for (int r = 0; r < NUM_RES; ++r) std::swap(map.players[0].stock[r], map.players[1].stock[r]);
    }
    for (size_t a = 0; a < flags.size();) {
        size_t b = flags.find(',', a);
        if (b == std::string::npos) b = flags.size();
        if (b > a) map.scenario.flags.push_back(flags.substr(a, b - a));
        a = b + 1;
    }
    World w;
    if (!World::create(data, map, seed, w, err)) {
        std::fprintf(stderr, "error: %s\n", err.c_str());
        return 1;
    }
    std::vector<BasicAi> ais;
    for (int p = 1; p <= w.numPlayers(); ++p) {
        AiConfig cfg;
        if (p <= 2) cfg.thinkPhase = phase[p];
        if (p <= 4) cfg.level = level[p];
        if (p <= 4) cfg.mopUp = mop[p] != 0;
        if (p >= 2 && w.aiLevel(p) == 0) continue;  // a scenario slot with "ai none"
        cfg.style = resolveAiStyle(w, p, cfg.level, seed, p <= 4 ? style[p] : -1);
        ais.emplace_back(p, seed, cfg);
    }

    ReplayWriter rw;
    std::FILE* rf = nullptr;
    DisplayNames names;
    if (!replayPath.empty()) {
        if (!names.load(namesPath, err)) {
            std::fprintf(stderr, "warning: %s (replay without display names)\n", err.c_str());
            names.names.clear();
        }
        rf = std::fopen(replayPath.c_str(), "wb");
        if (!rf) {
            std::fprintf(stderr, "error: cannot write %s\n", replayPath.c_str());
            return 1;
        }
        std::string mapName = mapPath.substr(mapPath.find_last_of('/') + 1);
        rw.begin(rf, w, mapName + (swapSides ? "-swapped" : ""), seed, every, &names, "ai");
    }

    std::printf("map=%s seed=%llu players=%d%s\n", mapPath.c_str(), (unsigned long long)seed,
                w.numPlayers(), swapSides ? " (sides swapped)" : "");
    for (auto& ai : ais)
        if (ai.style() > AI_STYLE_PLAIN)
            std::printf("style p%d=%s\n", ai.player(), aiStyleInfo(ai.style()).id);
    const uint32_t limit = uint32_t(minutes) * 60 * TICKS_PER_SEC;
    unsigned long long byType[NUM_CMD_TYPES] = {0};
    auto t0 = std::chrono::steady_clock::now();
    while (w.tick() < limit && w.winner() < 0) {
        for (auto& ai : ais)
            for (auto& c : ai.think(w)) {
                ++byType[size_t(c.type)];
                w.submit(c);
            }
        w.step();
        if (rf) rw.afterStep(w);
        if (w.tick() % (60 * TICKS_PER_SEC) == 0) summary(w);
    }
    if (rf) {
        rw.end(w);
        std::fclose(rf);
    }
    double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
    summary(w);
    std::printf("ai_commands move=%llu stop=%llu gather=%llu attack=%llu build=%llu train=%llu"
                " rally=%llu concede=%llu attackmove=%llu trade=%llu\n",
                byType[0], byType[1], byType[2], byType[3], byType[4], byType[5],
                byType[6], byType[7], byType[8], byType[9]);
    std::printf("final_tick=%u winner=%d state_hash=%016llx entities=%zu "
                "commands=%llu rejected=%llu wall=%.2fs (%.0f ticks/s)%s\n",
                w.tick(), w.winner(), (unsigned long long)w.hash(), w.entities().size(),
                (unsigned long long)w.stats().commandsApplied,
                (unsigned long long)w.stats().commandsRejected, secs, w.tick() / secs,
                w.concededText().c_str());
    return 0;
}
