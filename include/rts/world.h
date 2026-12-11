// The simulation: a plain value type (copy = snapshot, SDD rule D7).
#pragma once
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "rts/command.h"
#include "rts/data.h"
#include "rts/fixed.h"
#include "rts/hash.h"
#include "rts/map.h"
#include "rts/path.h"
#include "rts/rng.h"

namespace rts {

// AttackMove: a Move (x, y) that stops to fight. While it fights, the
// order is an auto-acquired Attack and the AttackMove waits at the front
// of the queue, so it walks on when the fight is over.
enum class OrderType : uint8_t { Idle, Move, Gather, Return, Attack, Construct, AttackMove };

struct Order {
    OrderType type = OrderType::Idle;
    EntityId target = 0;
    int32_t x = 0, y = 0;  // tile target for Move
    bool autoAcquired = false;
};

struct TrainItem {
    uint16_t kind = 0;
    int32_t ticksLeft = 0;
};

struct Entity {
    EntityId id = 0;
    uint16_t kind = 0;
    uint8_t owner = 0;
    bool alive = true;
    Vec2 pos;              // centre, sub-units
    int32_t tx = 0, ty = 0;  // footprint top-left (buildings, nodes)
    int32_t hp = 0;

    Order order;
    std::vector<Order> queue;

    // Movement
    std::vector<Vec2> path;
    uint16_t pathIdx = 0;
    bool needPath = false;
    bool moving = false;
    Goal pathGoal;
    uint32_t pathVersion = 0;
    bool useFlow = false;
    int32_t flowGx = 0, flowGy = 0;
    int32_t steerTx = -1, steerTy = -1;
    Vec2 steer;
    uint32_t moveGroup = 0;
    bool hasSlot = false;     // group move: own destination point
    Vec2 slot;
    int32_t groupRadius = 0;  // sub-units
    bool arrived = false;
    Vec2 progressAnchor;
    int32_t progressTimer = 0;
    uint8_t stuckCount = 0;   // progress windows without progress, and
                              // arrivals without contact
    // Attack target this unit could not reach; not auto-acquired again
    // before avoidUntil (round 3, Peggy N3).
    EntityId avoidTarget = 0;
    uint32_t avoidUntil = 0;
    // Blocked by other units on the way to a target it can reach: stand
    // until this tick, then plan again (round 4, Peggy R3-N1).
    uint32_t waitUntil = 0;
    // After being blocked short of a building or node: walk to this side
    // tile of it (approachX/Y) instead of "anywhere around it", while the
    // target is approachTarget (round 4).
    EntityId approachTarget = 0;
    int16_t approachX = 0, approachY = 0;

    // Economy
    uint8_t carryKind = 0;
    int32_t carry = 0;
    int32_t gatherAcc = 0;
    EntityId lastNode = 0;

    int32_t cooldown = 0;

    // Buildings
    bool built = true;
    int32_t progress = 0;
    std::vector<TrainItem> trainQ;
    bool hasRally = false;      // new units go to the rally point
    int32_t rallyX = 0, rallyY = 0;
    EntityId rallyNode = 0;     // or gather this node (gatherers)

    // Nodes
    int32_t amount = 0;
};

struct Player {
    int32_t stock[NUM_RES] = {0, 0, 0, 0};
    // Delivered to a drop-off since the start (scenario "when gathered";
    // hashed only on maps whose triggers ask for it).
    int32_t gathered[NUM_RES] = {0, 0, 0, 0};
    int32_t pop = 0;
    int32_t popCap = 0;
    bool defeated = false;
    std::vector<uint8_t> fog;  // bit0 visible, bit1 explored
    // Which way this player's start faces (from its starting entities
    // against the map centre; fixed at creation, not hashed: it follows
    // from the map). Tie-breaks use it, so mirrored starts play alike.
    Frame frame;
};

// Things the player should be told about (failed commands, units that
// gave up). Filled during step(), cleared at the start of the next one.
// Output only: events never feed back into the sim and are not hashed.
enum class EventType : uint8_t {
    CmdRejected = 0,  // cmd = CmdType, reason = RejectReason
    Retargeted = 1,   // unit's node unreachable: switched to `target`
                      // (a = the old node; b = 1: it was reachable but
                      // the worker could not get to it, e.g. crowded)
    GaveUp = 2,       // unit could not reach its target; cmd = OrderType
                      // (b = 0: no path, it is cut off; b = 2: there is
                      // a path but every side of it is blocked)
};

enum class RejectReason : uint8_t {
    None = 0,
    NoUnits = 1,       // none of the listed units can do it
    BadTarget = 2,     // target missing, dead or of the wrong kind
    CantAfford = 3,    // a..d = how much of each resource is missing
    BadPlacement = 4,  // a = PlaceProblem
    QueueFull = 5,
    NotBuilt = 6,      // building still under construction
    CantTrain = 7,     // building does not train that kind
    Defeated = 8,
};

enum PlaceProblem : int32_t { PLACE_OK = 0, PLACE_OUTSIDE = 1, PLACE_BLOCKED = 2,
                              PLACE_UNEXPLORED = 3, PLACE_NOT_BUILDING = 4 };

struct Event {
    EventType type = EventType::CmdRejected;
    uint8_t player = 0;
    uint8_t cmd = 0;
    RejectReason reason = RejectReason::None;
    EntityId unit = 0;
    EntityId target = 0;
    int32_t a = 0, b = 0, c = 0, d = 0;
};

struct WorldStats {
    uint64_t commandsApplied = 0;
    uint64_t commandsRejected = 0;
    uint64_t deliveries = 0;
};

// Where a building of size s at tx,ty puts a newly trained unit: the
// open ring tile nearest the map centre. False if the ring is closed.
bool trainSpawnTile(const Grid& g, int tx, int ty, int s, int& ox, int& oy, Frame fr = Frame());

class World {
public:
    static constexpr int PATH_BUDGET_PER_PLAYER = 16;  // A* searches per player per tick
    static constexpr int GROUP_FLOW_MIN = 4;
    static constexpr int MAX_TRAIN_QUEUE = 5;

    static bool create(std::shared_ptr<const GameData> data, const MapDef& map, uint64_t seed,
                       World& out, std::string& err);

    // Queue a command. Commands for a tick already simulated are rejected.
    void submit(const Command& c);
    // Advance one tick.
    void step();

    uint32_t tick() const { return tick_; }
    uint64_t hash() const { return hash_; }
    uint64_t computeHash() const;

    const GameData& data() const { return *data_; }
    const Grid& grid() const { return grid_; }
    const std::vector<Entity>& entities() const { return ents_; }
    const Entity* find(EntityId id) const;
    int numPlayers() const { return int(players_.size()) - 1; }  // excl. nature
    const Player& player(int p) const { return players_[size_t(p)]; }
    // Player p's frame; owner 0 (nature) and unknown players: the plain one.
    Frame frameOf(int p) const {
        return p >= 1 && p < int(players_.size()) ? players_[size_t(p)].frame : Frame();
    }
    bool visible(int p, int x, int y) const;
    // Player p sees the point (sub-units): any tile touching it is
    // visible. One tile for a unit; the four round the centre of an
    // even-sized building, whose centre is a tile corner (taking the
    // tile below-right of it was lopsided between mirrored players).
    bool seesPoint(int p, Vec2 pos) const;
    bool explored(int p, int x, int y) const;
    int winner() const { return winner_; }  // -1 none yet
    // Free-for-all (3+ players): with a player left who owns no
    // buildings and no damage dealt for this long (or for three times
    // this long, whoever has buildings), the match ends
    // (World::endStalemate). stalemate() says it ended that way.
    static constexpr uint32_t STALEMATE_TICKS = 5 * 60 * TICKS_PER_SEC;
    bool stalemate() const { return stalemate_; }
    // Players who conceded, in order (round 6, Bill: the AI's mop-up
    // concede was not seen anywhere). Output only: not hashed.
    const std::vector<uint8_t>& conceded() const { return conceded_; }
    // " conceded=2[,3]" for an end line; empty if nobody conceded.
    std::string concededText() const;
    // Dust storms (SDD 13): 0 calm, 1 warned (one is coming), 2 storm.
    // stormChange() = the tick the phase changes next (0: none due).
    int stormPhase() const { return stormPhase_; }
    uint32_t stormChange() const { return stormNext_; }
    bool hasWeather() const { return stormsOn_ || refill_ || stormPhase_ != 0; }
    // Sight in tiles and speed in sub-units per tick, storm included.
    // At night (scenario "night") sight is 3/5 all match long.
    int32_t sightOf(const KindDef& kd) const;
    bool night() const { return scen_.night; }
    // Scenario "dawn <s>": the tick the night ends (0: none given).
    uint32_t dawnTick() const { return uint32_t(scen_.dawnTicks); }
    // Scenario "convoy": its members' ids ("ids 3,4,5", the living
    // ones) and its state ("moving" or "halted since=T press=T why").
    bool hasConvoy() const { return scen_.convoyPlayer > 0; }
    std::string convoyIdsText() const;
    std::string convoyStateText() const;
    // Scenario "ford"/"tide" (mission 6): fords and their state, as the
    // Flood story line says it ("<id> <0|1> x0 y0 x1 y1 next=T name").
    size_t fordCount() const { return scen_.fords.size(); }
    std::string fordText(size_t i) const;
    size_t zoneCount() const { return scen_.zones.size(); }
    std::string zoneText(size_t i) const;
    int holderOf(int x0, int y0, int x1, int y1) const;
    bool fordFlooded(size_t i) const { return i < fordUp_.size() && fordUp_[i] != 0; }
    // A tile inside any ford's rectangle (no building may stand there).
    bool inFord(int x, int y) const;
    int32_t speedOf(const KindDef& kd) const;
    static constexpr int32_t STORM_SPEED_PCT = 70;  // of normal speed
    // Storm timing in ticks: the first warning 5-7 minutes in; a warning
    // 25 s ahead; storms of 40-60 s; the next warning 4-6 minutes after
    // a storm ends.
    static constexpr uint32_t FIRST_STORM_MIN = 5 * 60 * TICKS_PER_SEC;
    static constexpr uint32_t FIRST_STORM_SPREAD = 2 * 60 * TICKS_PER_SEC;
    static constexpr uint32_t STORM_WARN = 25 * TICKS_PER_SEC;
    static constexpr uint32_t STORM_LEN_MIN = 40 * TICKS_PER_SEC;
    static constexpr uint32_t STORM_LEN_SPREAD = 20 * TICKS_PER_SEC;
    static constexpr uint32_t STORM_GAP_MIN = 4 * 60 * TICKS_PER_SEC;
    static constexpr uint32_t STORM_GAP_SPREAD = 2 * 60 * TICKS_PER_SEC;
    // "weather squalls": the first storm and the gaps are shorter.
    static constexpr uint32_t SQUALL_FIRST_MIN = 2 * 60 * TICKS_PER_SEC;
    static constexpr uint32_t SQUALL_GAP_MIN = 150 * TICKS_PER_SEC;
    static constexpr uint32_t SQUALL_SPREAD = 60 * TICKS_PER_SEC;
    // Springs refill: every REFILL_EVERY ticks a living water node gains
    // 1/REFILL_PARTS of its full amount (600: 5 every 10 s, 30 a minute,
    // a bit over half of what one worker draws).
    static constexpr uint32_t REFILL_EVERY = 10 * TICKS_PER_SEC;
    static constexpr int32_t REFILL_PARTS = 120;
    const WorldStats& stats() const { return stats_; }
    // Events from the last step() (see EventType).
    const std::vector<Event>& events() const { return events_; }
    const Pathfinder& pathfinder() const { return pf_; }

    // Placement test used by Build and by the AI (SRS-BLD-001).
    bool canPlace(int player, uint16_t kind, int x, int y) const;
    // Why a placement fails (PlaceProblem; PLACE_OK if it would not).
    int32_t placeProblem(int player, uint16_t kind, int x, int y) const;

    // Test/tool helper: spawn an entity directly (not a command; only for
    // setting up scenarios before tick 0).
    EntityId spawnForSetup(uint16_t kind, int owner, int tx, int ty);

    // Scenario (rts/scenario.h). Output only: what the player is told.
    bool hasScenario() const { return scen_.present; }
    const std::string& title() const { return scen_.title; }
    // The rectangle a computer player's army is held to (scenario
    // "leash"), or nullptr.
    const ScenarioDef::Leash* leash(int p) const {
        for (auto& l : scen_.leashes)
            if (l.player == p) return &l;
        return nullptr;
    }
    // Lines from the last step() (messages, objective and marker changes).
    const std::vector<StoryLine>& story() const { return story_; }
    // Current objectives and markers (for a viewer that joins late).
    const std::vector<StoryLine>& objectives() const { return objectives_; }
    const std::vector<StoryLine>& marks() const { return marks_; }
    // The map's computer player level for a slot (MapPlayer::ai).
    int aiLevel(int p) const { return p > 0 && p < int(ai_.size()) ? ai_[size_t(p)] : 0; }
    // The map's "player <id> name" ('' if none). Display only, not hashed.
    std::string playerName(int p) const {
        return p > 0 && p < int(pnames_.size()) ? pnames_[size_t(p)] : std::string();
    }
    // "player <id> civil": player 1's idle units leave its units alone.
    // A map rule, constant, so not hashed.
    bool civil(int p) const { return p > 0 && p < int(civil_.size()) && civil_[size_t(p)]; }
    // "player <id> style <name>": the map's AI personality for a slot
    // ('' = none set). Read by resolveAiStyle (rts/ai.h). Not hashed.
    std::string aiStyleName(int p) const {
        return p > 0 && p < int(pstyles_.size()) ? pstyles_[size_t(p)] : std::string();
    }
    // Units and buildings of a kind a player has lost.
    int32_t lost(int p, int kind) const;

private:
    Entity* findMut(EntityId id);
    EntityId spawn(uint16_t kind, int owner, int tx, int ty, bool built);
    void setOccupied(const Entity& e, uint8_t v);

    void applyCommands();
    void applyCommand(const Command& c);
    void assignOrder(Entity& e, const Order& o, bool queue);
    void finishOrder(Entity& e);
    void startMove(Entity& e, const Goal& goal);
    void assignSlots(const std::vector<EntityId>& ids, int gx, int gy);
    void stopMoving(Entity& e);

    void servicePaths();
    void updateUnits();
    void updateUnit(Entity& e);
    void steerUnit(Entity& e);
    // A unit exactly on a tile edge steps one sub-unit forward in its
    // owner's frame. Mirroring maps an edge point into the neighbouring
    // tile, so without this mirrored units could sit in different tiles.
    void offEdge(Entity& e) const;
    // Dice for a shot of a at t: from the match seed, the tick and both
    // positions in a's frame (mirrored shots roll alike).
    uint32_t hitRoll(const Entity& a, const Entity& t) const;
    // Order of positions as player `owner`'s frame sees them (row-major
    // from its own corner): a side-neutral last tie-break.
    int64_t frameKey(int owner, Vec2 p) const;
    void buildUnitIndex();
    const Entity* blockerAhead(const Entity& e, int64_t dx, int64_t dy, int32_t len) const;
    void separate();
    void resolveTerrain();
    void updateBuildings();
    void removeDead();
    void updateFog();
    void checkVictory();
    void endStalemate(bool anyway);
    void noteConcede(int p);  // conceded_, plus the story lines
    // Scenario (src/scenario.cpp).
    bool resolveScenario(std::string& err);
    void runTriggers();
    void holdLeashes();  // "leash" for an "ai none" player
    void runTide();      // "ford"/"tide"
    void setFord(size_t i, bool flood);
    bool condHolds(const TrigCond& c) const;
    void doAction(const TrigAct& a);
    bool whatMatches(int what, const Entity& e) const;
    void hashScenario(Hasher& h) const;
    void updateWeather();
    void startStorm(uint32_t warnTicks, uint32_t lenTicks);

    bool inContact(const Entity& u, const Entity& t, int32_t extra) const;
    const Entity* nearestDropoff(const Entity& u, int res) const;
    const Entity* nearestNode(const Entity& u, int res, int32_t maxTiles);
    // True if a walkable tile touching t's footprint is in u's region.
    bool canReach(const Entity& u, const Entity& t);
    void kill(Entity& e);

    std::shared_ptr<const GameData> data_;
    Grid grid_;
    Pathfinder pf_;
    std::vector<Entity> ents_;  // sorted by id
    std::vector<Player> players_;
    std::vector<Command> pending_;
    Rng rng_;
    uint32_t tick_ = 0;
    EntityId nextId_ = 1;
    uint32_t nextGroup_ = 1;
    std::vector<EntityId> pathCursors_;  // per player (servicePaths)
    std::vector<std::pair<EntityId, int32_t>> pendingDamage_;  // scratch
    // Units by tile at the start of updateUnits (scratch, for steering
    // around other units; indices into ents_).
    std::vector<int32_t> nbStart_, nbCells_;
    int winner_ = -1;
    uint64_t hash_ = 0;
    WorldStats stats_;
    std::vector<Event> events_;

    // Scenario state. Only firedAt_, reveals_ and lost_ affect play; they
    // are hashed only on maps with a scenario, so other maps' hashes and
    // replays are unchanged.
    ScenarioDef scen_;
    std::vector<uint32_t> firedAt_;  // per trigger; NEVER = not yet
    std::vector<uint32_t> holdSince_;  // per trigger: conditions held since
    std::vector<StoryLine> objectives_, marks_, story_;
    struct Reveal {
        int player, x0, y0, x1, y1;
        uint32_t until;
    };
    std::vector<Reveal> reveals_;
    std::vector<std::vector<int32_t>> lost_;  // [player][kind]
    // Scenario "convoy" (mission 4): members, and the halt from "do halt"
    // until "do go" (hashed only on maps with a convoy).
    std::vector<EntityId> convoyIds_;
    size_t convoyAlive_ = 0;
    bool convoyHalted_ = false;
    uint32_t convoySince_ = 0, convoyPress_ = 0;
    // The last halt that a "do go" ended: a halt within 10 s of it
    // takes up the same countdown, silently (Bill 4: night flicker).
    uint32_t convoyGoneAt_ = 0, convoyLastSince_ = 0, convoyLastPress_ = 0;
    std::string convoyReason_;
    // Scenario fords (mission 6): flooded or not, their open tiles, and
    // the tick of the next tide change (hashed only on maps with fords).
    std::vector<uint8_t> fordUp_;
    std::vector<uint32_t> fordNext_;  // scripted fords: the next turn (0 none)
    std::vector<int> zoneHolder_;     // "zone": holderOf, as last said
    std::vector<std::vector<int>> fordTiles_;
    uint32_t tideNext_ = 0;
    bool usesGathered_ = false;  // a trigger asks "when gathered"
    // Objectives whose text has a live count ("{gathered <p> <res>}"):
    // id -> the text as written; the World keeps the said text current.
    std::vector<std::pair<std::string, std::string>> objRaw_;
    std::string expandObjective(const std::string& raw) const;
    void refreshObjectives();
    std::vector<uint8_t> civil_;             // [player] MapPlayer::civil
    std::vector<int> ai_;                    // [player] MapPlayer::ai
    std::vector<std::string> pnames_;         // [player] MapPlayer::name
    std::vector<std::string> pstyles_;        // [player] MapPlayer::style

    // Weather (hashed when on, so maps without it hash as before).
    bool stormsOn_ = false, refill_ = false, squalls_ = false;
    uint8_t stormPhase_ = 0;
    uint32_t stormNext_ = 0, stormLen_ = 0;
    uint32_t lastFight_ = 0;   // last tick any damage was dealt
    bool stalemate_ = false;   // the match ended by the stalemate rule
    std::vector<uint8_t> conceded_;  // see conceded(); not hashed
    Rng weatherRng_;
};

}  // namespace rts
