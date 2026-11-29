import { describe, expect, it } from "vitest";
import { newProject } from "./project";
import { parseProject, projectJson } from "./store";

describe("project files (.lsproj)", () => {
  it("round-trips a project", () => {
    const p = newProject("My edit");
    const back = parseProject(projectJson(p));
    expect(back?.id).toBe(p.id);
    expect(back?.name).toBe("My edit");
    expect(back?.tl.items).toEqual([]);
  });
  it("refuses files that are not projects", () => {
    expect(parseProject("{}")).toBeNull();
    expect(parseProject("not json")).toBeNull();
    expect(parseProject(JSON.stringify({ format: "other", project: newProject() }))).toBeNull();
    expect(parseProject(JSON.stringify({ format: "lastshot-project", project: { id: "x" } }))).toBeNull();
  });
});
