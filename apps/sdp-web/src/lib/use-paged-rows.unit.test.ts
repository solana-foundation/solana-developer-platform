import { describe, expect, it } from "vitest";
import { pageOfRows } from "./use-paged-rows";

const ROWS = Array.from({ length: 25 }, (_, index) => `row-${index + 1}`);

describe("pageOfRows", () => {
  it("holds a page of rows and says where it sits", () => {
    expect(pageOfRows(ROWS, 1, 20)).toMatchObject({ page: 1, pageCount: 2, start: 1, end: 20 });
    expect(pageOfRows(ROWS, 2, 20)).toEqual({
      rows: ["row-21", "row-22", "row-23", "row-24", "row-25"],
      page: 2,
      pageCount: 2,
      start: 21,
      end: 25,
    });
  });

  it("clamps a page past the last, as after the list shrinks", () => {
    expect(pageOfRows(ROWS, 9, 20)).toMatchObject({ page: 2, start: 21 });
    expect(pageOfRows(ROWS.slice(0, 3), 2, 20)).toMatchObject({ page: 1, pageCount: 1, end: 3 });
  });

  it("reads an empty list as one empty page", () => {
    expect(pageOfRows([], 1, 20)).toEqual({ rows: [], page: 1, pageCount: 1, start: 0, end: 0 });
  });
});
