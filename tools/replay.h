// Replay export for the browser viewer (docs/REPLAY-FORMAT.txt). Not
// part of the sim: it only reads a const World and writes text lines.
#pragma once
#include <cstdint>
#include <cstdio>
#include <map>
#include <string>
#include <unordered_map>
#include <vector>

#include "rts/world.h"

namespace rts {

// Display names (data/names-*.txt): key -> name, plus [setting] values.
struct DisplayNames {
    std::map<std::string, std::string> names;
    bool load(const std::string& path, std::string& err);
};

class ReplayWriter {
public:
    // Writes the header (meta, kinds, names, map). `every` = ticks between
    // frames. `out` must stay open until end(); the writer does not own it.
    void begin(std::FILE* out, const World& w, const std::string& mapName, uint64_t seed,
               int every, const DisplayNames* names, const std::string& mode,
               const std::string& extra = "");
    // Call after each world.step(); writes a frame every `every` ticks.
    void afterStep(const World& w);
    // Force a frame for the current tick (used for the first and last).
    void frame(const World& w);
    // Records a command (live play, for a command log inside the replay).
    void command(const Command& c);
    void end(const World& w);

    // The header lines (everything before the first frame).
    static std::string headerText(const World& w, const std::string& mapName, uint64_t seed,
                                  int every, const DisplayNames* names, const std::string& mode,
                                  const std::string& extra = "");

    // One frame as text (for the live server: same lines as in a file).
    // full = list every entity (a keyframe for a newly joined viewer).
    std::string frameText(const World& w, bool full);

private:
    std::FILE* out_ = nullptr;
    int every_ = 10;
    uint32_t lastFrameTick_ = UINT32_MAX;
    std::unordered_map<EntityId, std::string> last_;  // last E line per id
    std::vector<std::string> lastExplored_;
    std::vector<std::string> lastVisible_;
};

}  // namespace rts
