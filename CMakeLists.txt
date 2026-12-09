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
)
target_include_directories(rts_sim PUBLIC include)

add_executable(rts_tests
  tests/test_main.cpp
  tests/test_load.cpp
  tests/test_path.cpp
  tests/test_sim.cpp
  tests/test_determinism.cpp
  tests/test_perf.cpp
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
add_test(NAME viewer_parser
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/test_viewer_parser.sh ${CMAKE_SOURCE_DIR} ${CMAKE_BINARY_DIR})

# Playable mode (tools/live_server.js runs it; see tools/play.ps1).
add_executable(rts_live tools/rts_live.cpp tools/replay.cpp)
target_link_libraries(rts_live PRIVATE rts_sim)
find_package(Threads REQUIRED)
target_link_libraries(rts_live PRIVATE Threads::Threads)
add_test(NAME live_replay_verify
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/test_live_verify.sh ${CMAKE_SOURCE_DIR} ${CMAKE_BINARY_DIR})
add_test(NAME viewer_smoke
  COMMAND bash ${CMAKE_SOURCE_DIR}/tools/test_viewer_smoke.sh ${CMAKE_SOURCE_DIR} ${CMAKE_BINARY_DIR})
