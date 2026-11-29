/**
 * Back from the viewer to Files: the file the viewer showed last, so Files
 * selects it and scrolls to it when it opens again. Read once.
 */
let file: string | null = null;

export function returnToFile(path: string | null): void {
  file = path;
}

export function takeReturnFile(): string | null {
  const f = file;
  file = null;
  return f;
}
