// Weather (SDD section 13): dust storms and springs that refill. Both
// are map rules ("weather storms", "springs refill"); a scenario can
// also call a storm ("do storm"). Deterministic: the storm schedule has
// its own PCG32 stream seeded from the match seed, and every effect is
// integer maths.
//
// A storm is announced STORM_WARN ticks ahead (a Weather story line, so
// the player sees it coming), then for its length:
//   - sight of every unit and building drops to 2/5 (at least 2 tiles,
//     or its normal sight if that is less): fog closes in, and units
//     only pick fights with what they can see;
//   - units move at STORM_SPEED_PCT of their speed.
#include <algorithm>

#include "rts/world.h"

namespace rts {

int32_t World::sightOf(const KindDef& kd) const {
    // Never under 2 tiles (or the normal sight, if that is less).
    const int32_t floor = std::min<int32_t>(kd.sight, 2);
    if (stormPhase_ == 2) return std::max(floor, kd.sight * 2 / 5);
    if (scen_.night) return std::max(floor, kd.sight * 3 / 5);
    return kd.sight;
}

int32_t World::speedOf(const KindDef& kd) const {
    if (stormPhase_ != 2 || kd.speed <= 0) return kd.speed;
    return std::max<int32_t>(1, kd.speed * STORM_SPEED_PCT / 100);
}

void World::startStorm(uint32_t warnTicks, uint32_t lenTicks) {
    if (stormPhase_ != 0) return;  // one at a time
    stormLen_ = std::max<uint32_t>(lenTicks, TICKS_PER_SEC);
    StoryLine s;
    s.type = StoryType::Weather;
    if (warnTicks == 0) {
        stormPhase_ = 2;
        stormNext_ = tick_ + stormLen_;
        s.id = "on";
        s.state = int(stormLen_ / TICKS_PER_SEC);
    } else {
        stormPhase_ = 1;
        stormNext_ = tick_ + warnTicks;
        s.id = "warn";
        s.state = int(warnTicks / TICKS_PER_SEC);
    }
    story_.push_back(s);
}

void World::updateWeather() {
    if (refill_ && tick_ > 0 && tick_ % REFILL_EVERY == 0) {
        for (auto& e : ents_) {
            const KindDef& kd = data_->kinds[e.kind];
            if (!e.alive || !kd.isNode() || kd.resource != 0 || e.amount >= kd.amount) continue;
            e.amount = std::min(kd.amount, e.amount + std::max<int32_t>(1, kd.amount / REFILL_PARTS));
        }
    }
    if (stormNext_ == 0 || tick_ < stormNext_) return;
    StoryLine s;
    s.type = StoryType::Weather;
    if (stormPhase_ == 0) {
        stormLen_ = STORM_LEN_MIN + weatherRng_.below(STORM_LEN_SPREAD);
        stormPhase_ = 1;
        stormNext_ = tick_ + STORM_WARN;
        s.id = "warn";
        s.state = int(STORM_WARN / TICKS_PER_SEC);
    } else if (stormPhase_ == 1) {
        stormPhase_ = 2;
        stormNext_ = tick_ + stormLen_;
        s.id = "on";
        s.state = int(stormLen_ / TICKS_PER_SEC);
    } else {
        stormPhase_ = 0;
        stormNext_ = !stormsOn_ ? 0
                     : squalls_ ? tick_ + SQUALL_GAP_MIN + weatherRng_.below(SQUALL_SPREAD)
                                : tick_ + STORM_GAP_MIN + weatherRng_.below(STORM_GAP_SPREAD);
        s.id = "off";
    }
    story_.push_back(s);
}

}  // namespace rts
