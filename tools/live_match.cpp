// One live match, tick by tick (see live_match.h). Moved out of
// tools/rts_live.cpp so the WebAssembly build runs the same code.
#include "live_match.h"

#include <algorithm>
#include <cstdlib>
#include <map>
#include <memory>
#include <sstream>

namespace rts {

bool parseLiveCmd(const std::string& line, Command& c) {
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

std::vector<int> parseAiLevels(const std::string& s) {
    std::vector<int> v;
    size_t a = 0;
    while (a <= s.size()) {
        size_t b = s.find(',', a);
        if (b == std::string::npos) b = s.size();
        int n = std::atoi(s.substr(a, b - a).c_str());
        v.push_back(n >= 1 && n <= 3 ? n : 0);
        a = b + 1;
    }
    return v;
}

std::vector<int> parseAiStyles(const std::string& s) {
    std::vector<int> v;
    if (s.empty()) return v;
    size_t a = 0;
    while (a <= s.size()) {
        size_t b = s.find(',', a);
        if (b == std::string::npos) b = s.size();
        v.push_back(std::max(-1, aiStyleFromText(s.substr(a, b - a))));
        a = b + 1;
    }
    return v;
}

std::string aiStyleLines(const std::vector<BasicAi>& ais) {
    std::string s;
    for (auto& ai : ais) {
        if (ai.style() <= AI_STYLE_PLAIN) continue;
        const AiStyleInfo& i = aiStyleInfo(ai.style());
        s += "pstyle " + std::to_string(ai.player()) + " " + i.id + " " + i.name + "|" + i.text + "\n";
    }
    return s;
}

std::vector<BasicAi> makeLiveAis(const World& w, uint64_t seed, int aiLevel,
                                 const std::vector<int>& aiLevels, const std::string& styles,
                                 bool mopUp) {
    const std::vector<int> st = parseAiStyles(styles);
    std::vector<BasicAi> ais;
    for (int p = 2; p <= w.numPlayers(); ++p) {
        if (w.aiLevel(p) <= 0) continue;  // "ai none" stays idle
        AiConfig cfg;
        cfg.level = aiLevel > 0 ? aiLevel : w.aiLevel(p);
        if (size_t(p - 2) < aiLevels.size() && aiLevels[size_t(p - 2)] > 0)
            cfg.level = aiLevels[size_t(p - 2)];
        int forced = -1;
        if (st.size() == 1) forced = st[0];
        else if (size_t(p - 2) < st.size()) forced = st[size_t(p - 2)];
        cfg.style = resolveAiStyle(w, p, cfg.level, seed, forced);
        cfg.mopUp = mopUp;
        ais.emplace_back(p, seed, cfg);
    }
    return ais;
}

std::string storyText(const World& w, bool all) {
    std::string s;
    auto line = [&](const StoryLine& l) {
        switch (l.type) {
            case StoryType::Title: s += "title " + l.text + "\n"; break;
            case StoryType::Message: s += "msg " + l.text + "\n"; break;
            case StoryType::Objective:
                s += "obj " + l.id + " " + std::to_string(l.state) + " " + l.text + "\n";
                break;
            case StoryType::Mark:
                s += "mark " + l.id + " " + std::to_string(l.x) + " " + std::to_string(l.y) + " " +
                     l.text + "\n";
                break;
            case StoryType::Unmark: s += "unmark " + l.id + "\n"; break;
            case StoryType::Spawn: s += "spawn " + l.id + "\n"; break;
            case StoryType::Night: s += "night " + l.text + "\n"; break;
            case StoryType::Convoy: s += "convoy " + l.text + "\n"; break;
            case StoryType::Flood: s += "flood " + l.text + "\n"; break;
            case StoryType::Zone: s += "zone " + l.text + "\n"; break;
            case StoryType::Conceded: s += "conceded " + l.id + " " + l.text + "\n"; break;
            case StoryType::Weather:
                s += "storm " + l.id + (l.id == "off" ? "" : " " + std::to_string(l.state)) + "\n";
                break;
        }
    };
    if (all) {
        s += "reset\n";
        if (!w.title().empty()) s += "title " + w.title() + "\n";
        if (w.night()) s += "night dawn=" + std::to_string(w.dawnTick()) + "\n";
        if (w.hasConvoy() && w.tick() > 0)
            s += "convoy " + w.convoyIdsText() + "\nconvoy " + w.convoyStateText() + "\n";
        // Fords: after tick 0 (tick 0's own story lines say them).
        if (w.tick() > 0)
            for (size_t i = 0; i < w.fordCount(); ++i) s += "flood " + w.fordText(i) + "\n";
        if (w.tick() > 0)
            for (size_t i = 0; i < w.zoneCount(); ++i) s += "zone " + w.zoneText(i) + "\n";
        for (auto p : w.conceded()) {
            std::string nm = w.playerName(p);
            s += "conceded " + std::to_string(p) + " " +
                 (nm.empty() ? "Player " + std::to_string(p) : nm) + "\n";
        }
        for (auto& o : w.objectives()) line(o);
        for (auto& m : w.marks()) line(m);
        if (w.stormPhase() != 0) {
            uint32_t left = w.stormChange() > w.tick() ? w.stormChange() - w.tick() : 0;
            s += std::string("storm ") + (w.stormPhase() == 1 ? "warn " : "on ") +
                 std::to_string(left / TICKS_PER_SEC) + "\n";
        }
    } else {
        for (auto& l : w.story()) line(l);
    }
    return s;
}

bool makeLiveWorld(const LiveSetup& s, World& w, std::string& err) {
    auto data = std::make_shared<GameData>();
    MapDef map;
    if (!GameData::loadFile(s.dataPath, *data, err) || !MapDef::loadFile(s.mapPath, map, err))
        return false;
    for (size_t a = 0; a < s.flags.size();) {
        size_t b = s.flags.find(',', a);
        if (b == std::string::npos) b = s.flags.size();
        if (b > a) map.scenario.flags.push_back(s.flags.substr(a, b - a));
        a = b + 1;
    }
    return World::create(data, map, s.seed, w, err);
}

// Same seed and map, the AI for players 2+, player 1's recorded commands
// at their ticks.
namespace {
// "F <tick> <hash>" from a frame line (drops anything after the hash).
std::string checkpoint(const std::string& f) {
    size_t a = f.find(' ', 2);
    return f.substr(0, a == std::string::npos ? f.size() : f.find(' ', a + 1)) + "\n";
}
}  // namespace

std::string compactLiveReplay(const std::string& text, uint32_t checkEvery) {
    std::istringstream in(text);
    std::string line, out = "RTSC 1\n", lastF;
    if (checkEvery < 1) checkEvery = 1;
    auto flushLast = [&] {
        if (!lastF.empty()) out += checkpoint(lastF);
        lastF.clear();
    };
    while (std::getline(in, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.rfind("meta ", 0) == 0 || line.rfind("C ", 0) == 0) {
            out += line + "\n";
        } else if (line.rfind("F ", 0) == 0) {
            unsigned t = 0;
            std::sscanf(line.c_str(), "F %u", &t);
            if (t % checkEvery == 0) {
                out += checkpoint(line);
                lastF.clear();
            } else {
                lastF = line;  // kept only if it turns out to be the last
            }
        } else if (line.rfind("end ", 0) == 0) {
            flushLast();
            out += line + "\n";
        }
    }
    flushLast();
    return out;
}

bool verifyLiveReplay(const std::string& text, const std::string& label, LiveSetup s,
                      std::string& result, std::string& warnings, std::FILE* expand) {
    int every = s.every;
    std::string mode = "live";
    std::istringstream in(text);
    std::string line, wantHash;
    std::vector<Command> cmds;
    uint32_t endTick = 0;
    std::map<uint32_t, uint64_t> frameHash;  // "F <tick> <hash>" lines
    size_t lineNo = 0, skipped = 0;
    char buf[512];
    // Round 3: a command line this build cannot use (unknown type from a
    // newer build, or malformed) is reported, not skipped silently.
    auto skip = [&](const std::string& why) {
        if (++skipped <= 5) {
            std::snprintf(buf, sizeof buf, "warning: %s line %zu: %s; command skipped\n",
                          label.c_str(), lineNo, why.c_str());
            warnings += buf;
        }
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
            auto ai = line.find(" ai=");
            if (ai != std::string::npos) {
                std::string v = line.substr(ai + 4, line.find(' ', ai + 4) - ai - 4);
                if (v.find(',') != std::string::npos) s.aiLevels = parseAiLevels(v);
                else s.aiLevel = std::atoi(v.c_str());
            }
            auto ev = line.find(" every=");
            if (ev != std::string::npos) every = std::max(1, std::atoi(line.c_str() + ev + 7));
            auto mo = line.find(" mode=");
            if (mo != std::string::npos) mode = line.substr(mo + 6);
            if (!mode.empty() && mode.back() == '\r') mode.pop_back();
            auto fl = line.find(" flags=");
            if (fl != std::string::npos) s.flags = line.substr(fl + 7, line.find(' ', fl + 7) - fl - 7);
            auto sty = line.find(" style=");
            if (sty != std::string::npos) {
                s.styles = line.substr(sty + 7, line.find(' ', sty + 7) - sty - 7);
                if (!s.styles.empty() && s.styles.back() == '\r') s.styles.pop_back();
            }
            if (line.find(" mopup=1") != std::string::npos) s.mopUp = true;
            auto m = line.find(" map=");
            if (m != std::string::npos) {
                std::string name = line.substr(m + 5, line.find(' ', m + 5) - m - 5);
                // A file name under maps/, whatever path the line gives
                // ("maps/campaign_1.txt" from an edited file was read as
                // maps/maps/...; "../x" must not leave maps/).
                name = name.substr(name.find_last_of("/\\") + 1);
                s.mapPath = "maps/" + name;
            }
        } else if (line.rfind("C ", 0) == 0) {
            Command c;
            unsigned tick, player, seq, type, target, kind;
            int x, y, q;
            std::vector<char> units(8192);
            if (std::sscanf(line.c_str(), "C %u %u %u %u %8191s %d %d %u %u %d", &tick, &player,
                            &seq, &type, units.data(), &x, &y, &target, &kind, &q) != 10) {
                skip("malformed command");
                continue;
            }
            if (type >= unsigned(NUM_CMD_TYPES)) {
                skip("unknown command type " + std::to_string(type) + " (made by a newer build?)");
                continue;
            }
            std::string cl = "cmd " + std::to_string(type) + " " + units.data() + " " +
                             std::to_string(x) + " " + std::to_string(y) + " " +
                             std::to_string(target) + " " + std::to_string(kind) + " " +
                             std::to_string(q);
            if (!parseLiveCmd(cl, c)) {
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
    // Without an end line (match killed), check up to the last frame.
    uint32_t last = endTick;
    if (wantHash.empty() && !frameHash.empty()) last = frameHash.rbegin()->first;
    if (last > MAX_REPLAY_TICKS) {
        // An edited file can claim tick 2000000000 and pin the re-run
        // for days (Bill S2); no real match is that long.
        result = "error: the replay claims a match of over " +
                 std::to_string(MAX_REPLAY_TICKS / TICKS_PER_SEC / 3600) + " hours (tick " +
                 std::to_string(last) + ")";
        return false;
    }
    World w;
    std::string err;
    if (!makeLiveWorld(s, w, err)) {
        result = "error: " + err;
        return false;
    }
    std::vector<BasicAi> ais = makeLiveAis(w, s.seed, s.aiLevel, s.aiLevels, s.styles, s.mopUp);
    ReplayWriter writer;
    DisplayNames names;
    if (expand) {
        std::string nerr;
        if (!names.load(s.namesPath, nerr)) names.names.clear();
        writer.begin(expand, w, s.mapPath.substr(s.mapPath.find_last_of('/') + 1), s.seed, every,
                     &names, mode, aiStyleLines(ais));
    }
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
        while (next < cmds.size() && cmds[next].tick == w.tick()) {
            if (expand) writer.command(cmds[next]);
            w.submit(cmds[next++]);
        }
        for (auto& ai : ais)
            for (auto& c : ai.think(w)) w.submit(c);
        w.step();
        if (expand) writer.afterStep(w);
        check();
    }
    if (expand) writer.end(w);
    char got[17];
    std::snprintf(got, sizeof got, "%016llx", (unsigned long long)w.hash());
    if (skipped > 5) {
        std::snprintf(buf, sizeof buf, "warning: %zu command lines skipped in all\n", skipped);
        warnings += buf;
    }
    bool ok = firstBad < 0 && checked > 0 && (wantHash.empty() || wantHash == got);
    std::string bad = firstBad >= 0 ? " first_mismatch_tick=" + std::to_string(firstBad) : "";
    std::snprintf(buf, sizeof buf,
                  "commands=%zu skipped=%zu frames_checked=%zu last_tick=%u end_hash=%s "
                  "rerun_hash=%s%s %s",
                  cmds.size(), skipped, checked, last,
                  wantHash.empty() ? "(none: match was cut off)" : wantHash.c_str(), got,
                  bad.c_str(), ok ? "MATCH" : "MISMATCH");
    result = buf;
    return ok;
}

void LiveMatch::block(const std::string& head, const std::string& body) {
    std::string s = head + "\n" + body;
    if (!s.empty() && s.back() != '\n') s += '\n';
    s += "@.\n";
    sink_(s);
}

bool LiveMatch::start(const LiveSetup& s, std::FILE* replay, Sink sink, std::string& err) {
    s_ = s;
    if (s_.every < 1) s_.every = 1;
    sink_ = std::move(sink);
    if (!makeLiveWorld(s_, w_, err)) return false;
    std::string nerr;
    if (!names_.load(s_.namesPath, nerr)) names_.names.clear();
    mapName_ = s_.mapPath.substr(s_.mapPath.find_last_of('/') + 1);
    rf_ = replay;
    // The AI level rides on the meta line's mode field: "mode=live ai=3".
    std::string mode = s_.aiLevel > 0 ? "live ai=" + std::to_string(s_.aiLevel) : "live";
    if (!s_.aiLevels.empty()) {
        mode = "live ai=";
        for (size_t i = 0; i < s_.aiLevels.size(); ++i)
            mode += (i ? "," : "") + std::to_string(s_.aiLevels[i]);
    }
    if (!s_.flags.empty()) mode += " flags=" + s_.flags;
    // Only a chosen personality rides in the meta line; the default is
    // the seed's pick, which verify makes again from the seed.
    if (!s_.styles.empty()) mode += " style=" + s_.styles;
    if (s_.mopUp) mode += " mopup=1";
    ais_ = makeLiveAis(w_, s_.seed, s_.aiLevel, s_.aiLevels, s_.styles, s_.mopUp);
    const std::string styleLines = aiStyleLines(ais_);
    file_.begin(rf_, w_, mapName_, s_.seed, s_.every, &names_, mode, styleLines);
    block("@H", ReplayWriter::headerText(w_, mapName_, s_.seed, s_.every, &names_, mode,
                                         styleLines));
    block("@K " + std::to_string(w_.tick()), stream_.frameText(w_, false));
    if (w_.hasScenario() || w_.hasWeather()) block("@T " + std::to_string(w_.tick()), storyText(w_, true));
    return true;
}

void LiveMatch::input(const std::string& l) {
    if (finished_) return;
    if (l == "quit") quit_ = true;
    else if (l == "full") wantKey_ = true;
    else if (l == "go" || l == "pause") {
        paused_ = l == "pause";
        block(std::string("@P ") + (paused_ ? "1" : "0"), "");
    } else {
        Command c;
        if (!parseLiveCmd(l, c)) {
            std::fprintf(stderr, "rts_live: bad command line: %s\n", l.c_str());
            return;
        }
        c.tick = w_.tick();
        c.player = 1;
        c.seq = seq_++;
        file_.command(c);
        w_.submit(c);
    }
}

void LiveMatch::tick() {
    if (finished_) return;
    if (paused_) {
        if (wantKey_) {
            ReplayWriter fresh;
            block("@K " + std::to_string(w_.tick()), fresh.frameText(w_, true));
            if (w_.hasScenario() || w_.hasWeather()) block("@T " + std::to_string(w_.tick()), storyText(w_, true));
            wantKey_ = false;
        }
        return;
    }
    for (auto& ai : ais_)
        for (auto& c : ai.think(w_)) w_.submit(c);
    w_.step();
    file_.afterStep(w_);
    {
        std::string ev;
        char buf[128];
        for (const Event& e : w_.events()) {
            if (e.player != 1) continue;
            std::snprintf(buf, sizeof buf, "%d %d %d %u %u %d %d %d %d\n", int(e.type),
                          int(e.cmd), int(e.reason), e.unit, e.target, e.a, e.b, e.c, e.d);
            ev += buf;
        }
        if (!ev.empty()) block("@V " + std::to_string(w_.tick() - 1), ev);
        if (!w_.story().empty()) block("@T " + std::to_string(w_.tick() - 1), storyText(w_, false));
    }
    if (w_.tick() % TICKS_PER_SEC == 0 && rf_) std::fflush(rf_);  // a killed match keeps its replay
    if (w_.tick() % uint32_t(s_.every) == 0 || w_.winner() >= 0) {
        std::string tk = std::to_string(w_.tick());
        if (wantKey_) {
            ReplayWriter fresh;
            block("@K " + tk, fresh.frameText(w_, true));
            if (w_.hasScenario() || w_.hasWeather()) block("@T " + tk, storyText(w_, true));
            wantKey_ = false;
        }
        block("@D " + tk, stream_.frameText(w_, false));
    }
}

std::string LiveMatch::finish() {
    char end[160];
    std::snprintf(end, sizeof end, "end tick=%u winner=%d hash=%016llx%s%s", w_.tick(),
                  w_.winner(), (unsigned long long)w_.hash(),
                  w_.stalemate() ? " stalemate=1" : "", w_.concededText().c_str());
    if (finished_) return end;
    finished_ = true;
    file_.end(w_);
    block("@E", end);
    return end;
}

}  // namespace rts
