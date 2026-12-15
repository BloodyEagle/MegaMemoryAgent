import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditHarnessError, auditFixture, type AuditFixture } from "./helpers/audit.js";
import { snapshotDb } from "../migrate.js";

// План 43, Ф9 (W2.5): snapshotDb отказывается снапшотить несуществующий
// источник; install --target codex не падает на quoted/dotted/unterminated
// ключах TOML и сохраняет опции.

const boundary = vi.hoisted(() => ({ unexpected: [] as string[] }));
vi.mock("child_process", () => {
  const blocked = (command: unknown, args?: unknown): never => {
    const text = String(command);
    const structured = /(?:^|[\\/])(?:where(?:\.exe)?|which)$/i.test(text) &&
      Array.isArray(args) && args.length === 1 && ["megamemory", "codex"].includes(String(args[0]));
    if (!structured && !/^(where|which) (megamemory|codex)$/.test(text)) boundary.unexpected.push(text);
    throw Object.assign(new Error("No external commands in installer fixtures"), { code: "ENOENT" });
  };
  return { execSync: blocked, exec: blocked, execFile: blocked, execFileSync: blocked, spawn: blocked, spawnSync: blocked, fork: blocked };
});

let fixture: AuditFixture;
let config: string;

beforeEach(() => {
  fixture = auditFixture();
  const { home } = fixture.isolateHome();
  vi.stubEnv("OPENCODE_CONFIG_DIR", path.join(home, "opencode"));
  vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
  vi.stubEnv("CODEX_HOME", path.join(home, ".codex"));
  config = path.join(home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(config), { recursive: true });
  boundary.unexpected.length = 0;
  vi.resetModules();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fixture.close();
  if (boundary.unexpected.length) {
    throw new AuditHarnessError(`Unexpected installer command(s): ${boundary.unexpected.join(", ")}`);
  }
});

async function installCodex(): Promise<string> {
  const { runInstall } = await import("../install.js");
  await runInstall(["--target", "codex"]);
  return fs.readFileSync(config, "utf8");
}

describe("migrate: snapshotDb (план 43, M01)", () => {
  it("M01 (K): несуществующий источник — исключение, назначение не создано", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-plan43-migrate-"));
    const source = path.join(dir, "missing.db");
    const dest = path.join(dir, "snapshot.db");
    expect(() => snapshotDb(source, dest)).toThrow(/источник не найден/);
    expect(fs.existsSync(dest)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("install --target codex: TOML-ключи (план 43, I01, I02; W2.5)", () => {
  it("I01 (K): dotted-ключ \"env\".\"FOO\" сохраняется, установка не падает", async () => {
    fs.writeFileSync(
      config,
      '[mcp_servers.megamemory]\ncommand = "old"\nargs = ["--old"]\n"env"."FOO" = "bar"\n',
      "utf8"
    );
    const updated = await installCodex();
    expect(updated).toContain('"env"."FOO" = "bar"');
    expect(updated).toContain('[mcp_servers.megamemory]\ncommand = "node"');
    expect(updated).not.toContain('command = "old"');
  });

  it("I02 (K): quoted-ключ с пробелом сохраняется; unterminated не роняет установку", async () => {
    fs.writeFileSync(
      config,
      '[mcp_servers.megamemory]\ncommand = "old"\nargs = ["--old"]\n"env"."MY KEY" = "v"\n"unterminated = 1\n',
      "utf8"
    );
    const updated = await installCodex();
    expect(updated).toContain('"env"."MY KEY" = "v"');
    expect(updated).toContain('command = "node"');
  });
});
