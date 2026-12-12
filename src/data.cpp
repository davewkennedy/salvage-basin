// Kind data loader. Distances are given in centitiles (1/100 tile) except
// sight and size (whole tiles); times in seconds except reload_ms.
#include "rts/data.h"

#include <cstdlib>
#include <fstream>
#include <map>
#include <sstream>

#include "rts/fixed.h"

namespace rts {

bool readTextFile(const std::string& path, std::string& out) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return false;
    std::ostringstream ss;
    ss << f.rdbuf();
    out = ss.str();
    return true;
}

int GameData::find(const std::string& name) const {
    for (size_t i = 0; i < kinds.size(); ++i)
        if (kinds[i].name == name) return int(i);
    return -1;
}

int32_t GameData::counter(int32_t a, int32_t t) const {
    if (a < 0 || t < 0 || size_t(a) >= counters.size() || size_t(t) >= counters[a].size())
        return 100;
    return counters[a][t];
}

namespace {

std::string trim(const std::string& s) {
    size_t b = s.find_first_not_of(" \t\r");
    if (b == std::string::npos) return "";
    size_t e = s.find_last_not_of(" \t\r");
    return s.substr(b, e - b + 1);
}

std::vector<std::string> words(const std::string& s) {
    std::vector<std::string> out;
    std::istringstream ss(s);
    std::string w;
    while (ss >> w) out.push_back(w);
    return out;
}

bool toInt(const std::string& s, long long& v) {
    if (s.empty()) return false;
    char* end = nullptr;
    v = std::strtoll(s.c_str(), &end, 10);
    return end && *end == '\0';
}

struct PendingKind {
    KindDef def;
    int line = 0;
    std::map<std::string, std::pair<std::string, int>> fields;  // key -> (value, line)
};

struct Parser {
    const std::string& file;
    std::string& err;
    bool fail(int line, const std::string& msg) {
        err = file + ":" + std::to_string(line) + ": " + msg;
        return false;
    }
};

}  // namespace

bool GameData::parse(const std::string& text, const std::string& file, GameData& out,
                     std::string& err) {
    Parser P{file, err};
    GameData d;
    std::vector<PendingKind> pend;
    std::vector<std::pair<std::string, int>> counterLines;  // "a b = v", line
    std::string section;
    std::string classesLine;
    int classesLineNo = 0;

    std::istringstream in(text);
    std::string raw;
    int lineNo = 0;
    while (std::getline(in, raw)) {
        ++lineNo;
        size_t hashPos = raw.find('#');
        std::string line = trim(hashPos == std::string::npos ? raw : raw.substr(0, hashPos));
        if (line.empty()) continue;
        if (line.front() == '[') {
            if (line.back() != ']') return P.fail(lineNo, "unterminated section header");
            auto w = words(line.substr(1, line.size() - 2));
            if (w.size() == 1 && (w[0] == "resources" || w[0] == "classes" ||
                                  w[0] == "counters" || w[0] == "settings" || w[0] == "trade")) {
                section = w[0];
            } else if (w.size() == 2 && (w[0] == "unit" || w[0] == "building" || w[0] == "node")) {
                for (auto& p : pend)
                    if (p.def.name == w[1]) return P.fail(lineNo, "duplicate kind '" + w[1] + "'");
                PendingKind pk;
                pk.def.name = w[1];
                pk.def.cat = w[0] == "unit"       ? Category::Unit
                             : w[0] == "building" ? Category::Building
                                                  : Category::Node;
                pk.line = lineNo;
                pend.push_back(pk);
                section = "kind";
            } else {
                return P.fail(lineNo, "unknown section '" + line + "'");
            }
            continue;
        }
        size_t eq = line.find('=');
        if (eq == std::string::npos) return P.fail(lineNo, "expected 'key = value'");
        std::string key = trim(line.substr(0, eq));
        std::string val = trim(line.substr(eq + 1));
        if (section.empty()) return P.fail(lineNo, "key outside any section");
        if (section == "resources") {
            if (key != "names") return P.fail(lineNo, "unknown key '" + key + "'");
            auto w = words(val);
            if (w.size() != NUM_RES)
                return P.fail(lineNo, "names needs exactly " + std::to_string(NUM_RES) + " entries");
            for (int i = 0; i < NUM_RES; ++i) d.resNames[i] = w[i];
        } else if (section == "settings") {
            long long v;
            if (key != "pop_max") return P.fail(lineNo, "unknown key '" + key + "'");
            if (!toInt(val, v) || v < 1 || v > 1000) return P.fail(lineNo, "pop_max out of range 1..1000");
            d.popMax = int32_t(v);
        } else if (section == "trade") {
            long long v;
            if (key == "values") {
                auto w = words(val);
                if (w.size() != NUM_RES)
                    return P.fail(lineNo, "values needs exactly " + std::to_string(NUM_RES) + " entries");
                for (int i = 0; i < NUM_RES; ++i) {
                    if (!toInt(w[i], v) || v < 1 || v > 100000)
                        return P.fail(lineNo, "trade value out of range 1..100000");
                    d.tradeValue[i] = int32_t(v);
                }
            } else if (key == "fee") {
                if (!toInt(val, v) || v < 0 || v > 95) return P.fail(lineNo, "fee out of range 0..95");
                d.tradeFeePct = int32_t(v);
            } else if (key == "lot") {
                if (!toInt(val, v) || v < 1 || v > 10000) return P.fail(lineNo, "lot out of range 1..10000");
                d.tradeLot = int32_t(v);
            } else {
                return P.fail(lineNo, "unknown key '" + key + "'");
            }
        } else if (section == "classes") {
            if (key != "names") return P.fail(lineNo, "unknown key '" + key + "'");
            classesLine = val;
            classesLineNo = lineNo;
        } else if (section == "counters") {
            counterLines.push_back({key + " = " + val, lineNo});
        } else {
            auto& pk = pend.back();
            if (pk.fields.count(key)) return P.fail(lineNo, "duplicate field '" + key + "'");
            pk.fields[key] = {val, lineNo};
        }
    }

    // Classes.
    d.classes = words(classesLine);
    if (d.classes.empty()) return P.fail(classesLineNo ? classesLineNo : lineNo, "missing [classes] names");
    d.counters.assign(d.classes.size(), std::vector<int32_t>(d.classes.size(), 100));
    auto classIdx = [&](const std::string& n) -> int {
        for (size_t i = 0; i < d.classes.size(); ++i)
            if (d.classes[i] == n) return int(i);
        return -1;
    };
    for (auto& [cl, ln] : counterLines) {
        size_t eq = cl.find('=');
        auto w = words(cl.substr(0, eq));
        long long v;
        if (w.size() != 2) return P.fail(ln, "counter needs 'attacker target = percent'");
        int a = classIdx(w[0]), t = classIdx(w[1]);
        if (a < 0) return P.fail(ln, "unknown class '" + w[0] + "'");
        if (t < 0) return P.fail(ln, "unknown class '" + w[1] + "'");
        if (!toInt(trim(cl.substr(eq + 1)), v) || v < 0 || v > 1000)
            return P.fail(ln, "counter percent out of range 0..1000");
        d.counters[a][t] = int32_t(v);
    }

    // Kinds: names first so 'trains' can refer forward.
    for (auto& pk : pend) d.kinds.push_back(pk.def);

    for (size_t k = 0; k < pend.size(); ++k) {
        auto& pk = pend[k];
        KindDef& kd = d.kinds[k];
        auto& F = pk.fields;
        std::map<std::string, bool> used;
        auto getInt = [&](const char* key, bool required, long long lo, long long hi,
                          long long def, long long& v) -> bool {
            auto it = F.find(key);
            if (it == F.end()) {
                if (required)
                    return P.fail(pk.line, "kind '" + kd.name + "': missing field '" + key + "'");
                v = def;
                return true;
            }
            used[key] = true;
            if (!toInt(it->second.first, v))
                return P.fail(it->second.second, std::string("field '") + key + "': not an integer");
            if (v < lo || v > hi)
                return P.fail(it->second.second, std::string("field '") + key + "': out of range " +
                                                     std::to_string(lo) + ".." + std::to_string(hi));
            return true;
        };
        long long v;
        bool unit = kd.isUnit(), bld = kd.isBuilding(), node = kd.isNode();

        if (!node) {
            if (!getInt("hp", true, 1, 100000, 0, v)) return false;
            kd.hp = int32_t(v);
            if (!getInt("sight", true, 0, 32, 0, v)) return false;
            kd.sight = int32_t(v);
            if (!getInt("armor", false, 0, 1000, 0, v)) return false;
            kd.armor = int32_t(v);
            auto it = F.find("cost");
            if (it == F.end()) return P.fail(pk.line, "kind '" + kd.name + "': missing field 'cost'");
            used["cost"] = true;
            auto w = words(it->second.first);
            if (w.size() != NUM_RES)
                return P.fail(it->second.second, "field 'cost': needs " + std::to_string(NUM_RES) + " values");
            for (int r = 0; r < NUM_RES; ++r) {
                if (!toInt(w[r], v) || v < 0 || v > 10000)
                    return P.fail(it->second.second, "field 'cost': value out of range 0..10000");
                kd.cost[r] = int32_t(v);
            }
            auto ci = F.find("class");
            if (ci == F.end()) return P.fail(pk.line, "kind '" + kd.name + "': missing field 'class'");
            used["class"] = true;
            kd.cls = classIdx(ci->second.first);
            if (kd.cls < 0) return P.fail(ci->second.second, "unknown class '" + ci->second.first + "'");
        }
        if (unit) {
            if (!getInt("radius", true, 10, 45, 0, v)) return false;
            kd.radius = int32_t(v * TILE_SUB / 100);
            if (!getInt("speed", true, 0, 1000, 0, v)) return false;
            kd.speed = int32_t(v * TILE_SUB / (100 * TICKS_PER_SEC));
            if (!getInt("train_time", true, 0, 3600, 0, v)) return false;
            kd.trainTicks = int32_t(v * TICKS_PER_SEC);
            if (!getInt("attack", false, 0, 10000, 0, v)) return false;
            kd.attack = int32_t(v);
            if (!getInt("range", false, 0, 2000, 0, v)) return false;
            kd.range = int32_t(v * TILE_SUB / 100);
            if (!getInt("reload_ms", false, 50, 60000, 1000, v)) return false;
            kd.reloadTicks = int32_t(v * TICKS_PER_SEC / 1000);
            if (kd.reloadTicks < 1) kd.reloadTicks = 1;
            if (!getInt("accuracy", false, 0, 100, 100, v)) return false;
            kd.accuracy = int32_t(v);
            if (!getInt("carry", false, 0, 1000, 0, v)) return false;
            kd.carry = int32_t(v);
            if (!getInt("gather_rate", false, 0, 1000, 0, v)) return false;
            kd.gatherRate = int32_t(v);
            if (!getInt("can_build", false, 0, 1, 0, v)) return false;
            kd.canBuild = v != 0;
        }
        if (bld || node) {
            if (!getInt("size", true, 1, 8, 0, v)) return false;
            kd.size = int32_t(v);
        }
        if (bld) {
            if (!getInt("build_time", true, 0, 3600, 0, v)) return false;
            kd.buildTicks = int32_t(v * TICKS_PER_SEC);
            if (!getInt("pop_provided", false, 0, 200, 0, v)) return false;
            kd.popProvided = int32_t(v);
            if (!getInt("trade", false, 0, 1, 0, v)) return false;
            kd.canTrade = v != 0;
            auto it = F.find("dropoff");
            if (it != F.end()) {
                used["dropoff"] = true;
                for (auto& w : words(it->second.first)) {
                    if (!toInt(w, v) || v < 0 || v >= NUM_RES)
                        return P.fail(it->second.second, "field 'dropoff': resource index out of range");
                    kd.dropoffMask |= 1u << v;
                }
            }
            it = F.find("trains");
            if (it != F.end()) {
                used["trains"] = true;
                for (auto& w : words(it->second.first)) {
                    int t = d.find(w);
                    if (t < 0 || !d.kinds[t].isUnit())
                        return P.fail(it->second.second, "field 'trains': '" + w + "' is not a unit kind");
                    kd.trains.push_back(uint16_t(t));
                }
            }
        }
        if (node) {
            if (!getInt("resource", true, 0, NUM_RES - 1, 0, v)) return false;
            kd.resource = int32_t(v);
            if (!getInt("amount", true, 1, 1000000, 0, v)) return false;
            kd.amount = int32_t(v);
            kd.hp = 1;
        }
        for (auto& [key, vl] : F)
            if (!used.count(key))
                return P.fail(vl.second, "field '" + key + "' is not valid for this kind");
    }
    if (d.kinds.empty()) return P.fail(lineNo, "no kinds defined");
    out = std::move(d);
    return true;
}

bool GameData::loadFile(const std::string& path, GameData& out, std::string& err) {
    std::string text;
    if (!readTextFile(path, text)) {
        err = path + ": cannot open";
        return false;
    }
    return parse(text, path, out, err);
}

}  // namespace rts
