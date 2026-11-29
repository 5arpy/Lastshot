/** Save-dialog paths for "Export video as a file" (Windows paths use a backslash, and the dialog returns them too). */
export const dirOf = (file: string): string => file.replace(/[\\/][^\\/]+$/, "");

/** The dialog's default path: the remembered folder plus the project's file name. */
export function exportDefaultPath(dir: string, stem: string, ext = "mp4"): string {
  const name = `${stem}.${ext}`;
  if (!dir) return name;
  return /[\\/]$/.test(dir) ? `${dir}${name}` : `${dir}\\${name}`;
}
