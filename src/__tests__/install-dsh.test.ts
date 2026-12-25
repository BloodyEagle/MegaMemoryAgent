import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { execFileSyncMock, execSyncMock } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn(() => { throw Object.assign(new Error("isolated executable lookup"), { code: "ENOENT" }); }),
  execSyncMock: vi.fn(() => { throw new Error("shell execution forbidden"); }),
}));
vi.mock("child_process", () => ({ execFileSync: execFileSyncMock, execSync: execSyncMock }));

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const expectedEntry = path.join(projectRoot, "dist", "index.js");
const packageVersion = (JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8")) as { version: string }).version;
const realHomes = [...new Set([os.homedir(), process.env.HOME, process.env.USERPROFILE].filter((value): value is string => Boolean(value)))];
const realConfigPaths = realHomes.flatMap((home) => [
  ".dsh/cordis.patch.yml", ".dsh/AGENTS.md", ".dsh/skills/megamemory/SKILL.md",
  ".pi/agent/mcp.json", ".pi/agent/AGENTS.md", ".pi/agent/skills/megamemory/SKILL.md",
  ".claude.json", ".claude/CLAUDE.md", ".claude/skills/megamemory", ".codex/config.toml", ".codex/AGENTS.md",
  ".agents/skills/megamemory", ".config/opencode/opencode.json", ".config/kilo/kilo.jsonc", ".config/kilo/AGENTS.md",
  ".zcode/cli/config.json", ".zcode/AGENTS.md", ".bb/AGENTS.md", ".bb/skills/megamemory/SKILL.md",
  ".gemini/AGENTS.md", ".gemini/config/mcp_config.json", ".gemini/config/skills/megamemory/SKILL.md",
].map((relative) => path.join(home, relative)));

function treeSnapshot(roots: string[]): Record<string, string> {
  const entries: Record<string, string> = {};
  const visit = (file: string): void => {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      entries[file] = "missing";
      return;
    }
    if (stat.isSymbolicLink()) { entries[file] = `link:${fs.readlinkSync(file)}`; return; }
    if (stat.isDirectory()) {
      entries[file] = "directory";
      for (const child of fs.readdirSync(file).sort()) visit(path.join(file, child));
    } else entries[file] = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  };
  for (const root of [...new Set(roots)].sort()) visit(root);
  return entries;
}

let root: string;
let home: string;
let workspace: string;
let dshDir: string;
let previousCwd: string;
let previousExitCode: typeof process.exitCode;
let realBefore: Record<string, string>;
let output: string[];

beforeEach(() => {
  previousCwd = process.cwd();
  previousExitCode = process.exitCode;
  realBefore = treeSnapshot(realConfigPaths);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "megamemory-dsh-test-"));
  home = path.join(root, "home");
  workspace = path.join(root, "workspace");
  // DSH_HOME с пробелами/кириллицей — путь используется как есть.
  dshDir = path.join(root, "dsh данные & профиль");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  for (const [key, value] of Object.entries({
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData/Roaming"), LOCALAPPDATA: path.join(home, "AppData/Local"),
    XDG_CONFIG_HOME: path.join(home, ".config"), OPENCODE_CONFIG_DIR: path.join(home, ".config/opencode"),
    CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"), DSH_HOME: dshDir, BB_DATA_DIR: path.join(home, ".bb"),
    MEGAMEMORY_DB_PATH: path.join(root, "never-opened.db"),
  })) vi.stubEnv(key, value);
  process.chdir(workspace);
  process.exitCode = 0;
  output = [];
  execFileSyncMock.mockClear();
  execSyncMock.mockClear();
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { output.push(args.map(String).join(" ")); });
  vi.resetModules();
});
afterEach(() => {
  try {
    expect(execSyncMock).not.toHaveBeenCalled();
    expect(treeSnapshot(realConfigPaths), "real HOME config trees must remain unchanged").toEqual(realBefore);
  } finally {
    process.chdir(previousCwd);
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeFixture(file: string, content: string): void {
  expect(path.relative(root, file).startsWith("..")).toBe(false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

async function install(...flags: string[]): Promise<import("../install.js").InstallOutcome> {
  const { runInstall } = await import("../install.js");
  return runInstall(["--target", "dsh", ...flags]);
}

function patchPath(): string { return path.join(dshDir, "cordis.patch.yml"); }
function agentsPath(): string { return path.join(dshDir, "AGENTS.md"); }
function skillPath(): string { return path.join(dshDir, "skills", "megamemory", "SKILL.md"); }
const START = "# >>> megamemory: dsh mcp";
const END = "# <<< megamemory";

describe("install --target dsh", () => {
  it("creates cordis.patch.yml managed block, AGENTS.md and skill under DSH_HOME", async () => {
    const outcome = await install();
    expect(outcome.ok).toBe(true);
    expect(outcome.failed).toEqual([]);
    expect(process.exitCode).toBe(0);

    const patch = fs.readFileSync(patchPath(), "utf8");
    expect(patch.startsWith(`${START}\n`)).toBe(true);
    expect(patch).toContain("- insert:");
    expect(patch).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(patch).toContain("serverName: megamemory");
    expect(patch).toContain("transport: stdio");
    expect(patch).toContain(`command: ${JSON.stringify("node")}`);
    expect(patch).toContain(`args: ${JSON.stringify([expectedEntry])}`);
    expect(patch).toContain("cwd: !!js process.cwd()");
    expect(patch.trimEnd().endsWith(END)).toBe(true);

    const agents = fs.readFileSync(agentsPath(), "utf8");
    expect(agents).toContain("## Project Knowledge Graph");
    expect(agents).toContain(`<!-- megamemory:instructions v${packageVersion} -->`);
    expect(fs.readFileSync(skillPath(), "utf8")).toContain("MegaMemory-managed file");
    expect(fs.existsSync(path.join(home, ".dsh"))).toBe(false);
    expect(output.join("\n")).toMatch(/Restart dsh/);
  });

  it("appends the managed block to an existing patch file, preserving foreign entries", async () => {
    const foreign = "- id: mcp\n  config:\n    servers:\n      other:\n        transport: stdio\n        command: other-mcp\n";
    writeFixture(patchPath(), foreign);

    expect((await install()).ok).toBe(true);
    const first = fs.readFileSync(patchPath(), "utf8");
    expect(first.startsWith(foreign)).toBe(true);
    expect(first.match(new RegExp(START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(1);
    expect(first).toContain(END);

    // Повторная установка не дублирует блок и не трогает чужую часть.
    expect((await install()).ok).toBe(true);
    expect(fs.readFileSync(patchPath(), "utf8")).toBe(first);
    expect(first.indexOf("other-mcp")).toBeLessThan(first.indexOf(START));
  });

  it("replaces only its own managed block when foreign users patch after it", async () => {
    writeFixture(patchPath(), "# user header\n");
    expect((await install()).ok).toBe(true);
    const withBlock = fs.readFileSync(patchPath(), "utf8");
    const tail = "\n- id: after\n  disabled: true\n";
    fs.writeFileSync(patchPath(), withBlock + tail, "utf8");

    // Имитируем устаревший блок и проверяем замену на месте.
    const stale = fs.readFileSync(patchPath(), "utf8").replace("serverName: megamemory", "serverName: old");
    fs.writeFileSync(patchPath(), stale, "utf8");

    expect((await install()).ok).toBe(true);
    const updated = fs.readFileSync(patchPath(), "utf8");
    expect(updated).toContain("serverName: megamemory");
    expect(updated).not.toContain("serverName: old");
    expect(updated).toContain("- id: after");
    expect(updated).toContain("# user header");
    expect(updated.match(/megamemory: dsh mcp/g)).toHaveLength(1);
  });

  it("is byte-idempotent on repeated installs", async () => {
    expect((await install()).ok).toBe(true);
    const once = treeSnapshot([dshDir]);
    expect((await install()).ok).toBe(true);
    expect(treeSnapshot([dshDir])).toEqual(once);
  });

  it("refuses an unclosed managed block without modifying the file", async () => {
    const broken = `${START}\n- insert:\n    - id: megamemory\n`;
    writeFixture(patchPath(), broken);
    const outcome = await install();
    expect(outcome.ok).toBe(false);
    expect(outcome.failed[0]).toMatchObject({ target: "dsh", name: "MCP server config (cordis.patch.yml)" });
    expect(outcome.failed[0].error).toContain(patchPath());
    expect(fs.readFileSync(patchPath(), "utf8")).toBe(broken);
    expect(fs.existsSync(agentsPath())).toBe(false);
    expect(fs.existsSync(skillPath())).toBe(false);
  });

  it("leaves an unmarked foreign skill untouched", async () => {
    writeFixture(skillPath(), "# my custom skill\n");
    expect((await install()).ok).toBe(true);
    expect(fs.readFileSync(skillPath(), "utf8")).toBe("# my custom skill\n");
    expect(output.join("\n")).toContain("not marked as MegaMemory-managed");
  });
});
