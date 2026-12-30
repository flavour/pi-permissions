/**
 * The single implementation of "write evidence to a private file".
 *
 * Capture bundles, derived scenarios and experiment manifests all hold raw
 * commands and, in some cases, raw operator intent, and they need the same three
 * guarantees. Capture already had them, asserted on the descriptor rather than
 * requested of the API, because the ordinary file helpers do not provide them:
 *
 * - `appendFileSync`'s `mode` applies only when a file is *created*, so an existing
 *   file keeps whatever permissions it already had;
 * - `appendFileSync` opens without `O_NOFOLLOW`, so a symlink planted at the target
 *   path is followed — checking the *directory* for a symlink does not help, because
 *   the destination itself is what gets opened;
 * - `mkdirSync`'s mode likewise applies only on creation.
 *
 * Encoding the rules once means a new store cannot diverge from them, and the
 * capture tests that pin the first two therefore protect every store built on this
 * module. A store that needs its own failure vocabulary maps these tags into it.
 */

import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";

export const PRIVATE_DIRECTORY_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export type PrivateStoreFailure =
  | "symlink_refused"
  | "already_exists"
  | "not_a_file"
  | "unwritable";

/** Create a `0700` store directory, refusing to read or write through a symlink. */
export function ensurePrivateDirectory(
  directory: string,
): PrivateStoreFailure | undefined {
  if (existsSync(directory)) {
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink()) return "symlink_refused";
    if (!stat.isDirectory()) return "unwritable";
    if ((stat.mode & 0o777) !== PRIVATE_DIRECTORY_MODE) {
      // `mkdirSync`'s mode applies only when it creates the directory, so a store
      // that was widened — by an explicit chmod, or by a umask in place when it was
      // first made — would keep holding raw evidence group-readably forever. Capture
      // re-asserted the *file* mode and left this one alone, which is the gap this
      // closes: the guarantee is about how the evidence is stored, not about who
      // created the directory first.
      try {
        chmodSync(directory, PRIVATE_DIRECTORY_MODE);
      } catch {
        return "unwritable";
      }
    }
    return undefined;
  }
  try {
    mkdirSync(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    return undefined;
  } catch {
    return "unwritable";
  }
}

/**
 * Append one line, asserting the mode on a descriptor nobody can swap after the check.
 *
 * It throws rather than returning a tag because no caller can do anything useful
 * with a partially appended evidence line: the caller's job is to decide what a
 * failed write means for *its* artifact, and every one of them decides "nothing was
 * recorded". `fchmodSync` runs on every write, not only the first, which is what
 * tightens a file the operator or a stray umask widened.
 */
export function appendPrivateLine(path: string, line: string): void {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_CREAT |
        constants.O_APPEND |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    );
  } catch (error) {
    throw new PrivateStoreError(
      (error as NodeJS.ErrnoException).code === "ELOOP"
        ? "symlink_refused"
        : "unwritable",
      path,
    );
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a file`);
    fchmodSync(fd, PRIVATE_FILE_MODE);
    writeSync(fd, line);
  } catch (error) {
    throw new PrivateStoreError("unwritable", path, error);
  } finally {
    closeSync(fd);
  }
}

/**
 * A private-store write that did not happen, already classified.
 *
 * The classification is the caller's vocabulary (`symlink_refused` is a distinct
 * failure for capture, scenarios and manifests alike), so a store does not have to
 * inspect an errno it has no business interpreting.
 */
export class PrivateStoreError extends Error {
  readonly failure: PrivateStoreFailure;
  readonly path: string;
  constructor(failure: PrivateStoreFailure, path: string, cause?: unknown) {
    super(`${failure}: ${path}`, { cause });
    this.name = "PrivateStoreError";
    this.failure = failure;
    this.path = path;
  }
}

/**
 * Write one whole artifact, creating it and creating it only.
 *
 * `O_EXCL` is what makes "recorded evidence is immutable" true rather than
 * aspirational: a write that would replace an existing artifact is refused. There
 * is no temporary file and no rename, so there is no dangling temp file for a crash
 * to orphan; the single `writeSync` is preceded by a byte ceiling check in every
 * caller, and a failed write removes the file this call created so a truncated
 * artifact cannot be mistaken for evidence.
 */
export function writePrivateFile(
  path: string,
  text: string,
): PrivateStoreFailure | undefined {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_CREAT |
        constants.O_EXCL |
        constants.O_WRONLY |
        constants.O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return "already_exists";
    if (code === "ELOOP") return "symlink_refused";
    return "unwritable";
  }
  try {
    if (!fstatSync(fd).isFile()) return "not_a_file";
    fchmodSync(fd, PRIVATE_FILE_MODE);
    writeSync(fd, text);
    return undefined;
  } catch {
    // Only reachable for a file this call created, because `O_EXCL` failed any
    // write that found one already there.
    try {
      unlinkSync(path);
    } catch {
      // A file we could not finish writing and could not remove is reported below;
      // deleting it is not worth failing the report that tells the operator.
    }
    return "unwritable";
  } finally {
    closeSync(fd);
  }
}

/** Whether a path exists and is not a symlink, so a caller can report rather than create. */
export function privatePathUsable(path: string): boolean {
  return !existsSync(path) || !lstatSync(path).isSymbolicLink();
}
