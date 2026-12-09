#!/bin/bash
# SDD rule D2: no floating point in the simulation library.
# Usage: check_no_float.sh <repo root>
# Checks every .h/.cpp under include/rts and src with check_no_float.pl
# (keywords, floating literals, <cmath>-style headers, maths calls).
root="${1:-.}"
here="$(cd "$(dirname "$0")" && pwd)"
mapfile -t files < <(find "$root/include/rts" "$root/src" \
    -type f \( -name '*.h' -o -name '*.cpp' \) | sort)
if [ "${#files[@]}" -eq 0 ]; then
    echo "no sim sources found under $root"
    exit 1
fi
if perl "$here/check_no_float.pl" "${files[@]}"; then
    echo "no floating point in ${#files[@]} sim source files"
else
    echo "floating point found in sim sources (see above)"
    exit 1
fi
