/*
 * Faithful, axiom-free model of JavaScript `String.prototype.split` for a
 * non-empty delimiter (the only case LemmaScript's emitter allows).
 *
 * JavaScript semantics being modeled:
 *   "".split(".")      == [""]
 *   "a".split(".")     == ["a"]
 *   ".a".split(".")    == ["", "a"]
 *   "a.".split(".")    == ["a", ""]
 *   "a..b".split(".")  == ["a", "", "b"]
 *   "a.b.c".split(".") == ["a", "b", "c"]
 */

/** First index at or after `from` where `sub` occurs in `s`, else -1. */
function FirstIndexOfFrom(s: string, sub: string, from: nat): int
  decreases |s| - from
  ensures FirstIndexOfFrom(s, sub, from) == -1
       || (from <= FirstIndexOfFrom(s, sub, from) <= |s| - |sub|
           && s[FirstIndexOfFrom(s, sub, from)..FirstIndexOfFrom(s, sub, from) + |sub|] == sub)
{
  if from + |sub| > |s| then -1
  else if s[from..from + |sub|] == sub then from as int
  else FirstIndexOfFrom(s, sub, from + 1)
}

function FirstIndexOf(s: string, sub: string): int
  ensures FirstIndexOf(s, sub) == -1
       || (0 <= FirstIndexOf(s, sub) <= |s| - |sub|
           && s[FirstIndexOf(s, sub)..FirstIndexOf(s, sub) + |sub|] == sub)
{
  FirstIndexOfFrom(s, sub, 0)
}

/** A string with no '.' character anywhere. */
predicate NoDot(s: string)
{
  |s| == 0 || (s[0] != '.' && NoDot(s[1..]))
}

// NoDot(s) holds exactly when no character of s is '.'.
lemma NoDotCharacterization(s: string)
  ensures NoDot(s) <==> (forall j :: 0 <= j < |s| ==> s[j] != '.')
  decreases |s|
{
  if |s| == 0 {
  } else {
    NoDotCharacterization(s[1..]);
  }
}

// A '.' in s is found by the scan, at or before its position.
// Scanning from `from`: a '.' at j >= from is found, at or before j.
lemma DotFoundFrom(s: string, j: nat, from: nat)
  requires from <= j < |s| && s[j] == '.'
  ensures FirstIndexOfFrom(s, ".", from) != -1 && FirstIndexOfFrom(s, ".", from) <= j
  decreases |s| - from
{
  if s[from..from + 1] == "." {
  } else {
    DotFoundFrom(s, j, from + 1);
  }
}

lemma DotFound(s: string, j: nat)
  requires j < |s| && s[j] == '.'
  ensures FirstIndexOf(s, ".") != -1 && FirstIndexOf(s, ".") <= j
{
  DotFoundFrom(s, j, 0);
}

// No '.' in s (at or after `from`) makes the scan return -1.
lemma DotNotFoundFrom(s: string, from: nat)
  requires forall j :: from <= j < |s| ==> s[j] != '.'
  ensures FirstIndexOfFrom(s, ".", from) == -1
  decreases |s| - from
{
  if from + 1 > |s| {
  } else {
    assert from < |s|;
    assert s[from] != '.';
    assert s[from..from + 1] == [s[from]];
    assert s[from..from + 1] != ".";
    DotNotFoundFrom(s, from + 1);
  }
}

// The scan's result i means: no '.' strictly before i.
lemma DotScanMinimal(s: string, i: int)
  requires i == FirstIndexOf(s, ".") && i != -1
  ensures forall j :: 0 <= j < i ==> s[j] != '.'
{
  assert i <= |s| - 1;
  forall j | 0 <= j < i ensures s[j] != '.' {
    if s[j] == '.' {
      DotFound(s, j);
      assert FirstIndexOf(s, ".") != -1;
      assert false;
    }
  }
}

/** Faithful model of JS `s.split(d)` for `|d| > 0`. */
function StringSplit(s: string, d: string): seq<string>
  requires |d| > 0
  decreases |s|
  ensures |StringSplit(s, d)| >= 1
{
  if |s| == 0 then [""]
  else
    var i := FirstIndexOf(s, d);
    if i == -1 then [s]
    else [s[..i]] + StringSplit(s[i + |d|..], d)
}

// Every part of split(s, ".") has no '.'.
lemma SplitPartsNoDot(s: string)
  ensures forall k :: 0 <= k < |StringSplit(s, ".")| ==> NoDot(StringSplit(s, ".")[k])
  decreases |s|
{
  NoDotCharacterization(s);
  if |s| == 0 {
  } else {
    var i := FirstIndexOf(s, ".");
    if i == -1 {
      assert StringSplit(s, ".") == [s];
      NoDotNoIndex(s);
    } else {
      assert StringSplit(s, ".") == [s[..i]] + StringSplit(s[i + 1..], ".");
      DotScanMinimal(s, i);
      NoDotCharacterization(s[..i]);
      SplitPartsNoDot(s[i + 1..]);
    }
  }
}

// NoDot(s) unfolds to the scan returning -1, and the other way round.
lemma NoDotNoIndex(s: string)
  ensures NoDot(s) <==> FirstIndexOf(s, ".") == -1
{
  NoDotCharacterization(s);
  if NoDot(s) {
    DotNotFoundFrom(s, 0);
  }
  if FirstIndexOf(s, ".") == -1 {
    forall j | 0 <= j < |s| ensures s[j] != '.' {
      if s[j] == '.' {
        DotFound(s, j);
        assert FirstIndexOf(s, ".") != -1;
        assert false;
      }
    }
  }
}

// A dot-free string is its own split.
lemma SplitNoDotSingleton(x: string)
  requires NoDot(x)
  ensures |StringSplit(x, ".")| == 1 && StringSplit(x, ".")[0] == x
{
  NoDotNoIndex(x);
}

// If a has no '.', the first '.' of a ++ b sits exactly at |a| (given b starts with one).
lemma FirstDotOfConcat(a: string, b: string)
  requires NoDot(a) && 1 <= |b| && b[0] == '.'
  ensures FirstIndexOf(a + b, ".") == |a|
{
  NoDotCharacterization(a);
  FirstDotOfConcatFrom(a, b, 0);
}

lemma FirstDotOfConcatFrom(a: string, b: string, from: nat)
  requires NoDot(a) && 1 <= |b| && b[0] == '.'
  requires from <= |a|
  ensures FirstIndexOfFrom(a + b, ".", from) == |a|
  decreases |a| - from
{
  NoDotCharacterization(a);
  if from == |a| {
    assert (a + b)[from..from + 1] == ".";
  } else {
    assert (a + b)[from..from + 1] == [(a + b)[from]] == [a[from]];
    assert a[from] != '.';
    assert (a + b)[from..from + 1] != ".";
    FirstDotOfConcatFrom(a, b, from + 1);
  }
}
