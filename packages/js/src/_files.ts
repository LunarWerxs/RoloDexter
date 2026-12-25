// Whole-file replacement and scratch storage for the two CLIs.
// Not part of the package's public API.
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

// Temp files and folders this process has open. A signal ends Node without
// running `finally` blocks, so the CLI removes these itself.
const openTemps = new Set<string>();

function removeTemp(temp: string): void {
  openTemps.delete(temp);
  try {
    rmSync(temp, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
}

/** Remove every temp file this process still has open. */
export function removeOpenTemps(): void {
  for (const temp of [...openTemps]) {
    removeTemp(temp);
  }
}

/** A new name in the folder of `path`, removed by removeOpenTemps until it replaces `path`. */
export function tempPathFor(path: string): string {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  openTemps.add(temp);
  return temp;
}

/**
 * Put a finished temp file in place of `path`, keeping the permissions of a
 * file it replaces. A new file has the process default, as Python's does.
 */
export function replaceWithTemp(temp: string, path: string): void {
  const existing = statSync(path, { throwIfNoEntry: false });
  if (existing !== undefined) {
    try {
      chmodSync(temp, existing.mode & 0o7777);
    } catch {
      // A filesystem without permission bits: nothing to keep.
    }
  }
  renameSync(temp, path);
  openTemps.delete(temp);
}

export function discardTemp(temp: string): void {
  removeTemp(temp);
}

function comparablePath(path: string): string {
  let absolute = resolve(path);
  try {
    absolute = realpathSync.native(absolute);
  } catch {
    try {
      absolute = join(realpathSync.native(dirname(absolute)), basename(absolute));
    } catch {
      // A missing parent will be reported when the writer is opened.
    }
  }
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/** Whether two paths name the same file; asks the filesystem when both exist. */
export function samePath(left: string, right: string): boolean {
  try {
    const a = statSync(left, { bigint: true });
    const b = statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return comparablePath(left) === comparablePath(right);
  }
}

// Text waits in memory up to this many characters, then in a private temp file.
const SPOOL_MEMORY_CHARS = 16 * 1024 * 1024;
const SPOOL_CHUNK_BYTES = 65_536;

/**
 * Scratch storage for output text that cannot be printed yet: the columns of a
 * CSV are known only after its last row. Small runs never touch the disk.
 */
export class TextSpool {
  #parts: string[] = [];
  #size = 0;
  #folder: string | undefined;
  #fd: number | undefined;

  write(text: string): void {
    this.#parts.push(text);
    this.#size += text.length;
    if (this.#size >= SPOOL_MEMORY_CHARS) {
      this.#flush();
    }
  }

  #flush(): void {
    if (this.#fd === undefined) {
      // mkdtemp makes a folder only its owner can open.
      this.#folder = mkdtempSync(join(tmpdir(), "rolodexter-"));
      openTemps.add(this.#folder);
      const file = join(this.#folder, "rows");
      this.#fd = openSync(file, "wx+", 0o600);
      if (process.platform !== "win32") {
        // Already unreachable by name, so nothing is left whatever happens.
        unlinkSync(file);
        removeTemp(this.#folder);
        this.#folder = undefined;
      }
    }
    const bytes = Buffer.from(this.#parts.join(""), "utf8");
    for (let offset = 0; offset < bytes.length;) {
      offset += writeSync(this.#fd, bytes, offset);
    }
    this.#parts = [];
    this.#size = 0;
  }

  /** The text written so far, in pieces of any length. */
  *chunks(): Generator<string> {
    if (this.#fd !== undefined) {
      const decoder = new StringDecoder("utf8");
      const buffer = Buffer.alloc(SPOOL_CHUNK_BYTES);
      let position = 0;
      for (;;) {
        const read = readSync(this.#fd, buffer, 0, buffer.length, position);
        if (read === 0) {
          break;
        }
        position += read;
        yield decoder.write(buffer.subarray(0, read));
      }
    }
    yield* this.#parts;
  }

  /** The text written so far, split at each line feed. */
  *lines(): Generator<string> {
    let pending = "";
    for (const chunk of this.chunks()) {
      const parts = (pending + chunk).split("\n");
      pending = parts.pop() ?? "";
      yield* parts;
    }
    if (pending) {
      yield pending;
    }
  }

  close(): void {
    this.#parts = [];
    if (this.#fd !== undefined) {
      closeSync(this.#fd);
      this.#fd = undefined;
    }
    if (this.#folder !== undefined) {
      removeTemp(this.#folder);
      this.#folder = undefined;
    }
  }
}
