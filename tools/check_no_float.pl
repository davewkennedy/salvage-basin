#!/usr/bin/perl
# SDD rule D2: no floating point in the simulation library.
# Usage: check_no_float.pl FILE...
# Comments, string literals and character literals are blanked first
# (line numbers kept), so prose like "0.6 x the radius" is fine. Then
# each line is checked for:
#   - the keywords float, double, float_t, double_t;
#   - floating literals: 1.5  2.  .5  1e3  2.f  3.0L  0x1p3;
#   - <cmath>, <math.h>, <cfloat>, <float.h>;
#   - calls to floating maths functions (sqrt, pow, sin, ... with or
#     without std::, plus their f/l variants).
# Exit 1 and print file:line: text for every hit; exit 0 if clean.
use strict;
use warnings;

my @funcs = qw(sqrt cbrt hypot pow exp exp2 expm1 log log2 log10 log1p
               sin cos tan asin acos atan atan2 sinh cosh tanh
               floor ceil round lround llround trunc fmod remainder
               fabs fma fmin fmax nearbyint rint modf frexp ldexp);
my $fn = join('|', @funcs);

my $hits = 0;
for my $file (@ARGV) {
    open(my $fh, '<', $file) or die "cannot open $file: $!\n";
    local $/;
    my $src = <$fh>;
    close($fh);
    my $raw = $src;
    # Blank comments and literals, keeping newlines for line numbers.
    $src =~ s{
        (/\*.*?\*/)              # block comment
      | (//[^\n]*)               # line comment
      | ("(?:\\.|[^"\\\n])*")    # string literal
      | ('(?:\\.|[^'\\\n])+')    # character literal
    }{
        my $m = $&;
        (my $keep = $m) =~ s/[^\n]/ /g;
        $keep;
    }gsxe;
    my @lines = split(/\n/, $src, -1);
    my @rawlines = split(/\n/, $raw, -1);
    for my $i (0 .. $#lines) {
        my $l = $lines[$i];
        # Hex integer literals (0x9E37...) are not floats; drop them,
        # but keep hex floats (0x1p3, 0x1.8p3).
        my $h = $l;
        $h =~ s/\b0[xX][0-9a-fA-F']+(?![.pP0-9a-fA-F'])[uUlL]*//g;
        my @why;
        push @why, 'float/double keyword'
            if $h =~ /\b(?:float|double|float_t|double_t)\b/;
        push @why, 'floating literal'
            if $h =~ /(?<![\w.])(?:\d[\d']*\.[\d']*(?:[eE][+-]?\d+)?[fFlL]?
                                   |\.\d[\d']*(?:[eE][+-]?\d+)?[fFlL]?
                                   |\d[\d']*[eE][+-]?\d+[fFlL]?
                                   |0[xX][0-9a-fA-F'.]*[pP][+-]?\d+[fFlL]?)/x;
        push @why, 'floating-point header'
            if $h =~ /#\s*include\s*<\s*(?:cmath|math\.h|cfloat|float\.h)\s*>/;
        push @why, 'floating maths call'
            if $h =~ /(?<![\w])(?:std\s*::\s*)?(?:$fn)[fl]?\s*\(/;
        if (@why) {
            $hits++;
            printf "%s:%d: %s: %s\n", $file, $i + 1, join(', ', @why),
                $rawlines[$i] // '';
        }
    }
}
exit($hits ? 1 : 0);
