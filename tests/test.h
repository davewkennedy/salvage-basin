// Minimal headless test harness (no external framework needed).
#pragma once
#include <cstdio>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "rts/data.h"
#include "rts/map.h"
#include "rts/world.h"

namespace t {

struct Case {
    const char* name;
    void (*fn)();
    bool perf;
};
std::vector<Case>& registry();
struct Reg {
    Reg(const char* n, void (*f)(), bool perf) { registry().push_back({n, f, perf}); }
};
void fail(const char* file, int line, const std::string& what);
int failures();

// Shared fixtures.
std::shared_ptr<const rts::GameData> data();  // data/kinds.txt
rts::MapDef mapFromRows(const std::vector<std::string>& rows, int players);
rts::World makeWorld(const rts::MapDef& m, uint64_t seed = 1);
uint16_t kind(const char* name);

}  // namespace t

#define TEST_IMPL(name, perf)                              \
    static void name();                                    \
    static t::Reg reg_##name(#name, &name, perf);          \
    static void name()
#define TEST(name) TEST_IMPL(name, false)
#define PERF_TEST(name) TEST_IMPL(name, true)

#define CHECK(c)                                          \
    do {                                                  \
        if (!(c)) t::fail(__FILE__, __LINE__, #c);        \
    } while (0)
#define CHECK_MSG(c, msg)                                                 \
    do {                                                                  \
        if (!(c)) t::fail(__FILE__, __LINE__, std::string(#c) + " : " + (msg)); \
    } while (0)
#define REQUIRE(c)                                        \
    do {                                                  \
        if (!(c)) {                                       \
            t::fail(__FILE__, __LINE__, #c);              \
            return;                                       \
        }                                                 \
    } while (0)
