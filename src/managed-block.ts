import fs from "node:fs";
import path from "node:path";

export type ManagedBlockOrigin = "created" | "empty" | "append" | "append-lf";
export type ManagedBlockEol = "\n" | "\r\n";

export interface ManagedBlock {
  start: number;
  end: number;
  origin: ManagedBlockOrigin;
  eol: ManagedBlockEol;
  /** Normalized LF body inside the block (without markers, origin line, or trailing newline). */
  body: string;
}

export interface ManagedBlockSpec {
  startMarker: string;
  endMarker: string;
  /** Suffix appended to startMarker on the opening line (default: " (managed block — не править вручную)"). */
  startSuffix?: string;
  /** Block body lines separated by LF (without markers, origin line, or trailing newline). */
  body: string;
  /** Optional file header written when creating a new or empty file (e.g. "#!/bin/sh\n"). */
  header?: string;
  /** When true, enforces POSIX sh shebang on non-empty foreign files and sets executable mode bits. */
  executable?: boolean;
  /** "lf" forbids CR inside the block (hooks); "preserve" matches CRLF/LF of existing text files. */
  eolMode: "lf" | "preserve";
  /** Prefix used in error messages (default: "megamemory"). */
  errorPrefix?: string;
  /** Optional custom error message when foreign POSIX sh validation fails. */
  foreignShError?: string;
  /** Optional custom body validator when exact body comparison is not desired (e.g. dynamic paths on status/uninstall). */
  validateBody?: (normalizedBody: string) => boolean;
}

export interface UpsertBlockResult {
  status: "installed" | "updated" | "already_present";
  origin: ManagedBlockOrigin;
  hadForeignBytes: boolean;
  eol: ManagedBlockEol;
}

export interface RemoveBlockResult {
  status: "removed" | "absent";
  origin?: ManagedBlockOrigin;
}

const DEFAULT_START_SUFFIX = " (managed block — не править вручную)";

function lstatOptional(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Validate that the target file (if present) is a regular file and none of its parent directories are symlinks.
 * @param file Absolute file path to validate.
 * @param errorPrefix Prefix for error messages.
 * @returns `fs.Stats` if the file exists, otherwise `undefined`.
 */
export function checkSafeFilePath(file: string, errorPrefix = "megamemory"): fs.Stats | undefined {
  const target = lstatOptional(file);
  if (target && (target.isSymbolicLink() || !target.isFile())) {
    throw new Error(`${errorPrefix}: ожидается обычный файл, не symlink/каталог: ${file}`);
  }
  let parent = path.dirname(file);
  while (true) {
    const entry = lstatOptional(parent);
    if (entry && (entry.isSymbolicLink() || !entry.isDirectory())) {
      throw new Error(`${errorPrefix}: небезопасный каталог (symlink/не каталог): ${parent}`);
    }
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  return target;
}

function hasUtf8Bom(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

function hasBareCr(bytes: Buffer): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] !== 10) return true;
  }
  return false;
}

function renderBlock(spec: ManagedBlockSpec, origin: ManagedBlockOrigin, eol: ManagedBlockEol): string {
  const startSuffix = spec.startSuffix ?? DEFAULT_START_SUFFIX;
  const bodyLines = spec.body.length > 0 ? `${spec.body.replace(/\n/g, eol)}${eol}` : "";
  return `${spec.startMarker}${startSuffix}${eol}# megamemory:origin=${origin}${eol}${bodyLines}${spec.endMarker}${eol}`;
}

/**
 * Validate that a non-empty foreign hook file starts with a POSIX sh shebang using LF and contains no NUL bytes.
 * @param bytes Existing file contents.
 * @param errorMessage Custom error message on failure.
 */
export function checkForeignSh(bytes: Buffer, errorMessage?: string): void {
  if (bytes.length === 0) return;
  const newline = bytes.indexOf(10);
  const shebang = bytes.subarray(0, newline === -1 ? bytes.length : newline).toString("utf8");
  // Do not rewrite BOM/CRLF or convert another interpreter into sh.
  if (bytes.includes(0) || !/^#![ \t]*(?:\/(?:usr\/)?bin\/sh|\/usr\/bin\/env[ \t]+sh)[ \t]*$/.test(shebang)) {
    throw new Error(
      errorMessage ?? "megamemory: чужой хук должен иметь POSIX sh shebang с LF, без BOM; файл не изменён.",
    );
  }
}

function checkForeignText(bytes: Buffer, eolMode: "lf" | "preserve", errorPrefix: string): ManagedBlockEol {
  if (bytes.length === 0) return "\n";
  if (bytes.includes(0) || hasUtf8Bom(bytes)) {
    throw new Error(`${errorPrefix}: файл содержит BOM или NUL-байт; файл не изменён.`);
  }
  if (eolMode === "lf") {
    if (bytes.includes(13)) {
      throw new Error(`${errorPrefix}: файл содержит CR (CRLF); ожидается LF; файл не изменён.`);
    }
    return "\n";
  }
  if (hasBareCr(bytes)) {
    throw new Error(`${errorPrefix}: файл содержит одиночный CR; файл не изменён.`);
  }
  return bytes.includes(13) ? "\r\n" : "\n";
}

/**
 * Pre-validate a target file before writing: verifies safe path, existing block integrity,
 * and foreign file format (POSIX sh or text BOM/CR rules) without modifying the file.
 * @param filePath Absolute path to the target file.
 * @param spec Managed block specification.
 */
export function validateBlockTarget(filePath: string, spec: ManagedBlockSpec): void {
  const prefix = spec.errorPrefix ?? "megamemory";
  const entry = checkSafeFilePath(filePath, prefix);
  const bytes = entry ? fs.readFileSync(filePath) : Buffer.alloc(0);
  const existing = readBlock(bytes, spec);
  if (existing) return;
  if (spec.executable) {
    checkForeignSh(bytes, spec.foreignShError);
  } else {
    checkForeignText(bytes, spec.eolMode, prefix);
  }
}

function isMarkerAfterBoundary(bytes: Buffer, afterIdx: number, isStart: boolean, suffixFirstByte: number): boolean {
  if (afterIdx >= bytes.length) return true;
  const b = bytes[afterIdx];
  if (b === 10 || b === 13) return true;
  if (isStart && (b === 32 || (suffixFirstByte !== -1 && b === suffixFirstByte))) return true;
  return false;
}

function findMarkerOccurrences(
  bytes: Buffer,
  marker: string,
  isStart: boolean,
  suffixFirstByte = -1,
): number[] {
  const markerBuf = Buffer.from(marker, "utf8");
  const hits: number[] = [];
  let from = 0;
  while (from < bytes.length) {
    const idx = bytes.indexOf(markerBuf, from);
    if (idx === -1) break;
    if (isMarkerAfterBoundary(bytes, idx + markerBuf.length, isStart, suffixFirstByte)) {
      hits.push(idx);
    }
    from = idx + 1;
  }
  return hits;
}

/**
 * Locate and validate a managed block inside raw file bytes.
 * @param bytes Raw file contents.
 * @param spec Managed block specification.
 * @returns Block offsets, origin, and EOL if present; `undefined` if no markers exist.
 */
export function readBlock(bytes: Buffer, spec: ManagedBlockSpec): ManagedBlock | undefined {
  const prefix = spec.errorPrefix ?? "megamemory";
  const fail = (): never => {
    throw new Error(`${prefix}: повреждённый или повторяющийся managed block; файл не изменён.`);
  };

  const startSuffix = spec.startSuffix ?? DEFAULT_START_SUFFIX;
  const suffixFirstByte = startSuffix.length > 0 ? Buffer.from(startSuffix, "utf8")[0] : -1;
  const startHits = findMarkerOccurrences(bytes, spec.startMarker, true, suffixFirstByte);
  const stopHits = findMarkerOccurrences(bytes, spec.endMarker, false);
  if (startHits.length === 0 && stopHits.length === 0) return undefined;
  if (startHits.length !== 1 || stopHits.length !== 1 || stopHits[0] <= startHits[0]) {
    return fail();
  }
  const start = startHits[0];
  const stop = stopHits[0];
  if (start > 0 && bytes[start - 1] !== 10) return fail();

  const openBase = `${spec.startMarker}${startSuffix}`;
  const openBaseLen = Buffer.byteLength(openBase);
  if (!bytes.subarray(start, start + openBaseLen).equals(Buffer.from(openBase))) return fail();

  let eol: ManagedBlockEol;
  const afterOpen = start + openBaseLen;
  if (spec.eolMode === "preserve" && bytes[afterOpen] === 13 && bytes[afterOpen + 1] === 10) {
    eol = "\r\n";
  } else if (bytes[afterOpen] === 10) {
    eol = "\n";
  } else {
    return fail();
  }

  const begin = `${openBase}${eol}`;
  const end = `${spec.endMarker}${eol}`;
  const endLen = Buffer.byteLength(end);
  if (
    bytes[stop - 1] !== 10
    || (eol === "\r\n" && (stop < 2 || bytes[stop - 2] !== 13))
    || !bytes.subarray(stop, stop + endLen).equals(Buffer.from(end))
  ) {
    return fail();
  }

  const text = bytes.subarray(start, stop).toString("utf8");
  if (text.includes("\0")) return fail();
  if (eol === "\n" && text.includes("\r")) return fail();
  if (eol === "\r\n") {
    const rawInside = bytes.subarray(start, stop);
    if (hasBareCr(rawInside)) return fail();
    for (let i = 0; i < rawInside.length; i++) {
      if (rawInside[i] === 10 && (i === 0 || rawInside[i - 1] !== 13)) return fail();
    }
  }

  const afterBegin = text.slice(begin.length);
  const originPattern = eol === "\r\n"
    ? /^# megamemory:origin=(created|empty|append|append-lf)\r\n/
    : /^# megamemory:origin=(created|empty|append|append-lf)\n/;
  const match = afterBegin.match(originPattern);
  if (!match) return fail();
  const origin = match[1] as ManagedBlockOrigin;
  const blockEnd = stop + endLen;

  const rawBody = afterBegin.slice(match[0].length);
  const normalizedBody = (eol === "\r\n" ? rawBody.replace(/\r\n/g, "\n") : rawBody).replace(/\n$/, "");

  if (spec.validateBody) {
    if (!spec.validateBody(normalizedBody)) return fail();
  } else {
    const expected = Buffer.from(renderBlock(spec, origin, eol));
    if (!bytes.subarray(start, blockEnd).equals(expected)) return fail();
  }

  const filePrefix = bytes.subarray(0, start);
  if (spec.header !== undefined) {
    if ((origin === "created" || origin === "empty") && !filePrefix.equals(Buffer.from(spec.header))) return fail();
  } else if ((origin === "created" || origin === "empty") && filePrefix.length !== 0) {
    return fail();
  }

  if (origin === "append-lf") {
    const eolBytes = Buffer.from(eol);
    if (
      filePrefix.length < eolBytes.length
      || !filePrefix.subarray(filePrefix.length - eolBytes.length).equals(eolBytes)
    ) {
      return fail();
    }
  }

  return { start, end: blockEnd, origin, eol, body: normalizedBody };
}

/**
 * Insert a managed block into a file if absent, or update an outdated valid managed block in place,
 * preserving existing bytes and line endings.
 * @param filePath Absolute path to the target file.
 * @param spec Managed block specification.
 * @returns Status indicating whether the block was installed, updated, or already present.
 */
export function upsertBlock(filePath: string, spec: ManagedBlockSpec): UpsertBlockResult {
  const prefix = spec.errorPrefix ?? "megamemory";
  const entry = checkSafeFilePath(filePath, prefix);
  const bytes = entry ? fs.readFileSync(filePath) : Buffer.alloc(0);
  const existing = readBlock(bytes, spec);
  if (existing) {
    const expected = Buffer.from(renderBlock(spec, existing.origin, existing.eol));
    const currentSlice = bytes.subarray(existing.start, existing.end);
    if (!currentSlice.equals(expected)) {
      const updated = Buffer.concat([
        bytes.subarray(0, existing.start),
        expected,
        bytes.subarray(existing.end),
      ]);
      fs.writeFileSync(filePath, updated);
      if (spec.executable && entry) {
        fs.chmodSync(filePath, entry.mode | 0o111);
      }
      return { status: "updated", origin: existing.origin, hadForeignBytes: existing.start > 0, eol: existing.eol };
    }
    if (spec.executable && entry) {
      fs.chmodSync(filePath, entry.mode | 0o111);
    }
    return { status: "already_present", origin: existing.origin, hadForeignBytes: existing.start > 0, eol: existing.eol };
  }

  let eol: ManagedBlockEol;
  if (spec.executable) {
    checkForeignSh(bytes, spec.foreignShError);
    eol = "\n";
  } else {
    eol = checkForeignText(bytes, spec.eolMode, prefix);
  }

  const eolBytes = Buffer.from(eol);
  const endsWithEol = bytes.length >= eolBytes.length
    && bytes.subarray(bytes.length - eolBytes.length).equals(eolBytes);
  const origin: ManagedBlockOrigin = !entry
    ? "created"
    : bytes.length === 0
      ? "empty"
      : endsWithEol
        ? "append"
        : "append-lf";

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rendered = renderBlock(spec, origin, eol);
  if (bytes.length === 0) {
    const headerBuf = spec.header ? Buffer.from(spec.header) : Buffer.alloc(0);
    fs.writeFileSync(filePath, Buffer.concat([headerBuf, Buffer.from(rendered)]), { flag: entry ? "w" : "wx" });
  } else {
    fs.appendFileSync(filePath, `${origin === "append-lf" ? eol : ""}${rendered}`);
  }
  if (spec.executable) {
    fs.chmodSync(filePath, (entry?.mode ?? 0o644) | 0o111);
  }
  return { status: "installed", origin, hadForeignBytes: bytes.length > 0, eol };
}

/**
 * Remove a managed block from a file, restoring foreign bytes verbatim and removing files created by megamemory.
 * @param filePath Absolute path to the target file.
 * @param spec Managed block specification.
 * @returns Status indicating whether the block was removed or absent.
 */
export function removeBlock(filePath: string, spec: ManagedBlockSpec): RemoveBlockResult {
  const prefix = spec.errorPrefix ?? "megamemory";
  const entry = checkSafeFilePath(filePath, prefix);
  const bytes = entry ? fs.readFileSync(filePath) : Buffer.alloc(0);
  const block = readBlock(bytes, spec);
  if (!block) return { status: "absent" };

  let filePrefix = bytes.subarray(0, block.start);
  const suffix = bytes.subarray(block.end);
  if (block.origin === "append-lf") {
    filePrefix = filePrefix.subarray(0, filePrefix.length - Buffer.byteLength(block.eol));
  }
  if ((block.origin === "created" || block.origin === "empty") && suffix.length === 0) {
    if (block.origin === "created") fs.unlinkSync(filePath);
    else fs.writeFileSync(filePath, Buffer.alloc(0));
  } else {
    fs.writeFileSync(filePath, Buffer.concat([filePrefix, suffix]));
  }
  return { status: "removed", origin: block.origin };
}
