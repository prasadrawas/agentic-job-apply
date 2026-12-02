import { describe, expect, it } from "vitest";
import { disciplineQuery, mapDegree } from "../src/browser/new-form/history.js";

describe("education mapping", () => {
  it("maps degrees to Greenhouse's generic list", () => {
    expect(mapDegree("Bachelor of Science (B.Sc.)")).toBe("Bachelor's Degree");
    expect(mapDegree("B.Tech")).toBe("Bachelor's Degree");
    expect(mapDegree("M.Sc. Computer Science")).toBe("Master's Degree");
    expect(mapDegree("MBA")).toBe("Master of Business Administration (M.B.A.)");
    expect(mapDegree("Ph.D.")).toBe("Doctor of Philosophy (Ph.D.)");
  });
  it("uses the first part of a compound discipline", () => {
    expect(disciplineQuery("Computer Science & Technology")).toBe("Computer Science");
    expect(disciplineQuery("Electronics and Telecommunication")).toBe("Electronics");
  });
});
