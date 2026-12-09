#include <chrono>
#include <cstring>

#include "test.h"

namespace t {

std::vector<Case>& registry() {
    static std::vector<Case> r;
    return r;
}

static int g_fail = 0;
static int g_caseFail = 0;

void fail(const char* file, int line, const std::string& what) {
    ++g_fail;
    ++g_caseFail;
    std::printf("    FAIL %s:%d: %s\n", file, line, what.c_str());
}
int failures() { return g_fail; }

std::shared_ptr<const rts::GameData> data() {
    static std::shared_ptr<const rts::GameData> d = [] {
        auto g = std::make_shared<rts::GameData>();
        std::string err;
        if (!rts::GameData::loadFile(std::string(RTS_SOURCE_DIR) + "/data/kinds.txt", *g, err)) {
            std::printf("cannot load data: %s\n", err.c_str());
            std::exit(2);
        }
        return std::shared_ptr<const rts::GameData>(g);
    }();
    return d;
}

uint16_t kind(const char* name) {
    int k = data()->find(name);
    if (k < 0) {
        std::printf("unknown kind %s\n", name);
        std::exit(2);
    }
    return uint16_t(k);
}

rts::MapDef mapFromRows(const std::vector<std::string>& rows, int players) {
    rts::MapDef m;
    m.h = int(rows.size());
    m.w = int(rows[0].size());
    m.terrain.resize(size_t(m.w) * m.h);
    for (int y = 0; y < m.h; ++y)
        for (int x = 0; x < m.w; ++x) {
            char c = rows[size_t(y)][size_t(x)];
            m.terrain[size_t(y) * m.w + x] = c == '#' ? rts::T_BLOCKED : c == '~' ? rts::T_WATER : rts::T_OPEN;
        }
    for (int p = 1; p <= players; ++p) {
        rts::MapPlayer mp;
        mp.id = p;
        for (int r = 0; r < rts::NUM_RES; ++r) mp.stock[r] = 1000;
        m.players.push_back(mp);
    }
    return m;
}

rts::World makeWorld(const rts::MapDef& m, uint64_t seed) {
    rts::World w;
    std::string err;
    if (!rts::World::create(data(), m, seed, w, err)) {
        std::printf("cannot create world: %s\n", err.c_str());
        std::exit(2);
    }
    return w;
}

}  // namespace t

int main(int argc, char** argv) {
    bool skipPerf = false, onlyPerf = false;
    const char* filter = nullptr;
    for (int i = 1; i < argc; ++i) {
        if (!std::strcmp(argv[i], "--skip-perf")) skipPerf = true;
        else if (!std::strcmp(argv[i], "--only-perf")) onlyPerf = true;
        else filter = argv[i];
    }
    int run = 0, failed = 0;
    for (auto& c : t::registry()) {
        if (skipPerf && c.perf) continue;
        if (onlyPerf && !c.perf) continue;
        if (filter && !std::strstr(c.name, filter)) continue;
        t::g_caseFail = 0;
        auto t0 = std::chrono::steady_clock::now();
        c.fn();
        auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                      std::chrono::steady_clock::now() - t0)
                      .count();
        ++run;
        if (t::g_caseFail) ++failed;
        std::printf("%s %s (%lld ms)\n", t::g_caseFail ? "FAIL" : "PASS", c.name, (long long)ms);
        std::fflush(stdout);
    }
    std::printf("\n%d tests, %d passed, %d failed\n", run, run - failed, failed);
    return failed ? 1 : 0;
}
