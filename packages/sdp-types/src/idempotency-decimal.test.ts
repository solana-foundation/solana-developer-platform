import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeDecimalString } from "./idempotency-decimal";

describe("normalizeDecimalString", () => {
  it("keeps canonical spellings unchanged", () => {
    assert.equal(normalizeDecimalString("0"), "0");
    assert.equal(normalizeDecimalString("1"), "1");
    assert.equal(normalizeDecimalString("12"), "12");
    assert.equal(normalizeDecimalString("1.5"), "1.5");
    assert.equal(normalizeDecimalString("0.5"), "0.5");
  });

  it("strips leading integer zeroes and trailing fraction zeroes", () => {
    assert.equal(normalizeDecimalString("01"), "1");
    assert.equal(normalizeDecimalString("001.200"), "1.2");
    assert.equal(normalizeDecimalString("1.0"), "1");
    assert.equal(normalizeDecimalString("1.000"), "1");
    assert.equal(normalizeDecimalString("1.20"), "1.2");
    assert.equal(normalizeDecimalString("0.050"), "0.05");
  });

  it("collapses every spelling of one amount to one key", () => {
    for (const spelling of ["1.0", "01", "1.000", "001", "1", "1."]) {
      assert.equal(normalizeDecimalString(spelling), "1");
    }
  });

  it("keeps a lone leading zero when no digit follows it", () => {
    // The zero goes only while a digit follows, so "0" and "0x" keep theirs.
    assert.equal(normalizeDecimalString("0"), "0");
    assert.equal(normalizeDecimalString("0.5"), "0.5");
    assert.equal(normalizeDecimalString("0x"), "0x");
    assert.equal(normalizeDecimalString("0.0x"), "0.0x");
  });

  it("keeps the first fraction when a second dot follows", () => {
    assert.equal(normalizeDecimalString("1.2.3"), "1.2");
    assert.equal(normalizeDecimalString("1.2.3.4"), "1.2");
    assert.equal(normalizeDecimalString("1.2."), "1.2");
  });

  it("maps empty and bare-point inputs to zero", () => {
    assert.equal(normalizeDecimalString(""), "0");
    assert.equal(normalizeDecimalString("."), "0");
  });

  it("prepends zero to a bare fraction", () => {
    assert.equal(normalizeDecimalString(".5"), "0.5");
    assert.equal(normalizeDecimalString(".50"), "0.5");
  });

  it("leaves a sign prefix alone: it is not a digit", () => {
    assert.equal(normalizeDecimalString("-0.5"), "-0.5");
    // The zero walk stops at the sign: '-' is neither "0" nor a digit.
    assert.equal(normalizeDecimalString("-01.0"), "-01");
  });
});
