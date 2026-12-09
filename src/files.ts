import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, renameSync, existsSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

export function publishFile(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}
