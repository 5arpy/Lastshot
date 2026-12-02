/**
 * Deleting a project is a step in the Files history: Undo puts the project
 * file back from the Recycle Bin and the project back in the list.
 */
import { fs } from "../lib/files";
import { registerCommand } from "../lib/history/commands";
import { recycleSafely } from "../lib/safeDelete";
import type { EdProject } from "./project";
import { loadProjects, saveProjects, setFile } from "./store";

export interface ProjectDeleteData {
  project: EdProject;
  /** The project file that went to the Recycle Bin (null: it had none). */
  file: string | null;
}

registerCommand<ProjectDeleteData>("editor.projectDelete", {
  async undo(d) {
    let file = d.file;
    if (file) {
      const back = await fs.restore([file]);
      if (!back.length) throw new Error("The project file is no longer in the Recycle Bin");
      file = back[0];
      setFile(d.project.id, file);
    }
    saveProjects([d.project, ...loadProjects().filter((x) => x.id !== d.project.id)]);
    return { data: { project: d.project, file } };
  },
  async redo(d) {
    if (d.file) {
      const r = await recycleSafely([d.file], async () => false);
      if (r.kept.length) throw new Error("Its drive has no Recycle Bin, so Lastshot leaves the file alone");
      setFile(d.project.id, null);
    }
    saveProjects(loadProjects().filter((x) => x.id !== d.project.id));
  },
});
