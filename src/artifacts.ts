import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { KnowledgeDB } from "./db.js";
// 2.1.13 F2: разбор ссылок — один модуль для check_artifacts и bench.
import { classifyRef, parseRef } from "./refs.js";
import { resolveRepoRoot, toPortableRepoPath } from "./db-path.js";
import { parseJsonArrayOfStrings } from "./json-refs.js";
import type {
  CheckArtifactsInput,
  CheckArtifactsOutput,
  MissingArtifact,
  NodeArtifactRow,
} from "./types.js";

/**
 * 2.1.3 F2: digests of the external artifacts a node references (files, git
 * blobs, git refs). The explicit check_artifacts is the ONLY writer — reads
 * (including the support check) never hash files: background hashing on every
 * read is both a privacy and a cost decision. kind = 'url' is deliberately
 * out of scope for this release: network access from the MCP server is a
 * separate decision (timeouts, proxies, privacy).
 *
 * The verdict for support_check is derived BY CONTENT, not by clocks: at
 * confirmation time the digest of the support's observed artifacts is saved
 * INTO the snapshot (support_baselines.artifacts_digest); a check compares
 * the current observation against that saved value. A first-ever check after
 * the confirmation signals nothing (nothing was saved), a file that changed
 * twice still signals (the comparison is against the confirmed value), and a
 * re-confirmation clears the signal.
 *
 * 2.1.12 F2: kind = 'git_ref' — ссылки на объекты git (git:tag:<name>,
 * git:commit:<sha>, git:branch:<name>). digest = разрешённый sha коммита
 * (`git rev-parse <ref>^{commit}`); тег переехал / ветка уехала -> другой
 * sha -> changed; ref исчез -> missing. Сетевых вызовов нет — только
 * локальный git. Прямой вызов без input.repo переиспользует repo_path первого
 * разрешения; MCP передаёт startup --repo явно при каждой проверке, поэтому
 * новый startup-путь перезакрепляет git-ref.
 *
 * 2.1.13 F2: файловые ссылки несут локаторы (src/db.ts:605-643, a.ts#L12).
 * Файловой системе уходит только путь (src/refs.ts), хеш — по всему файлу:
 * локатор ограничивает цитирование, не область хеша.
 */

/** Bump when the payload shape changes; old values honestly stop matching. */
const ARTIFACTS_DIGEST_VERSION = "v1";

export type { ArtifactKind, ClassifiedRef } from "./refs.js";

/** sha256 over a stream; size counted on the way through. */
function hashStream(stream: NodeJS.ReadableStream): Promise<{ digest: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let size = 0;
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      hash.update(buf);
      size += buf.length;
    });
    stream.on("end", () => resolve({ digest: hash.digest("hex"), size }));
    stream.on("error", reject);
  });
}

/** Stream the file; null when it does not exist (missing is not a crash). */
export async function hashFile(absPath: string): Promise<{ digest: string; size: number } | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  return hashStream(fs.createReadStream(absPath));
}

/** Run git, collect stdout (bounded by the blob size we are willing to read). */
export function runGit(args: string[], cwd: string, maxBuffer: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // W3.3: windowsHide — на Windows spawn консольных процессов не должен
    // мигать окнами; на платформах без консоли опция безвредна.
    const child = spawn("git", args, { cwd, windowsHide: true });
    const chunks: Buffer[] = [];
    let total = 0;
    // RV-09 (W3.3): после первого settle поздние события не мутируют chunks
    // и не звают resolve/reject повторно.
    let settled = false;
    const settle = (done: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(() => reject(new Error("git timed out")));
    }, 10_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBuffer) {
        child.kill();
        settle(() => reject(new Error("git output exceeded the buffer")));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.on("error", (err) => {
      settle(() => reject(err));
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code === 0) settle(() => resolve(Buffer.concat(chunks)));
      else settle(() => reject(new Error(`git ${args[0]} exited with ${code}`)));
    });
  });
}

/**
 * git_blob: `git rev-parse` verifies the rev (and that the directory is under
 * git at all), `git cat-file` streams the blob content. Any failure — not a
 * repo, bad rev, path not in the rev — reads as missing, never a crash.
 */
/** P2 (freshness.ts) переиспользует ту же механику — один договор git-хеша. */
export async function hashGitBlob(
  rev: string,
  ref: string,
  cwd: string
): Promise<{ digest: string; size: number } | null> {
  const MAX_BLOB = 64 * 1024 * 1024;
  try {
    await runGit(["rev-parse", "--verify", rev], cwd, 4096);
    const content = await runGit(["cat-file", "blob", ref], cwd, MAX_BLOB);
    const digest = createHash("sha256").update(content).digest("hex");
    return { digest, size: content.length };
  } catch (err) {
    // W3.3: ENOENT может значить и «нет git», и «нет каталога cwd». Отсутствующий
    // каталог — это missing (не crash), а не «git не найден».
    if (isGitMissing(err) && fs.existsSync(cwd)) rethrowGitMissing(err);
    return null;
  }
}

/**
 * 2.1.12 F2: честная ошибка, когда git-а нет в системе (ENOENT) — тихий
 * «unchanged» на машине без git хуже явного падения: отсутствие инструмента
 * не доказывает, что тег не переехал.
 */
function isGitMissing(err: unknown): boolean {
  return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
}
function rethrowGitMissing(err: unknown): never {
  throw new Error(
    "git не найден в системе — git:-опоры не проверить. Установи git или передай --repo с локальной копией."
  );
}

/**
 * 2.1.12 F2: разрешить git:tag|commit|branch в sha коммита
 * (`git rev-parse --verify <ref>^{commit}`). null — ref не резолвится
 * (тег не существует, sha не в репо): missing, не падение.
 * Явные refs/*-пути для tag/branch снимают неоднозначность «тег и ветка
 * с одним именем».
 */
/** P2 (freshness.ts): разрешение git-ref для адресной проверки без дублей. */
export async function resolveGitRefSha(
  scheme: "tag" | "commit" | "branch",
  name: string,
  cwd: string
): Promise<string | null> {
  const spec =
    scheme === "tag"
      ? `refs/tags/${name}^{commit}`
      : scheme === "branch"
        ? `refs/heads/${name}^{commit}`
        : `${name}^{commit}`;
  try {
    const out = (await runGit(["rev-parse", "--verify", spec], cwd, 4096)).toString("utf8").trim();
    return /^[0-9a-f]{40}$/.test(out) ? out : null;
  } catch (err) {
    // W3.3: отсутствующий каталог — missing, а не «git не найден».
    if (isGitMissing(err) && fs.existsSync(cwd)) rethrowGitMissing(err);
    return null;
  }
}

/**
 * Plan 04 K-11: the ACTIVE observation set — observed rows whose ref is still
 * among the node's current file_refs. Observations of references that have
 * since been removed from the node stay in node_artifacts as history (their
 * checked_at/changed_at are kept), but they must not feed the artifacts
 * digest: the composition of refs is itself versioned evidence, so
 * withdrawing/replacing the last file_ref changes the digest the confirmed
 * snapshot holds. Rows are the caller's fetch — the helper only filters.
 */
export function activeArtifactRows(
  node: { file_refs: string | null },
  rows: NodeArtifactRow[]
): NodeArtifactRow[] {
  // W4.3: единый безопасный разбор file_refs.
  const refs = parseJsonArrayOfStrings(node.file_refs) ?? [];
  if (refs.length === 0) return [];
  const active = new Set(refs);
  return rows.filter((r) => active.has(r.ref));
}

/**
 * The combined artifacts digest of a node: sha256 over its observed artifact
 * rows sorted by (kind, ref). A missing row digest contributes the empty
 * string. NULL when the node has no observed artifacts — "nothing observed"
 * must stay distinguishable from "observed and matching" (a confirmation
 * before any check saves NULL and never signals).
 */
export function artifactsDigestOf(rows: NodeArtifactRow[]): string | null {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort((a, b) =>
    a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0
  );
  const payload = sorted
    .map((r) => `${r.kind}\t${r.ref}\t${r.digest ?? ""}`)
    .join("\n");
  return createHash("sha256")
    .update(ARTIFACTS_DIGEST_VERSION + "\n" + payload)
    .digest("hex");
}

/**
 * 2.1.3 F2: check_artifacts — hash the referenced artifacts of the given
 * nodes, record the observations, report divergences against the PREVIOUS
 * observation. The snapshot comparison (artifact_changed) is a separate,
 * read-only derivation the support check performs on its own.
 *
 * max_files bounds the WORK: (node, ref) pairs beyond the cap are not touched
 * and reported via truncated: true. Nodes are taken in the order passed, refs
 * in file_refs order — the cut is deterministic.
 */
function observationSnapshot(rows: NodeArtifactRow[]): string {
  return JSON.stringify([...rows]
    .sort((a, b) => a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0)
    .map((row) => [row.kind, row.ref, row.digest, row.prev_digest, row.size_bytes,
      row.checked_at, row.changed_at, row.checked_by, row.repo_path ?? null]));
}

export async function checkArtifacts(
  db: KnowledgeDB,
  input: CheckArtifactsInput
): Promise<CheckArtifactsOutput> {
  if (!Array.isArray(input.node_ids)) {
    throw new Error("check_artifacts: node_ids обязателен (массив id узлов).");
  }
  const maxFiles = input.max_files ?? 50;
  if (!Number.isFinite(maxFiles) || !Number.isInteger(maxFiles) || maxFiles < 1) {
    throw new Error(
      `check_artifacts: max_files должен быть целым ≥ 1, получено: ${String(input.max_files)}.`
    );
  }
  // R-04 (plan 04): an explicitly passed cwd is the override — it re-pins the
  // root on the observation rows. When not passed, the pinned root wins, so
  // one raw ref cannot silently switch files or repositories between checks
  // (git:-refs were pinned this way since 2.1.12; file refs are pinned now).
  const explicitCwd = input.cwd ?? null;
  const cwd = explicitCwd ?? process.cwd();

  const output: CheckArtifactsOutput = { checked: 0, changed: [], missing: [], truncated: false };
  const now = new Date().toISOString();

  const seen = new Set<string>();
  outer: for (const nodeId of input.node_ids) {
    if (seen.has(nodeId)) continue;
    seen.add(nodeId);
    const node = db.getNode(nodeId);
    if (!node) continue;
    const refs = parseJsonArrayOfStrings(node.file_refs) ?? [];
    for (const ref of refs) {
      if (output.checked >= maxFiles) {
        output.truncated = true;
        break outer;
      }
      const { kind, rev, scheme, name } = classifyRef(ref);
      const observations = db.getNodeArtifacts(nodeId);
      const before = observationSnapshot(observations);
      const row = observations.find((r) => r.kind === kind && r.ref === ref);

      // 2.1.12 F2 + план 46 S8: репозиторий для git:-ref — явный input.repo,
      // затем закреплённая строка, затем каталог базы. Файловые и git_blob-
      // ссылки закрепляются так же. План 46 S8: закрепление хранится как
      // ПОРТАБЕЛЬНЫЙ идентификатор каталога внутри корня репо ("" — корень,
      // "packages/api" — подкаталог); абсолютный корень вычисляется в момент
      // проверки: явный cwd/repo (точка старта поиска .git вверх) или каталог
      // базы → join(stored). Старые абсолютные закрепления продолжают
      // резолвиться как раньше и при первой перепроверке переводятся на
      // портабельные, если у них нашёлся корень репо.
      const storedPin = row?.repo_path ?? null;
      const explicitDir = kind === "git_ref" ? (input.repo ?? null) : explicitCwd;
      const defaultDir = kind === "git_ref" ? path.dirname(db.dbPath) : cwd;
      const resolveBase = (): string => {
        if (storedPin !== null && !path.isAbsolute(storedPin)) {
          // Портабельный pin: структура каталогов должна пережить переезд
          // репозитория, поэтому явный cwd — точка старта поиска корня.
          const root = resolveRepoRoot(explicitDir ?? defaultDir) ?? (explicitDir ?? defaultDir);
          return path.join(root, storedPin);
        }
        if (explicitDir) return path.resolve(explicitDir);
        if (storedPin === null) return defaultDir;
        return storedPin; // legacy: абсолютное закрепление первого наблюдателя
      };
      let repoUsed: string | null = null;
      let baseUsed: string;
      let fresh: { digest: string; size: number } | null;
      if (kind === "git_blob") {
        baseUsed = resolveBase();
        fresh = await hashGitBlob(rev!, ref, baseUsed);
      } else if (kind === "git_ref") {
        repoUsed = resolveBase();
        baseUsed = repoUsed;
        const sha = await resolveGitRefSha(scheme!, name!, repoUsed);
        fresh = sha ? { digest: sha, size: 0 } : null;
      } else {
        // 2.1.13 F2: локатор (:12, :12-30, #L12, #L12-L30) снимается перед
        // файловой системой. Он ограничивает область ЦИТИРОВАНИЯ, не область
        // хеша — хешируется файл целиком. Ключ строки (kind, ref) остаётся
        // сырой ссылкой: переименование породило бы дубли и сломало baselines.
        const parsed = parseRef(ref);
        baseUsed = resolveBase();
        fresh = await hashFile(
          path.isAbsolute(parsed.path) ? parsed.path : path.resolve(baseUsed, parsed.path)
        );
      }
      // Pin: портабельный, когда каталог лежит внутри найденного корня репо —
      // это же и ленивая миграция старых абсолютных закреплений (план 46 S8.3).
      const repoPin = { repo_path: toPortableRepoPath(baseUsed) ?? baseUsed };
      const writeObservation = (next: NodeArtifactRow): void => {
        db.runInTransaction(() => {
          const current = db.getNode(nodeId);
          if (!current || current.file_refs !== node.file_refs ||
              observationSnapshot(db.getNodeArtifacts(nodeId)) !== before) {
            throw new Error(`version_conflict: check_artifacts "${nodeId}" — refs/observations/root changed during hashing; observation not written.`);
          }
          db.upsertNodeArtifact(next);
        });
      };

      if (!fresh) {
        // Missing now. The row keeps the last-seen digest in prev_digest so
        // the warning text can say "was → missing, noticed then".
        if (row && row.digest !== null) {
          writeObservation({
            ...row,
            digest: null,
            prev_digest: row.digest,
            checked_at: now,
            changed_at: now,
            ...repoPin,
          });
        } else {
          writeObservation({
            node_id: nodeId,
            kind,
            ref,
            digest: null,
            prev_digest: row?.prev_digest ?? null,
            size_bytes: null,
            checked_at: now,
            changed_at: row?.changed_at ?? null,
            checked_by: "agent",
            ...repoPin,
          });
        }
        output.missing.push({ node_id: nodeId, ref, kind, digest: null, missing: true });
        output.checked += 1;
        continue;
      }

      if (!row) {
        // First observation: recorded, never a divergence (nothing to compare).
        writeObservation({
          node_id: nodeId,
          kind,
          ref,
          digest: fresh.digest,
          prev_digest: null,
          // git_ref не читает blob — размеру взяться неоткуда, null честнее нуля.
          size_bytes: kind === "git_ref" ? null : fresh.size,
          checked_at: now,
          changed_at: null,
          checked_by: "agent",
          ...repoPin,
        });
        output.checked += 1;
        continue;
      }

      if (row.digest === null) {
        // Was missing, is back: honest change (old = null), dated for the text.
        writeObservation({
          ...row,
          digest: fresh.digest,
          size_bytes: fresh.size,
          checked_at: now,
          changed_at: now,
          ...repoPin,
        });
        output.changed.push({ node_id: nodeId, ref, old: null, new: fresh.digest });
        output.checked += 1;
        continue;
      }

      if (fresh.digest === row.digest) {
        // Same content: only the check time moves; prev_digest/changed_at are
        // NOT touched — a steady re-check must not look like a change. The
        // pin follows the resolution root that was actually used.
        writeObservation({ ...row, checked_at: now, ...repoPin });
        output.checked += 1;
        continue;
      }

      writeObservation({
        ...row,
        digest: fresh.digest,
        prev_digest: row.digest,
        size_bytes: fresh.size,
        checked_at: now,
        changed_at: now,
        ...repoPin,
      });
      output.changed.push({ node_id: nodeId, ref, old: row.digest, new: fresh.digest });
      output.checked += 1;
    }
  }

  return output;
}
