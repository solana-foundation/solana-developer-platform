import { describe, expect, it } from "vitest";
import { addFeedbackFiles, FEEDBACK_FILES_MAX_BYTES, feedbackFromPath } from "./feedback-files";

function png(name: string, size: number): File {
  const file = new File([], name, { type: "image/png", lastModified: 1 });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

describe("addFeedbackFiles", () => {
  it("takes files up to the limit on their total size", () => {
    const half = FEEDBACK_FILES_MAX_BYTES / 2;
    const added = addFeedbackFiles([], [png("a.png", half), png("b.png", half)]);
    expect(added.files.map((entry) => entry.file.name)).toEqual(["a.png", "b.png"]);
    expect(added.refusal).toBeNull();
  });

  it("leaves out a file that would take the total past the limit", () => {
    const first = addFeedbackFiles([], [png("a.png", FEEDBACK_FILES_MAX_BYTES - 10)]);
    const added = addFeedbackFiles(first.files, [png("b.png", 11), png("c.png", 10)]);
    expect(added.files.map((entry) => entry.file.name)).toEqual(["a.png", "c.png"]);
    expect(added.refusal).toEqual({ reason: "size", name: "b.png" });
  });

  it("keeps a file picked twice once, without counting it again", () => {
    const file = png("a.png", FEEDBACK_FILES_MAX_BYTES);
    const added = addFeedbackFiles([], [file, file]);
    expect(added.files).toHaveLength(1);
    expect(added.refusal).toBeNull();
  });
});

describe("feedbackFromPath", () => {
  it("takes a dashboard path", () => {
    expect(feedbackFromPath("/dashboard/prj_1/payments")).toBe("/dashboard/prj_1/payments");
  });

  it.each([
    ["missing", undefined],
    ["repeated", ["/dashboard/prj_1", "/dashboard/prj_2"]],
    ["another site", "https://example.com/dashboard/prj_1"],
    ["protocol-relative", "//example.com/dashboard/prj_1"],
    ["a doubled slash inside", "/dashboard//example.com"],
    ["a backslash", "/dashboard/\\example.com"],
    ["a control character", "/dashboard/prj_1\n"],
    ["outside the dashboard", "/sign-in"],
    ["too long", `/dashboard/${"x".repeat(1024)}`],
  ])("refuses a value that is %s", (_label, value) => {
    expect(feedbackFromPath(value)).toBeNull();
  });
});
