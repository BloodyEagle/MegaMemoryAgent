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
  ".pi/agent/mcp.json", ".pi/agent/AGENTS.md", ".pi/agent/skills/megamemory/SKILL.md",
  ".claude.json", ".claude/CLAUDE.md", ".claude/skills/megamemory", ".codex/config.toml", ".codex/AGENTS.md",
  ".agents/skills/megamemory", ".config/opencode/opencode.json", ".config/kilo/kilo.jsonc", ".config/kilo/AGENTS.md",
  ".zcode/cli/config.json", ".zcode/AGENTS.md", ".dsh/cordis.patch.yml", ".dsh/AGENTS.md",
  ".dsh/skills/megamemory/SKILL.md", ".bb/AGENTS.md", ".bb/skills/megamemory/SKILL.md",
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

interface PiConfig { mcpServers?: Record<string, Record<string, unknown>>; [key: string]: unknown }
let root: string;
let home: string;
let workspace: string;
let agentDir: string;
let previousCwd: string;
let previousExitCode: typeof process.exitCode;
let realBefore: Record<string, string>;
let output: string[];

beforeEach(() => {
  previousCwd = process.cwd();
  previousExitCode = process.exitCode;
  realBefore = treeSnapshot(realConfigPaths);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "megamemory-pi-test-"));
  home = path.join(root, "home");
  workspace = path.join(root, "workspace");
  // PI_CODING_AGENT_DIR с пробелами/кириллицей — путь используется как есть.
  agentDir = path.join(root, "pi agent данные");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  for (const [key, value] of Object.entries({
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData/Roaming"), LOCALAPPDATA: path.join(home, "AppData/Local"),
    XDG_CONFIG_HOME: path.join(home, ".config"), OPENCODE_CONFIG_DIR: path.join(home, ".config/opencode"),
    CODEX_HOME: path.join(home, ".codex"), CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    PI_CODING_AGENT_DIR: agentDir, DSH_HOME: path.join(home, ".dsh"), BB_DATA_DIR: path.join(home, ".bb"),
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
  return runInstall(["--target", "pi", ...flags]);
}

function mcpPath(): string { return path.join(agentDir, "mcp.json"); }
function agentsPath(): string { return path.join(agentDir, "AGENTS.md"); }
function skillPath(): string { return path.join(agentDir, "skills", "megamemory", "SKILL.md"); }

describe("install --target pi", () => {
  it("installs mcp.json, AGENTS.md and skill into PI_CODING_AGENT_DIR", async () => {
    const outcome = await install();
    expect(outcome.ok).toBe(true);
    expect(outcome.failed).toEqual([]);
    expect(process.exitCode).toBe(0);

    const config = JSON.parse(fs.readFileSync(mcpPath(), "utf8")) as PiConfig;
    expect(config.mcpServers?.megamemory).toEqual({ command: "node", args: [expectedEntry] });

    const agents = fs.readFileSync(agentsPath(), "utf8");
    expect(agents).toContain("## Project Knowledge Graph");
    expect(agents).toContain(`<!-- megamemory:instructions v${packageVersion} -->`);

    const skill = fs.readFileSync(skillPath(), "utf8");
    expect(skill).toContain("MegaMemory-managed file");

    // Ни HOME/.pi, ни чужие каталоги не создаются при активном PI_CODING_AGENT_DIR.
    expect(fs.existsSync(path.join(home, ".pi"))).toBe(false);
    const printed = output.join("\n");
    for (const file of [mcpPath(), agentsPath(), skillPath()]) expect(printed).toContain(file);
    expect(printed).toMatch(/Reload Pi/);
  });

  it("preserves foreign servers, options and env of the existing megamemory record", async () => {
    const options = { env: { MEGAMEMORY_DB_PATH: "custom.db", MEGAMEMORY_SEARCH: "fts" }, disabledTools: ["remove_concept"], timeout: 30 };
    writeFixture(mcpPath(), `${JSON.stringify({
      theme: "keep",
      mcpServers: {
        megamemory: { ...options, command: "old", args: ["--old"] },
        other: { command: "other", args: ["x"] },
      },
    }, null, 2)}\n`);

    expect((await install()).ok).toBe(true);
    const config = JSON.parse(fs.readFileSync(mcpPath(), "utf8")) as PiConfig;
    expect(config.mcpServers?.megamemory).toEqual({ ...options, command: "node", args: [expectedEntry] });
    expect(config.mcpServers?.other).toEqual({ command: "other", args: ["x"] });
    expect(config.theme).toBe("keep");
  });

  it("is byte-idempotent on repeated installs", async () => {
    expect((await install()).ok).toBe(true);
    const once = treeSnapshot([agentDir]);
    expect((await install()).ok).toBe(true);
    expect(treeSnapshot([agentDir])).toEqual(once);
    expect(fs.readFileSync(agentsPath(), "utf8").match(/## Project Knowledge Graph/g)).toHaveLength(1);
  });

  it("rejects broken mcp.json with path and leaves other targets untouched", async () => {
    const broken = '{\n  "mcpServers": {\n';
    writeFixture(mcpPath(), broken);
    const outcome = await install();
    expect(outcome.ok).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(outcome.failed[0]).toMatchObject({ target: "pi", name: "MCP server config" });
    expect(outcome.failed[0].error).toContain(mcpPath());
    expect(fs.readFileSync(mcpPath(), "utf8")).toBe(broken);
    expect(fs.existsSync(agentsPath())).toBe(false);
    expect(fs.existsSync(skillPath())).toBe(false);
  });

  it("leaves an unmarked foreign skill untouched with a warning", async () => {
    writeFixture(skillPath(), "# my custom skill\n");
    expect((await install()).ok).toBe(true);
    expect(fs.readFileSync(skillPath(), "utf8")).toBe("# my custom skill\n");
    expect(output.join("\n")).toContain("not marked as MegaMemory-managed");
  });

  it("rejects an unsupported mcpServers shape without writing", async () => {
    const prior = JSON.stringify({ mcpServers: [] }, null, 2) + "\n";
    writeFixture(mcpPath(), prior);
    const outcome = await install();
    expect(outcome.ok).toBe(false);
    expect(fs.readFileSync(mcpPath(), "utf8")).toBe(prior);
  });
});
