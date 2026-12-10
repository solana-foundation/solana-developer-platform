import { describe, expect, it } from "vitest";
import { countryInSentence } from "./earn-deposit-consent";

describe("countryInSentence", () => {
  it.each([
    ["United States", "the United States"],
    ["United Kingdom", "the United Kingdom"],
    ["U.S. Virgin Islands", "the U.S. Virgin Islands"],
    ["Cayman Islands", "the Cayman Islands"],
    ["Isle of Man", "the Isle of Man"],
    ["Dominican Republic", "the Dominican Republic"],
    ["British Indian Ocean Territory", "the British Indian Ocean Territory"],
    ["Palestinian Territories", "the Palestinian Territories"],
    ["Bahamas", "the Bahamas"],
    ["Netherlands", "the Netherlands"],
    ["Philippines", "the Philippines"],
    ["France", "France"],
    ["Singapore", "Singapore"],
    ["Netherlands Antilles", "Netherlands Antilles"],
  ])("reads %s as %s after 'based in'", (name, expected) => {
    expect(countryInSentence(name)).toBe(expected);
  });
});
