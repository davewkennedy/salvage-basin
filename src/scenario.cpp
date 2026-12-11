// Scenario triggers (rts/scenario.h, SDD section 12): the map-file
// parser for scenario lines and World's trigger runner. Integer maths
// only; triggers run in file order each tick, after the units and
// buildings and before fog and the victory check.
#include <algorithm>
#include <cstdio>
#include <cstdlib>

#include "rts/scenario.h"
#include "rts/world.h"

namespace rts {

namespace {

constexpr uint32_t NEVER = 0xffffffffu;

bool toInt(const std::string& s, int32_t& v) {
    if (s.empty() || s.size() > 11) return false;
    char* end = nullptr;
    long long r = std::strtoll(s.c_str(), &end, 10);
    if (!end || *end != '\0' || r < -10000000 || r > 10000000) return false;
    v = int32_t(r);
    return true;
}

bool toCmp(const std::string& s, Cmp& c) {
    if (s == ">=") c = Cmp::Ge;
    else if (s == "<=") c = Cmp::Le;
    else if (s == "==" || s == "=") c = Cmp::Eq;
    else if (s == ">") c = Cmp::Gt;
    else if (s == "<") c = Cmp::Lt;
    else if (s == "!=") c = Cmp::Ne;
    else return false;
    return true;
}

bool cmpHolds(int32_t a, Cmp c, int32_t b) {
    switch (c) {
        case Cmp::Ge: return a >= b;
        case Cmp::Le: return a <= b;
        case Cmp::Eq: return a == b;
        case Cmp::Gt: return a > b;
        case Cmp::Lt: return a < b;
        case Cmp::Ne: return a != b;
    }
    return false;
}

// Resource: a name from [resources] (res_a..) or 0..3. Names are checked
// against the data later; here only the index form and res_x.
bool toRes(const std::string& s, int& r) {
    if (s.size() == 1 && s[0] >= '0' && s[0] < char('0' + NUM_RES)) {
        r = s[0] - '0';
        return true;
    }
    if (s.size() == 5 && s.rfind("res_", 0) == 0 && s[4] >= 'a' && s[4] < char('a' + NUM_RES)) {
        r = s[4] - 'a';
        return true;
    }
    return false;
}

// The text of a line after its first n words, as written.
std::string restAfter(const std::string& raw, int n) {
    size_t i = 0;
    for (int k = 0; k < n; ++k) {
        while (i < raw.size() && (raw[i] == ' ' || raw[i] == '\t')) ++i;
        while (i < raw.size() && raw[i] != ' ' && raw[i] != '\t') ++i;
    }
    while (i < raw.size() && (raw[i] == ' ' || raw[i] == '\t')) ++i;
    std::string s = raw.substr(i);
    while (!s.empty() && (s.back() == ' ' || s.back() == '\t' || s.back() == '\r')) s.pop_back();
    return s;
}

int32_t secs(int32_t s) { return s * TICKS_PER_SEC; }

}  // namespace

bool parseScenarioLine(const std::vector<std::string>& w, const std::string& raw, int line,
                       ScenarioDef& sc, std::string& err, bool& known) {
    known = true;
    const std::string& k = w[0];
    auto bad = [&](const std::string& m) {
        err = m;
        return false;
    };
    if (k == "title") {
        sc.present = true;
        sc.title = restAfter(raw, 1);
        if (sc.title.empty()) return bad("title needs a text");
        return true;
    }
    if (k == "leash") {
        sc.present = true;
        ScenarioDef::Leash l;
        if (w.size() != 6) return bad("expected 'leash <player> <x0> <y0> <x1> <y1>'");
        try {
            l.player = std::stoi(w[1]);
            l.x0 = std::stoi(w[2]);
            l.y0 = std::stoi(w[3]);
            l.x1 = std::stoi(w[4]);
            l.y1 = std::stoi(w[5]);
        } catch (...) {
            return bad("expected 'leash <player> <x0> <y0> <x1> <y1>'");
        }
        if (l.player < 1 || l.x1 < l.x0 || l.y1 < l.y0 || l.x0 < 0 || l.y0 < 0)
            return bad("leash: a player 1+ and a rectangle x0 <= x1, y0 <= y1");
        sc.leashes.push_back(l);
        return true;
    }
    if (k == "night") {
        sc.present = true;
        if (w.size() != 1) return bad("expected 'night'");
        sc.night = true;
        return true;
    }
    if (k == "dawn") {
        sc.present = true;
        int32_t v;
        if (w.size() != 2 || !toInt(w[1], v) || v < 1 || v > 36000)
            return bad("expected 'dawn <seconds 1..36000>'");
        sc.dawnTicks = secs(v);
        return true;
    }
    if (k == "convoy") {
        sc.present = true;
        int32_t v;
        if (w.size() < 3 || w.size() > 4 || !toInt(w[1], v) || v < 1)
            return bad("expected 'convoy <player> <what> [<name>]'");
        sc.convoyPlayer = v;
        sc.convoyWhat = w[2];
        sc.convoyName = w.size() == 4 ? w[3] : "";
        return true;
    }
    if (k == "ford") {
        sc.present = true;
        ScenarioDef::Ford f;
        int32_t a[4];
        if (w.size() < 7 || !toInt(w[2], a[0]) || !toInt(w[3], a[1]) || !toInt(w[4], a[2]) ||
            !toInt(w[5], a[3]))
            return bad("expected 'ford <id> <x0> <y0> <x1> <y1> <name>'");
        f.id = w[1];
        f.x0 = std::min(a[0], a[2]);
        f.x1 = std::max(a[0], a[2]);
        f.y0 = std::min(a[1], a[3]);
        f.y1 = std::max(a[1], a[3]);
        f.name = restAfter(raw, 6);
        if (f.x0 < 0 || f.y0 < 0) return bad("ford: tiles must be 0 or more");
        for (auto& o : sc.fords)
            if (o.id == f.id) return bad("duplicate ford id '" + f.id + "'");
        sc.fords.push_back(f);
        return true;
    }
    if (k == "zone") {
        sc.present = true;
        ScenarioDef::Zone z;
        int32_t a[4];
        if (w.size() < 7 || !toInt(w[2], a[0]) || !toInt(w[3], a[1]) || !toInt(w[4], a[2]) ||
            !toInt(w[5], a[3]))
            return bad("expected 'zone <id> <x0> <y0> <x1> <y1> <name>'");
        z.id = w[1];
        z.x0 = std::min(a[0], a[2]);
        z.x1 = std::max(a[0], a[2]);
        z.y0 = std::min(a[1], a[3]);
        z.y1 = std::max(a[1], a[3]);
        z.name = restAfter(raw, 6);
        if (z.x0 < 0 || z.y0 < 0) return bad("zone: tiles must be 0 or more");
        for (auto& o : sc.zones)
            if (o.id == z.id) return bad("duplicate zone id '" + z.id + "'");
        sc.zones.push_back(z);
        return true;
    }
    if (k == "tide") {
        sc.present = true;
        int32_t a[3];
        if (w.size() != 4 || !toInt(w[1], a[0]) || !toInt(w[2], a[1]) || !toInt(w[3], a[2]) ||
            a[0] < 21 || a[1] < 21 || a[2] < 21 || a[0] > 36000 || a[1] > 36000 || a[2] > 36000)
            return bad("expected 'tide <first s> <high s> <low s>' (each 21..36000)");
        sc.tideFirst = secs(a[0]);
        sc.tideHigh = secs(a[1]);
        sc.tideLow = secs(a[2]);
        return true;
    }
    if (k == "victory") {
        sc.present = true;
        if (w.size() != 2 || (w[1] != "standard" && w[1] != "none"))
            return bad("expected 'victory standard' or 'victory none'");
        sc.standardVictory = w[1] == "standard";
        return true;
    }
    if (k == "trigger") {
        sc.present = true;
        TriggerDef t;
        t.line = line;
        const char* use = "expected 'trigger <id> [every <seconds>] [hold <seconds>]'";
        if (w.size() != 2 && w.size() != 4 && w.size() != 6) return bad(use);
        t.id = w[1];
        for (auto& o : sc.triggers)
            if (o.id == t.id) return bad("duplicate trigger id '" + t.id + "'");
        for (size_t i = 2; i + 1 < w.size(); i += 2) {
            int32_t s;
            if (w[i] != "every" && w[i] != "hold") return bad(use);
            if ((w[i] == "every" ? t.everyTicks : t.holdTicks) != 0) return bad(use);
            if (!toInt(w[i + 1], s) || s < 1 || s > 36000) return bad(w[i] + ": 1..36000 seconds");
            (w[i] == "every" ? t.everyTicks : t.holdTicks) = secs(s);
        }
        sc.triggers.push_back(t);
        return true;
    }
    if (k == "when") {
        if (sc.triggers.empty()) return bad("'when' before any 'trigger'");
        TrigCond c;
        if (w.size() < 2) return bad("'when' needs a condition");
        const std::string& t = w[1];
        int32_t v;
        if (t == "time") {
            c.type = CondType::Time;
            if (w.size() != 4 || !toCmp(w[2], c.cmp) || !toInt(w[3], v) || v < 0)
                return bad("expected 'when time <cmp> <seconds>'");
            c.n = secs(v);
        } else if (t == "units" || t == "buildings" || t == "lost") {
            c.type = t == "units" ? CondType::Units : t == "buildings" ? CondType::Buildings
                                                                       : CondType::Lost;
            if (w.size() != 6 || !toInt(w[2], v) || !toCmp(w[4], c.cmp) || !toInt(w[5], c.n))
                return bad("expected 'when " + t + " <player> <what> <cmp> <n>'");
            c.player = v;
            c.what = w[3];
        } else if (t == "area" || t == "seen") {
            c.type = CondType::Area;
            c.seen = t == "seen";
            int32_t a[5];
            c.n = 1;
            if ((w.size() != 8 && w.size() != 10) || !toInt(w[2], a[0]) || !toInt(w[4], a[1]) ||
                !toInt(w[5], a[2]) || !toInt(w[6], a[3]) || !toInt(w[7], a[4]) ||
                (w.size() == 10 && (!toCmp(w[8], c.cmp) || !toInt(w[9], c.n))))
                return bad("expected 'when " + t + " <player> <what> <x0> <y0> <x1> <y1> [<cmp> <n>]'");
            c.player = a[0];
            c.what = w[3];
            c.x0 = std::min(a[1], a[3]);
            c.x1 = std::max(a[1], a[3]);
            c.y0 = std::min(a[2], a[4]);
            c.y1 = std::max(a[2], a[4]);
        } else if (t == "stock" || t == "gathered") {
            c.type = t == "stock" ? CondType::Stock : CondType::Gathered;
            if (w.size() != 6 || !toInt(w[2], v) || !toRes(w[3], c.res) || !toCmp(w[4], c.cmp) ||
                !toInt(w[5], c.n))
                return bad("expected 'when " + t + " <player> <res_a..res_d|0..3> <cmp> <n>'");
            c.player = v;
        } else if (t == "fired") {
            c.type = CondType::Fired;
            if (w.size() != 3 && w.size() != 4) return bad("expected 'when fired [!]<id> [<seconds>]'");
            c.ref = w[2];
            c.neg = !c.ref.empty() && c.ref[0] == '!';
            if (c.neg) c.ref.erase(0, 1);
            if (c.ref.empty()) return bad("expected 'when fired [!]<id> [<seconds>]'");
            c.n = 0;
            if (w.size() == 4) {
                if (!toInt(w[3], v) || v < 0) return bad("fired: seconds must be >= 0");
                c.n = secs(v);
            }
        } else if (t == "flooded") {
            c.type = CondType::Flooded;
            if (w.size() != 3 || w[2] == "!" || w[2].empty())
                return bad("expected 'when flooded [!]<ford id>'");
            c.neg = w[2][0] == '!';
            c.ref = c.neg ? w[2].substr(1) : w[2];
        } else if (t == "convoy") {
            // "convoy due": the convoy is halted and its press-on time has
            // come (mission 4: it presses on, raiders or not).
            c.type = CondType::ConvoyDue;
            if (w.size() != 3 || w[2] != "due") return bad("expected 'when convoy due'");
        } else if (t == "held") {
            // "held <player> <x0> <y0> <x1> <y1>": that player has a
            // soldier there and nobody else has a unit there (player 0:
            // nobody holds it, empty or contested). Mission 9.
            c.type = CondType::Held;
            int32_t a[5];
            if (w.size() != 7 || !toInt(w[2], a[0]) || !toInt(w[3], a[1]) || !toInt(w[4], a[2]) ||
                !toInt(w[5], a[3]) || !toInt(w[6], a[4]) || a[0] < 0)
                return bad("expected 'when held <player|0> <x0> <y0> <x1> <y1>'");
            c.player = a[0];
            c.x0 = std::min(a[1], a[3]);
            c.x1 = std::max(a[1], a[3]);
            c.y0 = std::min(a[2], a[4]);
            c.y1 = std::max(a[2], a[4]);
        } else if (t == "flag") {
            c.type = CondType::Flag;
            if (w.size() != 3 || w[2] == "!" || w[2].empty()) return bad("expected 'when flag [!]<name>'");
            c.n = w[2][0] == '!' ? 0 : 1;
            c.ref = c.n ? w[2] : w[2].substr(1);
        } else {
            return bad("unknown condition '" + t + "'");
        }
        sc.triggers.back().when.push_back(c);
        return true;
    }
    if (k == "do") {
        if (sc.triggers.empty()) return bad("'do' before any 'trigger'");
        if (w.size() < 2) return bad("'do' needs an action");
        TrigAct a;
        const std::string& t = w[1];
        int32_t v[6];
        auto ints = [&](size_t from, size_t n) {
            if (w.size() < from + n) return false;
            for (size_t i = 0; i < n; ++i)
                if (!toInt(w[from + i], v[i])) return false;
            return true;
        };
        if (t == "message") {
            a.type = ActType::Message;
            a.text = restAfter(raw, 2);
            if (a.text.empty()) return bad("message needs a text");
        } else if (t == "objective") {
            a.type = ActType::Objective;
            if (w.size() < 4) return bad("expected 'do objective <id> <text>'");
            a.id = w[2];
            a.text = restAfter(raw, 3);
        } else if (t == "complete" || t == "fail" || t == "unmark") {
            a.type = t == "complete" ? ActType::Complete : t == "fail" ? ActType::Fail
                                                                       : ActType::Unmark;
            if (w.size() != 3) return bad("expected 'do " + t + " <id>'");
            a.id = w[2];
        } else if (t == "spawn") {
            a.type = ActType::Spawn;
            if (!(w.size() == 6 || w.size() == 7) || !ints(3, w.size() - 3))
                return bad("expected 'do spawn <kind> <owner> <x> <y> [count]'");
            a.kind = w[2];
            a.player = v[0];
            a.x0 = v[1];
            a.y0 = v[2];
            a.n = w.size() == 7 ? v[3] : 1;
            if (a.n < 1 || a.n > 50) return bad("spawn count: 1..50");
        } else if (t == "reveal") {
            a.type = ActType::Reveal;
            if (!(w.size() == 7 || w.size() == 8) || !ints(2, w.size() - 2))
                return bad("expected 'do reveal <player> <x0> <y0> <x1> <y1> [seconds]'");
            a.player = v[0];
            a.x0 = std::min(v[1], v[3]);
            a.x1 = std::max(v[1], v[3]);
            a.y0 = std::min(v[2], v[4]);
            a.y1 = std::max(v[2], v[4]);
            a.n = secs(w.size() == 8 ? v[5] : 10);
        } else if (t == "give") {
            a.type = ActType::Give;
            if (w.size() != 5 || !toInt(w[2], v[0]) || !toRes(w[3], a.res) || !toInt(w[4], a.n))
                return bad("expected 'do give <player> <res> <n>'");
            a.player = v[0];
        } else if (t == "send") {
            a.type = ActType::Send;
            if ((w.size() != 5 && w.size() != 6) || !ints(2, 3))
                return bad("expected 'do send <player> <x> <y> [<what>]'");
            a.player = v[0];
            a.x0 = v[1];
            a.y0 = v[2];
            a.kind = w.size() == 6 ? w[5] : "army";
        } else if (t == "mark") {
            a.type = ActType::Mark;
            if (w.size() < 5 || !toInt(w[3], v[0]) || !toInt(w[4], v[1]))
                return bad("expected 'do mark <id> <x> <y> <text>'");
            a.id = w[2];
            a.x0 = v[0];
            a.y0 = v[1];
            a.text = restAfter(raw, 5);
        } else if (t == "stop") {
            a.type = ActType::Stop;
            if (w.size() != 3 && w.size() != 4) return bad("expected 'do stop <player> [<what>]'");
            if (!toInt(w[2], v[0])) return bad("expected 'do stop <player> [<what>]'");
            a.player = v[0];
            a.kind = w.size() == 4 ? w[3] : "army";
        } else if (t == "halt") {
            a.type = ActType::Halt;
            if (w.size() < 6 || !toInt(w[2], v[0]) || !toInt(w[4], v[1]) || v[1] < 1 || v[1] > 3600)
                return bad("expected 'do halt <player> <what> <seconds 1..3600> <reason>'");
            a.player = v[0];
            a.kind = w[3];
            a.n = secs(v[1]);
            a.text = restAfter(raw, 5);
        } else if (t == "go") {
            a.type = ActType::Go;
            if ((w.size() != 5 && w.size() != 6) || !ints(2, 3))
                return bad("expected 'do go <player> <x> <y> [<what>]'");
            a.player = v[0];
            a.x0 = v[1];
            a.y0 = v[2];
            a.kind = w.size() == 6 ? w[5] : "army";
        } else if (t == "storm") {
            a.type = ActType::Storm;
            if (w.size() != 4 || !ints(2, 2) || v[0] < 0 || v[0] > 600 || v[1] < 1 || v[1] > 600)
                return bad("expected 'do storm <warning seconds 0..600> <seconds 1..600>'");
            a.x0 = secs(v[0]);
            a.n = secs(v[1]);
        } else if (t == "convert") {
            a.type = ActType::Convert;
            if ((w.size() != 8 && w.size() != 9) || !ints(2, 6))
                return bad("expected 'do convert <from> <to> <x0> <y0> <x1> <y1> [<what>]'");
            a.player = v[0];
            a.n = v[1];
            a.x0 = std::min(v[2], v[4]);
            a.x1 = std::max(v[2], v[4]);
            a.y0 = std::min(v[3], v[5]);
            a.y1 = std::max(v[3], v[5]);
            a.kind = w.size() == 9 ? w[8] : "any";
        } else if (t == "flood" || t == "drain") {
            a.type = t == "flood" ? ActType::Flood : ActType::Drain;
            // "next=<s>": when the script will turn it again (the view's
            // countdown and warning; mission 10). None = for good.
            if (w.size() == 4 && w[3].rfind("next=", 0) == 0 && toInt(w[3].substr(5), v[0]) && v[0] > 0)
                a.n = v[0] * TICKS_PER_SEC;
            else if (w.size() != 3)
                return bad("expected 'do " + t + " <ford id> [next=<seconds>]'");
            a.id = w[2];
        } else if (t == "win" || t == "lose") {
            a.type = t == "win" ? ActType::Win : ActType::Lose;
            if (w.size() != 3 || !toInt(w[2], v[0])) return bad("expected 'do " + t + " <player>'");
            a.player = v[0];
        } else {
            return bad("unknown action '" + t + "'");
        }
        sc.triggers.back().acts.push_back(a);
        return true;
    }
    known = false;
    return bad("not a scenario line");
}

// ------------------------------------------------------------ World side

bool World::resolveScenario(std::string& err) {
    firedAt_.assign(scen_.triggers.size(), NEVER);
    holdSince_.assign(scen_.triggers.size(), NEVER);
    if (!scen_.present) return true;
    const GameData& D = *data_;
    const int np = numPlayers();
    // Fords: the open tiles of each rectangle are the ones that flood.
    if (scen_.tideHigh > 0 && scen_.fords.empty()) {
        err = "'tide' needs at least one 'ford'";
        return false;
    }
    fordUp_.assign(scen_.fords.size(), 0);
    fordNext_.assign(scen_.fords.size(), 0);
    zoneHolder_.assign(scen_.zones.size(), 0);
    fordTiles_.assign(scen_.fords.size(), {});
    for (size_t i = 0; i < scen_.fords.size(); ++i) {
        const auto& f = scen_.fords[i];
        if (f.x1 >= grid_.w || f.y1 >= grid_.h) {
            err = "ford '" + f.id + "' runs off the map";
            return false;
        }
        for (int y = f.y0; y <= f.y1; ++y)
            for (int x = f.x0; x <= f.x1; ++x)
                if (grid_.terrain[size_t(grid_.idx(x, y))] == T_OPEN)
                    fordTiles_[i].push_back(grid_.idx(x, y));
    }
    tideNext_ = uint32_t(scen_.tideFirst);
    auto fail = [&](const TriggerDef& t, const std::string& m) {
        err = "trigger '" + t.id + "' (line " + std::to_string(t.line) + "): " + m;
        return false;
    };
    auto what = [&](const std::string& s, int& out) {
        if (s == "any") out = WHAT_ANY;
        else if (s == "army") out = WHAT_ARMY;
        else if (s == "worker") out = WHAT_WORKER;
        else if (s == "building") out = WHAT_BUILDING;
        else {
            out = D.find(s);
            if (out < 0) return false;
        }
        return true;
    };
    for (auto& t : scen_.triggers) {
        for (auto& c : t.when) {
            usesGathered_ |= c.type == CondType::Gathered;
            if (c.type == CondType::Flooded) {
                for (size_t i = 0; i < scen_.fords.size(); ++i)
                    if (scen_.fords[i].id == c.ref) c.refIndex = int(i);
                if (c.refIndex < 0) return fail(t, "no ford '" + c.ref + "'");
                continue;
            }
            if (c.type != CondType::Time && c.type != CondType::Fired && c.type != CondType::Flag &&
                c.type != CondType::ConvoyDue &&
                // Player 0 (nature) for "held" (nobody) and "area" (the
                // nodes left somewhere: mission 5's home heaps).
                (c.player < (c.type == CondType::Held || c.type == CondType::Area ? 0 : 1) || c.player > np))
                return fail(t, "no player " + std::to_string(c.player));
            if (!c.what.empty() && !what(c.what, c.whatKind))
                return fail(t, "unknown kind '" + c.what + "'");
            if (c.type == CondType::Fired) {
                for (size_t i = 0; i < scen_.triggers.size(); ++i)
                    if (scen_.triggers[i].id == c.ref) c.refIndex = int(i);
                if (c.refIndex < 0) return fail(t, "no trigger '" + c.ref + "'");
            }
        }
        for (auto& a : t.acts) {
            bool needsPlayer = a.type == ActType::Spawn || a.type == ActType::Reveal ||
                               a.type == ActType::Give || a.type == ActType::Send ||
                               a.type == ActType::Stop || a.type == ActType::Halt ||
                               a.type == ActType::Go || a.type == ActType::Convert ||
                               a.type == ActType::Win || a.type == ActType::Lose;
            if (needsPlayer && (a.player < 1 || a.player > np))
                return fail(t, "no player " + std::to_string(a.player));
            if (a.type == ActType::Spawn) {
                a.kindIndex = D.find(a.kind);
                if (a.kindIndex < 0) return fail(t, "unknown kind '" + a.kind + "'");
                if (D.kinds[size_t(a.kindIndex)].isNode())
                    return fail(t, "cannot spawn a resource node");
            }
            if (a.type == ActType::Convert && (a.n < 1 || a.n > np || a.n == a.player))
                return fail(t, "convert: no player " + std::to_string(a.n) + " to change to");
            if (a.type == ActType::Flood || a.type == ActType::Drain) {
                a.res = -1;  // the ford's index
                for (size_t i = 0; i < scen_.fords.size(); ++i)
                    if (scen_.fords[i].id == a.id) a.res = int(i);
                if (a.res < 0) return fail(t, "no ford '" + a.id + "'");
            }
            if ((a.type == ActType::Send || a.type == ActType::Stop || a.type == ActType::Halt ||
                 a.type == ActType::Go || a.type == ActType::Convert) &&
                !what(a.kind, a.kindIndex))
                return fail(t, "unknown kind '" + a.kind + "'");
        }
    }
    return true;
}

int32_t World::lost(int p, int kind) const {
    if (p < 1 || p >= int(lost_.size()) || kind < 0 || kind >= int(lost_[size_t(p)].size()))
        return 0;
    return lost_[size_t(p)][size_t(kind)];
}

bool World::whatMatches(int what, const Entity& e) const {
    const KindDef& kd = data_->kinds[e.kind];
    switch (what) {
        case WHAT_ANY: return !kd.isNode();
        case WHAT_ARMY: return kd.isUnit() && kd.carry == 0;
        case WHAT_WORKER: return kd.isUnit() && kd.carry > 0;
        case WHAT_BUILDING: return kd.isBuilding();
        default: return int(e.kind) == what;
    }
}

bool World::condHolds(const TrigCond& c) const {
    switch (c.type) {
        case CondType::Time: return cmpHolds(int32_t(tick_), c.cmp, c.n);
        case CondType::Units:
        case CondType::Buildings: {
            int32_t n = 0;
            for (auto& e : ents_) {
                if (!e.alive || e.owner != c.player || !whatMatches(c.whatKind, e)) continue;
                const KindDef& kd = data_->kinds[e.kind];
                if (c.type == CondType::Units ? kd.isUnit() : (kd.isBuilding() && e.built)) ++n;
            }
            return cmpHolds(n, c.cmp, c.n);
        }
        case CondType::Area: {
            // Units by the tile they stand on, buildings by their centre
            // tile (foundations count: "build it here").
            int32_t n = 0;
            for (auto& e : ents_) {
                if (!e.alive || e.owner != c.player || !whatMatches(c.whatKind, e)) continue;
                int x = tileOf(e.pos.x), y = tileOf(e.pos.y);
                if (x < c.x0 || x > c.x1 || y < c.y0 || y > c.y1) continue;
                if (c.seen && !visible(1, x, y)) continue;
                ++n;
            }
            return cmpHolds(n, c.cmp, c.n);
        }
        case CondType::ConvoyDue:
            return convoyHalted_ && tick_ >= convoyPress_;
        case CondType::Held: {
            const int h = holderOf(c.x0, c.y0, c.x1, c.y1);
            return (h < 0 ? 0 : h) == c.player;
        }
        case CondType::Stock:
            return cmpHolds(players_[size_t(c.player)].stock[c.res], c.cmp, c.n);
        case CondType::Fired: {
            uint32_t at = firedAt_[size_t(c.refIndex)];
            // "!id" alone: never fired; "!id <s>": not in the last <s>.
            if (c.neg) return at == NEVER || (c.n > 0 && tick_ >= at + uint32_t(c.n));
            return at != NEVER && tick_ >= at + uint32_t(c.n);
        }
        case CondType::Flag: {
            bool set = std::find(scen_.flags.begin(), scen_.flags.end(), c.ref) != scen_.flags.end();
            return set == (c.n != 0);
        }
        case CondType::Gathered:
            return cmpHolds(players_[size_t(c.player)].gathered[c.res], c.cmp, c.n);
        case CondType::Flooded:
            return (fordUp_[size_t(c.refIndex)] != 0) != c.neg;
        case CondType::Lost: {
            int32_t n = 0;
            for (size_t k = 0; k < data_->kinds.size(); ++k) {
                Entity probe;
                probe.kind = uint16_t(k);
                if (whatMatches(c.whatKind, probe)) n += lost(c.player, int(k));
            }
            return cmpHolds(n, c.cmp, c.n);
        }
    }
    return false;
}

void World::doAction(const TrigAct& a) {
    const GameData& D = *data_;
    auto setObjective = [&](const std::string& id, int state, const std::string* text) {
        if (text && text->find("{gathered ") != std::string::npos) {
            bool have = false;
            for (auto& r : objRaw_)
                if (r.first == id) r.second = *text, have = true;
            if (!have) objRaw_.push_back({id, *text});
        }
        std::string shown;
        if (text) shown = expandObjective(*text);
        for (auto& r : objRaw_)
            if (r.first == id) shown = expandObjective(r.second);
        for (auto& o : objectives_)
            if (o.id == id) {
                o.state = state;
                if (!shown.empty()) o.text = shown;
                story_.push_back(o);
                return;
            }
        if (!text) return;  // completing an objective never given: ignored
        StoryLine o;
        o.type = StoryType::Objective;
        o.id = id;
        o.text = shown;
        o.state = state;
        objectives_.push_back(o);
        story_.push_back(o);
    };
    switch (a.type) {
        case ActType::Message: {
            StoryLine s;
            s.type = StoryType::Message;
            s.text = a.text;
            story_.push_back(s);
            break;
        }
        case ActType::Objective: setObjective(a.id, 0, &a.text); break;
        case ActType::Complete: setObjective(a.id, 1, nullptr); break;
        case ActType::Fail: setObjective(a.id, 2, nullptr); break;
        case ActType::Spawn: {
            const KindDef& kd = D.kinds[size_t(a.kindIndex)];
            int placed = 0;
            StoryLine made;
            made.type = StoryType::Spawn;
            // Nearest free spots to (x0,y0), ring by ring, row-major in a
            // ring: deterministic.
            for (int r = 0; r <= 12 && placed < a.n; ++r)
                for (int y = a.y0 - r; y <= a.y0 + r && placed < a.n; ++y)
                    for (int x = a.x0 - r; x <= a.x0 + r && placed < a.n; ++x) {
                        if (std::max(std::abs(x - a.x0), std::abs(y - a.y0)) != r) continue;
                        bool ok = true;
                        int s = kd.isUnit() ? 1 : kd.size;
                        for (int yy = y; yy < y + s && ok; ++yy)
                            for (int xx = x; xx < x + s && ok; ++xx) ok = grid_.passable(xx, yy);
                        if (ok && kd.isUnit()) {
                            // One unit per tile, so a squad does not stack.
                            for (auto& e : ents_)
                                if (e.alive && D.kinds[e.kind].isUnit() && tileOf(e.pos.x) == x &&
                                    tileOf(e.pos.y) == y)
                                    ok = false;
                        }
                        if (!ok) continue;
                        EntityId id = spawn(uint16_t(a.kindIndex), a.player, x, y, true);
                        made.id += (made.id.empty() ? "" : ",") + std::to_string(id);
                        ++placed;
                    }
            if (placed) story_.push_back(made);
            break;
        }
        case ActType::Reveal:
            reveals_.push_back({a.player, a.x0, a.y0, a.x1, a.y1, tick_ + uint32_t(a.n)});
            break;
        case ActType::Give: {
            int32_t& s = players_[size_t(a.player)].stock[a.res];
            s = std::max<int32_t>(0, s + a.n);
            break;
        }
        case ActType::Send: {
            Order o;
            o.type = OrderType::Move;
            o.x = std::clamp(a.x0, 0, grid_.w - 1);
            o.y = std::clamp(a.y0, 0, grid_.h - 1);
            for (auto& e : ents_)
                if (e.alive && e.owner == a.player && data_->kinds[e.kind].isUnit() &&
                    whatMatches(a.kindIndex, e)) {
                    // Already on its way there: leave it be (a trigger
                    // that repeats its send does not restart the walk).
                    if (e.order.type == OrderType::Move && e.order.x == o.x && e.order.y == o.y &&
                        (e.moving || e.needPath))
                        continue;
                    assignOrder(e, o, false);
                }
            break;
        }
        case ActType::Stop:
            for (auto& e : ents_)
                if (e.alive && e.owner == a.player && data_->kinds[e.kind].isUnit() &&
                    whatMatches(a.kindIndex, e) && e.order.type != OrderType::Idle) {
                    e.queue.clear();
                    stopMoving(e);
                    e.order = Order{};
                    e.moveGroup = 0;
                }
            break;
        case ActType::Mark: {
            StoryLine m;
            m.type = StoryType::Mark;
            m.id = a.id;
            m.text = a.text;
            m.x = a.x0;
            m.y = a.y0;
            marks_.erase(std::remove_if(marks_.begin(), marks_.end(),
                                        [&](const StoryLine& o) { return o.id == a.id; }),
                         marks_.end());
            marks_.push_back(m);
            story_.push_back(m);
            break;
        }
        case ActType::Unmark: {
            marks_.erase(std::remove_if(marks_.begin(), marks_.end(),
                                        [&](const StoryLine& o) { return o.id == a.id; }),
                         marks_.end());
            StoryLine m;
            m.type = StoryType::Unmark;
            m.id = a.id;
            story_.push_back(m);
            break;
        }
        case ActType::Storm:
            startStorm(uint32_t(a.x0), uint32_t(a.n));
            break;
        case ActType::Convert: {
            // Units by their tile, buildings by their centre tile (as
            // "area"); they keep their hp and start idle on the new side.
            bool any = false;
            for (auto& e : ents_) {
                if (!e.alive || e.owner != a.player || !whatMatches(a.kindIndex, e)) continue;
                const int x = tileOf(e.pos.x), y = tileOf(e.pos.y);
                if (x < a.x0 || x > a.x1 || y < a.y0 || y > a.y1) continue;
                e.owner = uint8_t(a.n);
                e.queue.clear();
                if (data_->kinds[e.kind].isUnit()) stopMoving(e);
                e.order = Order{};
                e.moveGroup = 0;
                e.trainQ.clear();
                any = true;
            }
            // Whoever was attacking them and is now on their side stops.
            if (any)
                for (auto& e : ents_) {
                    if (!e.alive || e.order.type != OrderType::Attack) continue;
                    const Entity* t = find(e.order.target);
                    if (t && t->owner == e.owner) {
                        stopMoving(e);
                        e.order = Order{};
                    }
                }
            break;
        }
        case ActType::Flood:
        case ActType::Drain: {
            const size_t i = size_t(a.res);
            const uint32_t next = a.n > 0 ? tick_ + uint32_t(a.n) : 0;
            const bool same = (fordUp_[i] != 0) == (a.type == ActType::Flood);
            if (same && next == fordNext_[i]) break;
            fordNext_[i] = next;  // not hashed: only what the view is told
            if (!same) setFord(i, a.type == ActType::Flood);
            StoryLine s;
            s.type = StoryType::Flood;
            s.id = scen_.fords[i].id;
            s.text = fordText(i);
            story_.push_back(s);
            break;
        }
        case ActType::Halt: {
            // Once per halt: the units stop, and the player is told why
            // and when they press on. Repeats while halted do nothing, so
            // orders the player gives the units meanwhile stand.
            if (convoyHalted_) break;
            // A halt soon after the last one ended (raiders flickering in
            // and out of sight at night) takes up the same countdown and
            // is not told again (Bill, playtest 4; round 5: 10 s was too short
            // at the Ash Steps, two lines 22 s apart, so 30 s).
            const bool again = convoyLastPress_ > tick_ &&
                               tick_ < convoyGoneAt_ + uint32_t(30 * TICKS_PER_SEC);
            convoyHalted_ = true;
            convoySince_ = again ? convoyLastSince_ : tick_;
            convoyPress_ = again ? convoyLastPress_ : tick_ + uint32_t(a.n);
            convoyReason_ = a.text;
            for (auto& e : ents_)
                if (e.alive && e.owner == a.player && data_->kinds[e.kind].isUnit() &&
                    whatMatches(a.kindIndex, e) && e.order.type != OrderType::Idle) {
                    e.queue.clear();
                    stopMoving(e);
                    e.order = Order{};
                    e.moveGroup = 0;
                }
            StoryLine c;
            c.type = StoryType::Convoy;
            c.text = convoyStateText();
            story_.push_back(c);
            if (again) break;
            StoryLine m;
            m.type = StoryType::Message;
            m.text = (!scen_.convoyName.empty() ? "The " + scen_.convoyName + " halt: "
                      : a.kind == "worker"      ? std::string("The {worker}s halt: ")
                                                : std::string("They halt: ")) +
                     a.text + ". They press on in " + std::to_string(a.n / TICKS_PER_SEC) +
                     " s, or sooner if the way is clear.";
            story_.push_back(m);
            break;
        }
        case ActType::Go: {
            if (convoyHalted_) {
                convoyHalted_ = false;
                convoyGoneAt_ = tick_;
                convoyLastSince_ = convoySince_;
                convoyLastPress_ = convoyPress_;
                convoySince_ = convoyPress_ = 0;
                convoyReason_.clear();
                StoryLine c;
                c.type = StoryType::Convoy;
                c.text = convoyStateText();
                story_.push_back(c);
            }
            Order o;
            o.type = OrderType::Move;
            o.x = std::clamp(a.x0, 0, grid_.w - 1);
            o.y = std::clamp(a.y0, 0, grid_.h - 1);
            for (auto& e : ents_)
                if (e.alive && e.owner == a.player && data_->kinds[e.kind].isUnit() &&
                    whatMatches(a.kindIndex, e) && e.order.type == OrderType::Idle)
                    assignOrder(e, o, false);
            break;
        }
        case ActType::Win:
            if (winner_ < 0) winner_ = a.player;
            break;
        case ActType::Lose:
            players_[size_t(a.player)].defeated = true;
            if (winner_ < 0 && numPlayers() == 1) winner_ = 0;
            // Player 1 (the one the story speaks to) lost among two or
            // more rivals: the mission is over with no winner, instead of
            // running on between the computer players (mission 5).
            if (winner_ < 0 && a.player == 1 && numPlayers() >= 3) winner_ = 0;
            break;
    }
}

// "leash" for a player with no computer player ("ai none"): what
// BasicAi does for its own army (src/ai.cpp), done by the sim. Every 8
// ticks, a soldier that chases a target out of the rectangle (2 tiles
// of slack), or idles outside it, walks back to the nearest tile inside.
// Moves given by "do send" are left alone. Mission 4: the ambushers
// stay by the road instead of following the escort off it.
void World::holdLeashes() {
    if (tick_ % 8 != 0) return;
    for (auto& L : scen_.leashes) {
        if (aiLevel(L.player) > 0) continue;  // BasicAi holds its own
        auto inside = [&](Vec2 p) {
            const int tx = tileOf(p.x), ty = tileOf(p.y);
            return tx >= L.x0 - 2 && tx <= L.x1 + 2 && ty >= L.y0 - 2 && ty <= L.y1 + 2;
        };
        for (auto& e : ents_) {
            if (!e.alive || e.owner != L.player || !whatMatches(WHAT_ARMY, e)) continue;
            bool back = false;
            if (e.order.type == OrderType::Attack) {
                const Entity* t = find(e.order.target);
                back = t && !inside(t->pos);
            } else if (e.order.type == OrderType::Idle) {
                back = !inside(e.pos);
            }
            if (!back) continue;
            Order o;
            o.type = OrderType::Move;
            o.x = std::clamp(tileOf(e.pos.x), L.x0, L.x1);
            o.y = std::clamp(tileOf(e.pos.y), L.y0, L.y1);
            assignOrder(e, o, false);
        }
    }
}

void World::runTriggers() {
    if (winner_ >= 0) return;
    if (!scen_.leashes.empty()) holdLeashes();
    reveals_.erase(std::remove_if(reveals_.begin(), reveals_.end(),
                                  [&](const Reveal& r) { return r.until <= tick_; }),
                   reveals_.end());
    if (tick_ == 0 && !scen_.title.empty()) {
        StoryLine s;
        s.type = StoryType::Title;
        s.text = scen_.title;
        story_.push_back(s);
    }
    if (tick_ == 0 && scen_.night) {
        StoryLine s;
        s.type = StoryType::Night;
        s.text = "dawn=" + std::to_string(scen_.dawnTicks);
        story_.push_back(s);
    }
    if (scen_.convoyPlayer > 0) {
        // The convoy: its members at the start; said again when one dies.
        if (tick_ == 0) {
            int k = WHAT_ANY;
            if (scen_.convoyWhat == "worker") k = WHAT_WORKER;
            else if (scen_.convoyWhat == "army") k = WHAT_ARMY;
            else if (scen_.convoyWhat != "any") k = data_->find(scen_.convoyWhat);
            for (auto& e : ents_)
                if (e.alive && e.owner == scen_.convoyPlayer && data_->kinds[e.kind].isUnit() &&
                    whatMatches(k, e))
                    convoyIds_.push_back(e.id);
        }
        size_t alive = 0;
        for (EntityId id : convoyIds_) alive += find(id) != nullptr;
        if (tick_ == 0 || alive != convoyAlive_) {
            convoyAlive_ = alive;
            StoryLine s;
            s.type = StoryType::Convoy;
            s.text = convoyIdsText();
            story_.push_back(s);
        }
    }
    if (!scen_.fords.empty()) runTide();
    if (!scen_.zones.empty() && tick_ % TICKS_PER_SEC == 0)
        for (size_t i = 0; i < scen_.zones.size(); ++i) {
            const auto& z = scen_.zones[i];
            const int h = holderOf(z.x0, z.y0, z.x1, z.y1);
            if (tick_ != 0 && h == zoneHolder_[i]) continue;
            zoneHolder_[i] = h;
            StoryLine s;
            s.type = StoryType::Zone;
            s.id = z.id;
            s.text = zoneText(i);
            story_.push_back(s);
        }
    for (size_t i = 0; i < scen_.triggers.size(); ++i) {
        const TriggerDef& t = scen_.triggers[i];
        uint32_t at = firedAt_[i];
        if (at != NEVER && (t.everyTicks == 0 || tick_ < at + uint32_t(t.everyTicks))) continue;
        bool ok = true;
        for (auto& c : t.when)
            if (!condHolds(c)) {
                ok = false;
                break;
            }
        if (t.holdTicks > 0) {
            if (!ok) {
                holdSince_[i] = NEVER;
                continue;
            }
            if (holdSince_[i] == NEVER) holdSince_[i] = tick_;
            if (tick_ < holdSince_[i] + uint32_t(t.holdTicks)) continue;
            holdSince_[i] = NEVER;
        }
        if (!ok) continue;
        firedAt_[i] = tick_;
        for (auto& a : t.acts) doAction(a);
        if (winner_ >= 0) break;
    }
    refreshObjectives();
}

void World::hashScenario(Hasher& h) const {
    for (uint32_t f : firedAt_) h.u32(f);
    for (size_t i = 0; i < holdSince_.size(); ++i)  // only "hold" triggers
        if (scen_.triggers[i].holdTicks > 0) h.u32(holdSince_[i]);
    h.u32(uint32_t(reveals_.size()));
    for (auto& r : reveals_) {
        h.i32(r.player);
        h.i32(r.x0);
        h.i32(r.y0);
        h.i32(r.x1);
        h.i32(r.y1);
        h.u32(r.until);
    }
    for (auto& per : lost_)
        for (int32_t v : per) h.i32(v);
    if (scen_.convoyPlayer > 0) {  // only maps with a convoy (mission 4)
        h.u32(convoyHalted_ ? 1u : 0u);
        h.u32(convoySince_);
        h.u32(convoyPress_);
        h.u32(convoyGoneAt_);
        h.u32(convoyLastSince_);
        h.u32(convoyLastPress_);
    }
    if (!scen_.fords.empty()) {  // only maps with fords (mission 6)
        for (uint8_t u : fordUp_) h.u32(u);
        h.u32(tideNext_);
    }
    if (usesGathered_)  // only maps whose triggers ask "when gathered"
        for (size_t p = 1; p < players_.size(); ++p)
            for (int r = 0; r < NUM_RES; ++r) h.i32(players_[p].gathered[r]);
}

// "{gathered <p> <res>}" in an objective's text is how much of that
// resource player p has brought home so far (mission 6's weir count,
// Bill round 5). An unknown resource name is left as written.
std::string World::expandObjective(const std::string& raw) const {
    std::string s = raw;
    size_t at = 0;
    while ((at = s.find("{gathered ", at)) != std::string::npos) {
        const size_t end = s.find('}', at);
        if (end == std::string::npos) break;
        char res[64] = {};
        int p = 0;
        int r = -1;
        if (std::sscanf(s.c_str() + at, "{gathered %d %63[^}]}", &p, res) == 2)
            for (int i = 0; i < NUM_RES; ++i)
                if (data_->resNames[size_t(i)] == res) r = i;
        if (r < 0 || p < 1 || p >= int(players_.size())) {
            at = end + 1;
            continue;
        }
        const std::string n = std::to_string(players_[size_t(p)].gathered[r]);
        s.replace(at, end + 1 - at, n);
        at += n.size();
    }
    return s;
}

// Once a second: an open objective with a live count says its new text
// when the count has moved (the view replaces it by id).
void World::refreshObjectives() {
    if (objRaw_.empty() || tick_ % TICKS_PER_SEC != 0) return;
    for (auto& r : objRaw_)
        for (auto& o : objectives_) {
            if (o.id != r.first || o.state != 0) continue;
            std::string t = expandObjective(r.second);
            if (t == o.text) continue;
            o.text = t;
            story_.push_back(o);
        }
}

// Fords and the tide (mission 6). At tick 0 every ford is said; 20 s
// before high water a warning; at high water every ford floods: its open
// tiles turn to water and units standing on them are swept away (player
// 1 is told how many). At low water the tiles are open again.
void World::runTide() {
    const uint32_t WARN = 20 * TICKS_PER_SEC;
    auto say = [&](size_t i) {
        StoryLine s;
        s.type = StoryType::Flood;
        s.id = scen_.fords[i].id;
        s.text = fordText(i);
        story_.push_back(s);
    };
    if (tick_ == 0)
        for (size_t i = 0; i < scen_.fords.size(); ++i) say(i);
    if (scen_.tideHigh <= 0 || tideNext_ == 0) return;
    const bool up = fordUp_[0] != 0;  // the tide moves every ford at once
    if (!up && tideNext_ > WARN && tick_ == tideNext_ - WARN) {
        StoryLine m;
        m.type = StoryType::Message;
        m.text = "The river is rising: high water at the fords in 20 s. Get off them!";
        story_.push_back(m);
    }
    if (tick_ != tideNext_) return;
    tideNext_ += uint32_t(up ? scen_.tideLow : scen_.tideHigh);
    // Said on the turn itself (Bill round 5: a map trigger on "every N"
    // drifted off the tide and said "the river falls" 10 s before high
    // water), with the times a player can plan by.
    auto clock = [](uint32_t ticks) {
        const uint32_t s = ticks / TICKS_PER_SEC;
        return std::to_string(s / 60) + ":" + (s % 60 < 10 ? "0" : "") + std::to_string(s % 60);
    };
    StoryLine m;
    m.type = StoryType::Message;
    m.text = up ? "The river falls: the fords are open for " + clock(uint32_t(scen_.tideLow)) +
                      ". High water again at " + clock(tideNext_) + "."
                : "High water: the fords are under for " + clock(uint32_t(scen_.tideHigh)) +
                      ". Low water at " + clock(tideNext_) + ".";
    story_.push_back(m);
    for (size_t i = 0; i < scen_.fords.size(); ++i) setFord(i, !up);
    for (size_t i = 0; i < scen_.fords.size(); ++i) say(i);
}

void World::setFord(size_t i, bool flood) {
    fordUp_[i] = flood ? 1 : 0;
    for (int t : fordTiles_[i]) grid_.terrain[size_t(t)] = flood ? T_WATER : T_OPEN;
    ++grid_.version;
    if (!flood) return;
    int took = 0;
    for (auto& e : ents_) {
        if (!e.alive || !data_->kinds[e.kind].isUnit()) continue;
        const int ti = grid_.idx(tileOf(e.pos.x), tileOf(e.pos.y));
        if (grid_.terrain[size_t(ti)] != T_WATER ||
            std::find(fordTiles_[i].begin(), fordTiles_[i].end(), ti) == fordTiles_[i].end())
            continue;
        took += e.owner == 1;
        kill(e);
    }
    if (took > 0) {
        StoryLine m;
        m.type = StoryType::Message;
        m.text = "The flood takes " + std::to_string(took) + " of ours" +
                 " at " + scen_.fords[i].name + ".";
        story_.push_back(m);
    }
}

// Who holds the tiles ("when held"): the one player with a soldier
// there and no other player with any unit there. 0 = nobody (empty, or
// no soldier), -1 = contested (more than one player's units).
int World::holderOf(int x0, int y0, int x1, int y1) const {
    int holder = 0;
    bool mixed = false, soldier = false;
    for (auto& e : ents_) {
        if (!e.alive || e.owner == 0 || !data_->kinds[e.kind].isUnit()) continue;
        int x = tileOf(e.pos.x), y = tileOf(e.pos.y);
        if (x < x0 || x > x1 || y < y0 || y > y1) continue;
        if (holder == 0) holder = e.owner;
        else if (e.owner != holder) mixed = true;
        soldier |= e.owner == holder && whatMatches(WHAT_ARMY, e);
    }
    if (mixed) return -1;
    return soldier ? holder : 0;
}

// "<id> <holder> <x0> <y0> <x1> <y1> <name>" (holder as holderOf).
std::string World::zoneText(size_t i) const {
    const auto& z = scen_.zones[i];
    return z.id + " " + std::to_string(zoneHolder_[i]) + " " + std::to_string(z.x0) + " " +
           std::to_string(z.y0) + " " + std::to_string(z.x1) + " " + std::to_string(z.y1) + " " +
           z.name;
}

std::string World::fordText(size_t i) const {
    const auto& f = scen_.fords[i];
    const uint32_t next = scen_.tideHigh > 0 ? tideNext_ : fordNext_[i];
    return f.id + " " + (fordUp_[i] ? "1" : "0") + " " + std::to_string(f.x0) + " " +
           std::to_string(f.y0) + " " + std::to_string(f.x1) + " " + std::to_string(f.y1) +
           " next=" + std::to_string(next) + " " + f.name;
}

bool World::inFord(int x, int y) const {
    for (auto& f : scen_.fords)
        if (x >= f.x0 && x <= f.x1 && y >= f.y0 && y <= f.y1) return true;
    return false;
}

std::string World::convoyIdsText() const {
    std::string s = "ids ";
    bool first = true;
    for (EntityId id : convoyIds_)
        if (find(id)) {
            s += (first ? "" : ",") + std::to_string(id);
            first = false;
        }
    return s;
}

std::string World::convoyStateText() const {
    if (!convoyHalted_) return "moving";
    return "halted since=" + std::to_string(convoySince_) + " press=" + std::to_string(convoyPress_) +
           " " + convoyReason_;
}

}  // namespace rts
