import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkForeignSh,
  readBlock,
  removeBlock,
  upsertBlock,
  type ManagedBlockSpec,
} from "../managed-block.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "megamemory-managed-block-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

const textSpec: ManagedBlockSpec = {
  startMarker: "# >>> megamemory:sync",
  endMarker: "# <<< megamemory:sync",
  body: "!.megamemory/\n.megamemory/*\n!.megamemory/shared.db",
  eolMode: "preserve",
  errorPrefix: "megamemory sync",
};

describe("managed-block", () => {
  it("writes a CRLF block into a CRLF file and restores original bytes verbatim on remove", () => {
    const dir = makeTempDir();
    for (const original of ["node_modules/\r\ndist/\r\n", "node_modules/\r\ndist"]) {
      const file = path.join(dir, original.endsWith("\r\n") ? "with-crlf" : "without-crlf");
      const origBuf = Buffer.from(original, "utf8");
      fs.writeFileSync(file, origBuf);

      const installed = upsertBlock(file, textSpec);
      expect(installed.status).toBe("installed");
      expect(installed.eol).toBe("\r\n");

      const after = fs.readFileSync(file);
      const afterText = after.toString("utf8");
      expect(afterText).toContain("# >>> megamemory:sync (managed block — не править вручную)\r\n");
      expect(afterText).toContain("!.megamemory/shared.db\r\n# <<< megamemory:sync\r\n");
      // No lone LF anywhere in the CRLF file
      expect(afterText.replace(/\r\n/g, "")).not.toContain("\n");

      // Idempotent second call
      const again = upsertBlock(file, textSpec);
      expect(again.status).toBe("already_present");
      expect(fs.readFileSync(file).equals(after)).toBe(true);

      // Remove restores original bytes verbatim
      const removed = removeBlock(file, textSpec);
      expect(removed.status).toBe("removed");
      expect(fs.readFileSync(file).equals(origBuf)).toBe(true);
    }
  });

  it("creates and deletes a new text file cleanly on upsert/remove", () => {
    const dir = makeTempDir();
    const file = path.join(dir, ".gitattributes");
    const spec: ManagedBlockSpec = {
      startMarker: "# >>> megamemory:sync",
      endMarker: "# <<< megamemory:sync",
      body: ".megamemory/shared.db binary",
      eolMode: "preserve",
    };

    const res = upsertBlock(file, spec);
    expect(res.status).toBe("installed");
    expect(res.origin).toBe("created");
    expect(fs.existsSync(file)).toBe(true);

    const block = readBlock(fs.readFileSync(file), spec);
    expect(block?.origin).toBe("created");
    expect(block?.eol).toBe("\n");

    const rem = removeBlock(file, spec);
    expect(rem.status).toBe("removed");
    expect(fs.existsSync(file)).toBe(false);
  });

  it("refuses BOM, bare CR, CR in LF mode, and duplicate markers without modifying the file", () => {
    const dir = makeTempDir();

    // 1. UTF-8 BOM
    const bomFile = path.join(dir, "bom.txt");
    const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("node_modules/\n")]);
    fs.writeFileSync(bomFile, bomBytes);
    expect(() => upsertBlock(bomFile, textSpec)).toThrow(/BOM/);
    expect(fs.readFileSync(bomFile).equals(bomBytes)).toBe(true);

    // 2. Bare CR in preserve mode
    const crFile = path.join(dir, "bare-cr.txt");
    const crBytes = Buffer.from("node_modules/\rdist/\n");
    fs.writeFileSync(crFile, crBytes);
    expect(() => upsertBlock(crFile, textSpec)).toThrow(/CR/);
    expect(fs.readFileSync(crFile).equals(crBytes)).toBe(true);

    // 3. CRLF in strict LF mode
    const lfOnlySpec: ManagedBlockSpec = { ...textSpec, eolMode: "lf" };
    const crlfFile = path.join(dir, "crlf-in-lf.txt");
    const crlfBytes = Buffer.from("node_modules/\r\n");
    fs.writeFileSync(crlfFile, crlfBytes);
    expect(() => upsertBlock(crlfFile, lfOnlySpec)).toThrow(/CR/);
    expect(fs.readFileSync(crlfFile).equals(crlfBytes)).toBe(true);

    // 4. Duplicate markers
    const dupFile = path.join(dir, "dup.txt");
    const dupBytes = Buffer.from(
      "# >>> megamemory:sync (managed block — не править вручную)\n"
      + "# megamemory:origin=created\n"
      + "!.megamemory/\n"
      + "# <<< megamemory:sync\n"
      + "# >>> megamemory:sync (managed block — не править вручную)\n"
      + "# <<< megamemory:sync\n",
    );
    fs.writeFileSync(dupFile, dupBytes);
    expect(() => upsertBlock(dupFile, textSpec)).toThrow(/managed block/);
    expect(() => removeBlock(dupFile, textSpec)).toThrow(/managed block/);
    expect(fs.readFileSync(dupFile).equals(dupBytes)).toBe(true);

    // 5. checkForeignSh rejects CRLF shebang and BOM
    expect(() => checkForeignSh(Buffer.from("#!/bin/sh\r\necho hi\r\n"))).toThrow();
    expect(() => checkForeignSh(Buffer.from("\uFEFF#!/bin/sh\necho hi\n"))).toThrow();
    expect(() => checkForeignSh(Buffer.from("#!/bin/sh\necho hi\n"))).not.toThrow();
  });
});
