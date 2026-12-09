#!/bin/bash
# Proves check_no_float.sh works: plants each forbidden construct in a
# scratch copy of the sim sources (under build/, removed afterwards) and
# expects the check to FAIL; plants look-alikes that are fine and
# expects it to PASS. Usage: test_no_float_check.sh <repo root>
root="$(cd "${1:-.}" && pwd)"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$root/build"
tmp="$(mktemp -d "$root/build/nofloat.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
fails=0

reset_copy() {
    rm -rf "$tmp/include" "$tmp/src"
    mkdir -p "$tmp/include"
    cp -r "$root/include/rts" "$tmp/include/rts"
    cp -r "$root/src" "$tmp/src"
}

# expect <pass|fail> <description> <line to append to src/world.cpp>
expect() {
    reset_copy
    printf '%s\n' "$3" >> "$tmp/src/world.cpp"
    if bash "$here/check_no_float.sh" "$tmp" > "$tmp/out.txt" 2>&1; then
        got=pass
    else
        got=fail
    fi
    if [ "$got" = "$1" ]; then
        printf 'ok    expect %-4s %-28s %s\n' "$1" "$2" "$3"
    else
        printf 'WRONG expect %-4s %-28s %s (got %s)\n' "$1" "$2" "$3" "$got"
        sed 's/^/      /' "$tmp/out.txt"
        fails=$((fails + 1))
    fi
}

expect pass "clean sources"            ""
expect fail "decimal literal"          "static const int a1 = 1.5;"
expect fail "trailing-dot literal"     "static const auto a2 = 2.;"
expect fail "float suffix"             "static const auto a3 = 2.f;"
expect fail "leading-dot literal"      "static const auto a4 = .5;"
expect fail "exponent literal"         "static const auto a5 = 1e3;"
expect fail "long double literal"      "static const auto a6 = 3.0L;"
expect fail "hex float literal"        "static const auto a7 = 0x1p3;"
expect fail "float keyword"            "static float a8;"
expect fail "double keyword"           "static double a9;"
expect fail "<cmath>"                  "#include <cmath>"
expect fail "<math.h>"                 "#include <math.h>"
expect fail "std::sqrt call"           "static auto b1 = std::sqrt(4);"
expect fail "bare sqrtf call"          "static auto b2 = sqrtf(4);"
expect fail "std::pow call"            "static auto b3 = std::pow(2, 3);"
expect fail "std::floor call"          "static auto b4 = std::floor(7);"
expect pass "float words in comment"   "// 0.6 x radius; no float or double; std::sqrt(2)"
expect pass "block comment"            "/* 1.5 tiles, 1e3, <cmath> */"
expect pass "string literal"           "static const char* c1 = \"1.5 double sqrt(2)\";"
expect pass "hex integer"              "static const unsigned long long c2 = 0x9E3779B97F4A7C15ULL;"
expect pass "isqrt is integer"         "static int c3() { return rts::isqrt32(4); }"
expect pass "member access"            "struct C4 { int x; }; static int c4(C4 v) { return v.x; }"

if [ "$fails" -eq 0 ]; then
    echo "check_no_float self-test: all cases behaved as expected"
else
    echo "check_no_float self-test: $fails case(s) wrong"
    exit 1
fi
