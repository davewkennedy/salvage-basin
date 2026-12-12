// Replay export (docs/REPLAY-FORMAT.txt).
#include "replay.h"

#include <algorithm>

namespace rts {

namespace {

std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n");
    if (a == std::string::npos) return "";
    size_t b = s.find_last_not_of(" \t\r\n");
    return s.substr(a, b - a + 1);
}

// Run-length code of one fog bit over the grid: run lengths alternating
// 0-bit, 1-bit, ..., starting with 0, joined by commas.
std::string rle(const std::vector<uint8_t>& fog, uint8_t bit) {
    std::string s;
    uint8_t cur = 0;
    uint32_t run = 0;
    for (uint8_t f : fog) {
        uint8_t v = (f & bit) ? 1 : 0;
        if (v == cur) {
            ++run;
        } else {
            s += std::to_string(run);
            s += ',';
            cur = v;
            run = 1;
        }
    }
    s += std::to_string(run);
    return s;
}

const char* catName(const KindDef& k) { return k.isUnit() ? "u" : k.isBuilding() ? "b" : "n"; }

std::string entityLine(const Entity& e) {
    std::string tq;
    for (auto& t : e.trainQ) {
        if (!tq.empty()) tq += ',';
        tq += std::to_string(t.kind) + ':' + std::to_string(t.ticksLeft);
    }
    if (tq.empty()) tq = "-";
    // Rally point (buildings): "x,y" or "x,y,node"; "-" if none.
    std::string rally = "-";
    if (e.hasRally) {
        rally = std::to_string(e.rallyX) + ',' + std::to_string(e.rallyY);
        if (e.rallyNode) rally += ',' + std::to_string(e.rallyNode);
    }
    char buf[300];
    std::snprintf(buf, sizeof buf, "E %u %u %u %d %d %d %u %u %d %d %d %u %d %d %d %s %u %s",
                  e.id, unsigned(e.kind), unsigned(e.owner), e.pos.x, e.pos.y, e.hp,
                  unsigned(e.order.type), e.order.target, e.order.x, e.order.y, e.carry,
                  unsigned(e.carryKind), e.built ? 1 : 0, e.progress, e.amount, tq.c_str(),
                  unsigned(e.queue.size()), rally.c_str());
    return buf;
}

}  // namespace

bool DisplayNames::load(const std::string& path, std::string& err) {
    std::string text;
    if (!readTextFile(path, text)) {
        err = "cannot read " + path;
        return false;
    }
    size_t pos = 0;
    int line = 0;
    while (pos <= text.size()) {
        size_t nl = text.find('\n', pos);
        if (nl == std::string::npos) nl = text.size();
        std::string l = trim(text.substr(pos, nl - pos));
        pos = nl + 1;
        ++line;
        if (l.empty() || l[0] == '#' || l[0] == '[') continue;
        size_t eq = l.find('=');
        if (eq == std::string::npos) {
            err = path + ":" + std::to_string(line) + ": expected key = name";
            return false;
        }
        names[trim(l.substr(0, eq))] = trim(l.substr(eq + 1));
    }
    return true;
}

std::string ReplayWriter::headerText(const World& w, const std::string& mapName,
                                     uint64_t seed, int every, const DisplayNames* names,
                                     const std::string& mode, const std::string& extra) {
    const GameData& D = w.data();
    std::string s;
    char buf[512];
    s += "RTSR 1\n";
    std::snprintf(buf, sizeof buf,
                  "meta seed=%llu map=%s tps=%d sub=%d every=%d players=%d mode=%s\n",
                  (unsigned long long)seed, mapName.c_str(), TICKS_PER_SEC, TILE_SUB,
                  every > 0 ? every : 1, w.numPlayers(), mode.c_str());
    s += buf;
    for (int r = 0; r < NUM_RES; ++r) s += "res " + std::to_string(r) + " " + D.resNames[r] + "\n";
    // Conversion Depot rate (SRS-TRD-001): "trade v0 v1 v2 v3 fee lot".
    // Older viewers skip the unknown line; newer ones show the exchange.
    {
        std::snprintf(buf, sizeof buf, "trade %d %d %d %d %d %d\n", D.tradeValue[0],
                      D.tradeValue[1], D.tradeValue[2], D.tradeValue[3], D.tradeFeePct, D.tradeLot);
        s += buf;
    }
    for (size_t k = 0; k < D.kinds.size(); ++k) {
        const KindDef& kd = D.kinds[k];
        std::string trains;
        for (auto t : kd.trains) {
            if (!trains.empty()) trains += ',';
            trains += std::to_string(t);
        }
        if (trains.empty()) trains = "-";
        std::snprintf(buf, sizeof buf,
                      "kind %zu %s %s %d %d %d %d %d %d %d %d %d %d %d %u %d %s %d,%d,%d,%d %d\n", k,
                      kd.name.c_str(), catName(kd), kd.size, kd.radius, kd.hp, kd.sight,
                      kd.attack, kd.range, kd.buildTicks, kd.trainTicks, kd.carry, kd.resource,
                      kd.canBuild ? 1 : 0, kd.dropoffMask, kd.popProvided, trains.c_str(),
                      kd.cost[0], kd.cost[1], kd.cost[2], kd.cost[3], kd.canTrade ? 1 : 0);
        s += buf;
    }
    if (names)
        for (auto& [k, v] : names->names) s += "name " + k + " " + v + "\n";
    // "pname <player> <text>": a mission's clan names (map "player <id>
    // name"); none on other maps, so their headers are as before.
    for (int p = 1; p <= w.numPlayers(); ++p)
        if (!w.playerName(p).empty()) s += "pname " + std::to_string(p) + " " + w.playerName(p) + "\n";
    // "pcivil <player>": a side of townsfolk (map "player <id> civil").
    for (int p = 1; p <= w.numPlayers(); ++p)
        if (w.civil(p)) s += "pcivil " + std::to_string(p) + "\n";
    // "pstyle <p> <id> <name>|<text>": AI personalities (from the caller,
    // which made the AIs; tools/live_match.cpp aiStyleLines).
    s += extra;
    const Grid& g = w.grid();
    s += "map " + std::to_string(g.w) + " " + std::to_string(g.h) + "\n";
    for (int y = 0; y < g.h; ++y) {
        s += "row ";
        for (int x = 0; x < g.w; ++x) {
            uint8_t t = g.terrain[size_t(g.idx(x, y))];
            s += t == T_BLOCKED ? '#' : t == T_WATER ? '~' : '.';
        }
        s += "\n";
    }
    return s;
}

void ReplayWriter::begin(std::FILE* out, const World& w, const std::string& mapName,
                         uint64_t seed, int every, const DisplayNames* names,
                         const std::string& mode, const std::string& extra) {
    out_ = out;
    every_ = every > 0 ? every : 1;
    std::string h = headerText(w, mapName, seed, every_, names, mode, extra);
    std::fwrite(h.data(), 1, h.size(), out_);
    frame(w);
}

std::string ReplayWriter::frameText(const World& w, bool full) {
    if (full) {
        last_.clear();
        lastExplored_.clear();
        lastVisible_.clear();
    }
    char fh[48];
    std::snprintf(fh, sizeof fh, "F %u %016llx\n", w.tick(), (unsigned long long)w.hash());
    std::string s = fh;
    const int n = w.numPlayers();
    lastExplored_.resize(size_t(n) + 1);
    lastVisible_.resize(size_t(n) + 1);
    for (int p = 1; p <= n; ++p) {
        const Player& P = w.player(p);
        char buf[160];
        std::snprintf(buf, sizeof buf, "P %d %d %d %d %d %d %d %d\n", p, P.stock[0], P.stock[1],
                      P.stock[2], P.stock[3], P.pop, P.popCap, P.defeated ? 1 : 0);
        s += buf;
        std::string v = rle(P.fog, 1), q = rle(P.fog, 2);
        if (v != lastVisible_[size_t(p)]) {
            s += "V " + std::to_string(p) + " " + v + "\n";
            lastVisible_[size_t(p)] = std::move(v);
        }
        if (q != lastExplored_[size_t(p)]) {
            s += "Q " + std::to_string(p) + " " + q + "\n";
            lastExplored_[size_t(p)] = std::move(q);
        }
    }
    std::unordered_map<EntityId, std::string> now;
    now.reserve(w.entities().size());
    for (auto& e : w.entities()) {
        std::string l = entityLine(e);
        auto it = last_.find(e.id);
        if (it == last_.end() || it->second != l) s += l + "\n";
        now.emplace(e.id, std::move(l));
    }
    std::vector<EntityId> gone;
    for (auto& [id, l] : last_)
        if (!now.count(id)) gone.push_back(id);
    std::sort(gone.begin(), gone.end());
    for (EntityId id : gone) s += "X " + std::to_string(id) + "\n";
    last_ = std::move(now);
    return s;
}

void ReplayWriter::frame(const World& w) {
    if (!out_ || lastFrameTick_ == w.tick()) return;
    lastFrameTick_ = w.tick();
    std::string s = frameText(w, false);
    std::fwrite(s.data(), 1, s.size(), out_);
}

void ReplayWriter::afterStep(const World& w) {
    // Night and convoy story lines (mission 4) as "T <tick> <line>", for
    // the view's light and the convoy's marks. Other story lines stay
    // out, so replays of other maps are as before.
    if (out_)
        for (auto& l : w.story()) {
            // Flood: the fords of mission 6 ("T <tick> flood <id> <0|1> ...").
            if (l.type != StoryType::Night && l.type != StoryType::Convoy &&
                l.type != StoryType::Flood)
                continue;
            std::fprintf(out_, "T %u %s %s\n", w.tick() - 1,
                         l.type == StoryType::Night    ? "night"
                         : l.type == StoryType::Convoy ? "convoy"
                                                       : "flood",
                         l.text.c_str());
        }
    if (w.tick() % uint32_t(every_) == 0) frame(w);
}

void ReplayWriter::command(const Command& c) {
    if (!out_) return;
    std::string u;
    for (EntityId id : c.units) {
        if (!u.empty()) u += ',';
        u += std::to_string(id);
    }
    if (u.empty()) u = "-";
    std::fprintf(out_, "C %u %u %u %u %s %d %d %u %u %d\n", c.tick, unsigned(c.player), c.seq,
                 unsigned(c.type), u.c_str(), c.x, c.y, c.target, unsigned(c.kind),
                 c.queue ? 1 : 0);
}

void ReplayWriter::end(const World& w) {
    if (!out_) return;
    frame(w);
    // " stalemate=1": the free-for-all stalemate rule ended it
    // (World::endStalemate); absent otherwise, so older lines are equal.
    // " conceded=2[,3]": who conceded, in order (round 6); absent if
    // nobody did.
    std::fprintf(out_, "end tick=%u winner=%d hash=%016llx%s%s\n", w.tick(), w.winner(),
                 (unsigned long long)w.hash(), w.stalemate() ? " stalemate=1" : "",
                 w.concededText().c_str());
    std::fflush(out_);
}

}  // namespace rts
