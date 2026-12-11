cmake_minimum_required(VERSION 3.20)
project(rts_core CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()

add_compile_options(-Wall -Wextra -Wpedantic)

# Simulation core: no display, no Qt (SRS-SIM-002).
add_library(rts_sim STATIC
  src/data.cpp
  src/map.cpp
  src/path.cpp
  src/world.cpp
  src/ai.cpp
  src/mapgen.cpp
  src/scenario.cpp
  src/weather.cpp
)
target_include_directories(rts_sim PUBLIC include)

# WebAssembly build (tools/build_wasm.sh, docs/WASM.txt): only the
# browser module, rts.js + rts.wasm, with data/ and maps/ embedded.
if(EMSCRIPTEN)
  add_executable(rts_wasm tools/rts_wasm.cpp tools/live_match.cpp tools/replay.cpp)
  target_link_libraries(rts_wasm PRIVATE rts_sim)
  set_target_properties(rts_wasm PROPERTIES OUTPUT_NAME rts SUFFIX ".js")
  target_link_options(rts_wasm PRIVATE
    -sMODULARIZE=1 -sEXPORT_NAME=createRtsModule
    -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH=1
    "-sEXPORTED_FUNCTIONS=_rts_start,_rts_start_map,_rts_set_ai,_rts_set_flags,_rts_set_ai_list,_rts_set_styles,_rts_set_mopup,_rts_compact,_rts_expand,_rts_input,_rts_tick,_rts_replay,_rts_verify,_malloc,_free"
    "-sEXPORTED_RUNTIME_METHODS=ccall,cwrap,UTF8ToString,stringToUTF8,lengthBytesUTF8"
    "SHELL:--embed-file ${CMAKE_SOURCE_DIR}/data@/data"
    "SHELL:--embed-file ${CMAKE_SOURCE_DIR}/maps@/maps")
  # Relink when an embedded file changes (a new or edited map, say).
  # The glob is read at configure time: build_wasm.sh re-runs cmake.
  file(GLOB RTS_EMBEDDED CONFIGURE_DEPENDS
    ${CMAKE_SOURCE_DIR}/data/* ${CMAKE_SOURCE_DIR}/maps/*)
  set_target_properties(rts_wasm PROPERTIES LINK_DEPENDS "${RTS_EMBEDDED}")
  return()
endif()

add_executable(rts_tests
  tests/test_main.cpp
  tests/test_load.cpp
  tests/test_path.cpp
  tests/test_sim.cpp
  tests/test_determinism.cpp
  tests/test_perf.cpp
  tests/test_mapgen.cpp
  tests/test_scenario.cpp
  tests/test_tutorial.cpp
  tests/test_weather.cpp
  tests/test_ai_style.cpp
)
target_link_libraries(rts_tests PRIVATE rts_sim)
target_compile_definitions(rts_tests PRIVATE
  RTS_SOURCE_DIR="${CMAKE_SOURCE_DIR}")

add_executable(rts_headless tools/rts_headless.cpp tools/replay.cpp)
target_link_libraries(rts_headless PRIVATE rts_sim)

enable_testing()
add_test(NAME unit_tests COMMAND rts_tests --skip-perf)
add_test(NAME perf_smoke COMMAND rts_tests --only-perf)
add_test(NAME no_float_in_sim
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/check_no_float.sh ${CMAKE_SOURCE_DIR})
add_test(NAME no_float_check_selftest
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/test_no_float_check.sh ${CMAKE_SOURCE_DIR})

add_executable(mirror_check tools/mirror_check.cpp)
target_link_libraries(mirror_check PRIVATE rts_sim)
add_executable(stuck_harness tools/stuck_harness.cpp)
target_link_libraries(stuck_harness PRIVATE rts_sim)
add_executable(counter_sweep tools/counter_sweep.cpp)
target_link_libraries(counter_sweep PRIVATE rts_sim)
add_test(NAME viewer_parser
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/test_viewer_parser.sh ${CMAKE_SOURCE_DIR} ${CMAKE_BINARY_DIR})

# Playable mode (tools/live_server.js runs it; see tools/play.ps1).
add_executable(rts_live tools/rts_live.cpp tools/live_match.cpp tools/replay.cpp)
target_link_libraries(rts_live PRIVATE rts_sim)
find_package(Threads REQUIRED)
target_link_libraries(rts_live PRIVATE Threads::Threads)
add_test(NAME live_replay_verify
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/test_live_verify.sh ${CMAKE_SOURCE_DIR} ${CMAKE_BINARY_DIR})
add_test(NAME saved_matches_verify
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/test_saved_matches.sh ${CMAKE_SOURCE_DIR} ${CMAKE_BINARY_DIR})
add_test(NAME viewer_smoke
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/test_viewer_smoke.sh ${CMAKE_SOURCE_DIR} ${CMAKE_BINARY_DIR})

# Random maps (rts/mapgen.h): print one, or check many for fairness.
add_executable(rts_mapgen tools/rts_mapgen.cpp)
target_link_libraries(rts_mapgen PRIVATE rts_sim)
add_test(NAME mapgen_check COMMAND rts_mapgen --check 60 --data ${CMAKE_SOURCE_DIR}/data/kinds.txt)
