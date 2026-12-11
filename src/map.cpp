#include "rts/map.h"
#include "rts/mapgen.h"

#include <cstdlib>
#include <sstream>

namespace rts {

namespace {

bool toInt(const std::string& s, int& v) {
    if (s.empty()) return false;
    char* end = nullptr;
    long long r = std::strtoll(s.c_str(), &end, 10);
    if (!end || *end != '\0' || r < -1000000 || r > 1000000) return false;
    v = int(r);
    return true;
}

}  // namespace

bool MapDef::parse(const std::string& text, const std::string& file, MapDef& out,
                   std::string& err) {
    auto fail = [&](int line, const std::string& msg) {
        err = file + ":" + std::to_string(line) + ": " + msg;
        return false;
    };
    MapDef m;
    std::istringstream in(text);
    std::string raw;
    int lineNo = 0;
    bool header = false, inRows = false, rowsDone = false;
    int row = 0;
    while (std::getline(in, raw)) {
        ++lineNo;
        if (!raw.empty() && raw.back() == '\r') raw.pop_back();
        if (inRows) {
            if (raw == "end") {
                if (row != m.h)
                    return fail(lineNo, "expected " + std::to_string(m.h) + " rows, got " +
                                            std::to_string(row));
                inRows = false;
                rowsDone = true;
                continue;
            }
            if (row >= m.h) return fail(lineNo, "too many rows (missing 'end'?)");
            if (int(raw.size()) != m.w)
                return fail(lineNo, "row has " + std::to_string(raw.size()) + " tiles, expected " +
                                        std::to_string(m.w));
            for (int x = 0; x < m.w; ++x) {
                char c = raw[x];
                uint8_t t;
                if (c == '.') t = T_OPEN;
                else if (c == '#') t = T_BLOCKED;
                else if (c == '~') t = T_WATER;
                else return fail(lineNo, std::string("unknown tile '") + c + "' at column " +
                                             std::to_string(x + 1));
                m.terrain[size_t(row) * m.w + x] = t;
            }
            ++row;
            continue;
        }
        // '#' is a tile char, so comments are lines starting with "//".
        std::istringstream ls(raw);
        std::vector<std::string> w;
        std::string tok;
        while (ls >> tok) w.push_back(tok);
        if (w.empty() || w[0].rfind("//", 0) == 0) continue;
        if (!header) {
            if (w.size() != 2 || w[0] != "map" || w[1] != "1")
                return fail(lineNo, "first line must be 'map 1'");
            header = true;
            continue;
        }
        if (w[0] == "size") {
            if (m.w) return fail(lineNo, "duplicate 'size'");
            if (w.size() != 3 || !toInt(w[1], m.w) || !toInt(w[2], m.h))
                return fail(lineNo, "expected 'size <width> <height>'");
            if (m.w < 32 || m.h < 32 || m.w > 256 || m.h > 256)
                return fail(lineNo, "size must be 32..256 in each dimension");
            m.terrain.assign(size_t(m.w) * m.h, T_OPEN);
        } else if (w[0] == "rows") {
            if (!m.w) return fail(lineNo, "'rows' before 'size'");
            if (rowsDone) return fail(lineNo, "duplicate 'rows'");
            inRows = true;
        } else if (w[0] == "player" && w.size() >= 4 && w[2] == "name") {
            int id = 0;
            if (!toInt(w[1], id) || id < 1 || id > int(m.players.size()))
                return fail(lineNo, "'player <id> name <text>' after that player's stock line");
            // The text runs to the end of the line, as written.
            std::string& nm = m.players[size_t(id - 1)].name;
            nm = raw.substr(raw.find(" name ") + 6);
            while (!nm.empty() && nm.back() == ' ') nm.pop_back();
        } else if (w[0] == "player" && w.size() == 4 && w[2] == "style") {
            int id = 0;
            if (!toInt(w[1], id) || id < 2 || id > int(m.players.size()))
                return fail(lineNo, "'player <id> style <name>' (2+) after that player's stock line");
            if (w[3] != "plain" && w[3] != "rusher" && w[3] != "boomer" && w[3] != "turtle")
                return fail(lineNo, "style must be plain, rusher, boomer or turtle");
            m.players[size_t(id - 1)].style = w[3];
        } else if (w[0] == "player" && w.size() == 3 && w[2] == "civil") {
            int id = 0;
            if (!toInt(w[1], id) || id < 2 || id > int(m.players.size()))
                return fail(lineNo, "'player <id> civil' (2+) after that player's stock line");
            m.players[size_t(id - 1)].civil = true;
        } else if (w[0] == "player") {
            MapPlayer p;
            bool aiPart = w.size() == 5 + NUM_RES && w[3 + NUM_RES] == "ai";
            if ((w.size() != 3 + NUM_RES && !aiPart) || w[2] != "stock" || !toInt(w[1], p.id))
                return fail(lineNo, "expected 'player <id> stock <a> <b> <c> <d> [ai <level>]'");
            if (aiPart) {
                const std::string& a = w[4 + NUM_RES];
                p.ai = a == "none" ? 0 : a == "easy" ? 1 : a == "normal" ? 2 : a == "hard" ? 3 : -1;
                if (p.ai < 0) return fail(lineNo, "ai must be none, easy, normal or hard");
            }
            if (p.id != int(m.players.size()) + 1)
                return fail(lineNo, "player ids must be 1, 2, 3... in order");
            if (p.id > 8) return fail(lineNo, "at most 8 players");
            for (int r = 0; r < NUM_RES; ++r) {
                int v;
                if (!toInt(w[3 + r], v) || v < 0) return fail(lineNo, "bad stock value");
                p.stock[r] = v;
            }
            m.players.push_back(p);
        } else if (w[0] == "entity") {
            MapEntity e;
            if (w.size() != 5 || !toInt(w[2], e.owner) || !toInt(w[3], e.x) || !toInt(w[4], e.y))
                return fail(lineNo, "expected 'entity <kind> <owner> <x> <y>'");
            if (!m.w) return fail(lineNo, "'entity' before 'size'");
            if (e.x < 0 || e.y < 0 || e.x >= m.w || e.y >= m.h)
                return fail(lineNo, "entity position outside the map");
            e.kind = w[1];
            e.line = lineNo;
            m.entities.push_back(e);
        } else if (w[0] == "weather") {
            if (w.size() != 2 || (w[1] != "storms" && w[1] != "calm" && w[1] != "squalls"))
                return fail(lineNo, "expected 'weather storms', 'weather squalls' or 'weather calm'");
            m.storms = w[1] != "calm";
            m.squalls = w[1] == "squalls";
        } else if (w[0] == "springs") {
            if (w.size() != 2 || (w[1] != "refill" && w[1] != "dry"))
                return fail(lineNo, "expected 'springs refill' or 'springs dry'");
            m.refill = w[1] == "refill";
        } else {
            // Scenario lines (rts/scenario.h): title, victory, trigger,
            // when, do.
            std::string serr;
            bool known = false;
            if (parseScenarioLine(w, raw, lineNo, m.scenario, serr, known)) continue;
            if (known) return fail(lineNo, serr);
            return fail(lineNo, "unknown directive '" + w[0] + "'");
        }
    }
    if (!header) return fail(lineNo, "empty map file");
    if (inRows) return fail(lineNo, "missing 'end' after rows");
    if (!rowsDone) return fail(lineNo, "missing 'rows' section");
    for (auto& e : m.entities)
        if (e.owner < 0 || e.owner > int(m.players.size()))
            return fail(e.line, "entity owner " + std::to_string(e.owner) + " is not a player");
    out = std::move(m);
    return true;
}

bool MapDef::loadFile(const std::string& path, MapDef& out, std::string& err) {
    // "random:<style>:<seed>[:<sym>]" (also under maps/): generated.
    MapGenParams gp;
    if (parseMapSpec(path, gp)) return generateMap(gp, out, err);
    std::string text;
    if (!readTextFile(path, text)) {
        err = path + ": cannot open";
        return false;
    }
    return parse(text, path, out, err);
}

}  // namespace rts
