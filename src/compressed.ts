import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { CanonicalSession } from "./adapters/types.js";
import { paths } from "./config.js";
import { Errors } from "./contract/errors.js";
import { reportProgress } from "./contract/progress.js";
import { type RunOptions, runCommand } from "./contract/result.js";
import { withWriteLock } from "./db/lock.js";

export function runMirrorCommand<T>({
  command,
  handler,
  dryRun,
}: RunOptions<T> & { dryRun: boolean }) {
  return runCommand({
    command,
    handler: dryRun
      ? handler
      : () => withWriteLock({ command, dbPath: paths.db }, handler),
  });
}

const mirrors = [paths.rawClaudeCode, paths.rawCodex];
const limit = 256 * 1024 * 1024;
const archivePattern =
  /^(.*\.jsonl)\.(\d+)\.(\d+)\.([0-7]{3})\.([a-f0-9]{64})\.zst$/su;

export interface CompressedFile {
  path: string;
  size: number;
  mtimeMs: number;
  mode: number;
  hash: string;
}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function inspect(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function flush(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function directory(path: string, create = false): boolean {
  const rel = relative(paths.sessionsRoot, path);
  if (rel.startsWith("..") || !rel)
    throw Errors.invalidPath(path, "Outside mirror");
  let parent = paths.sessionsRoot;
  for (const part of rel.split(sep)) {
    const child = join(parent, part);
    const s = inspect(child);
    if (!s) {
      if (!create) return false;
      mkdirSync(child, { mode: 0o700 });
      flush(parent);
    } else if (!s.isDirectory())
      throw Errors.invalidPath(
        child,
        "Expected a real directory, check for symlinks",
      );
    parent = child;
  }
  return true;
}

function* walk(dir: string, archived: boolean): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path, archived);
    else if (archived && entry.name.endsWith(".zst")) {
      if (!entry.isFile())
        throw Errors.invalidPath(path, "Expected a regular compressed file");
      yield path;
    } else if (
      !archived &&
      entry.isFile() &&
      entry.name.endsWith(".jsonl") &&
      entry.name !== "journal.jsonl"
    )
      yield path;
  }
}

function archiveRoot(root: string) {
  return join(paths.sessionsRoot, "compressed", basename(root));
}

export function compressedFiles(root: string) {
  const files = new Map<string, CompressedFile>();
  const base = archiveRoot(root);
  if (!mirrors.includes(root) || !directory(base)) return files;
  for (const path of walk(base, true)) {
    const m = archivePattern.exec(basename(path));
    if (
      !m?.[1] ||
      !m[4] ||
      !m[5] ||
      !(Number(m[2]) > 0 && Number(m[2]) <= limit) ||
      !Number.isSafeInteger(Number(m[3]))
    )
      throw Errors.invalidPath(path, "Check compressed filename metadata");
    const plain = join(root, relative(base, dirname(path)), m[1]);
    if (files.has(plain))
      throw Errors.invalidPath(
        path,
        "Resolve duplicate compressed versions before continuing",
      );
    files.set(plain, {
      path,
      size: Number(m[2]),
      mtimeMs: Number(m[3]),
      mode: Number.parseInt(m[4], 8),
      hash: m[5],
    });
  }
  return files;
}

function unpack(file: CompressedFile, bytes: Buffer) {
  let raw: Buffer;
  try {
    raw = zstdDecompressSync(bytes, { maxOutputLength: file.size });
  } catch {
    throw Errors.ioError(
      "Cannot decompress mirror. Check the frame and recover from a trusted copy.",
      file.path,
    );
  }

  if (raw.length !== file.size || digest(raw) !== file.hash)
    throw Errors.ioError(
      "Compressed file failed SHA-256 verification. Recover from a trusted copy.",
      file.path,
    );
  return raw;
}

function readPacked(file: CompressedFile) {
  const s = lstatSync(file.path);
  if (!s.isFile() || s.size >= file.size)
    throw Errors.invalidPath(file.path, "Invalid compressed file size or type");
  return unpack(file, readFileSync(file.path));
}

export async function parseCompressed(
  file: CompressedFile,
  plain: string,
  parse: (path: string) => Promise<CanonicalSession | null>,
) {
  const data = readPacked(file);
  const dir = mkdtempSync(join(tmpdir(), "agentmine-read-"));
  try {
    const path = join(dir, basename(plain));
    writeFileSync(path, data, { mode: 0o600, flag: "wx" });
    const meta = `${plain.slice(0, -6)}.meta.json`;
    if (basename(plain).startsWith("agent-") && inspect(meta)?.isFile()) {
      writeFileSync(join(dir, basename(meta)), readFileSync(meta), {
        mode: 0o600,
        flag: "wx",
      });
    }
    const session = await parse(path);
    if (session) session.rawPath = plain;
    return session;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function syncExclusions(root: string, source: string) {
  const rules: string[] = [];
  for (const [plain, file] of compressedFiles(root)) {
    if (inspect(plain)) continue;
    const rel = relative(root, plain);
    const live = inspect(join(source, rel));
    if (
      !live?.isFile() ||
      live.size !== file.size ||
      (Math.round(live.mtimeMs) !== file.mtimeMs &&
        Math.floor(live.mtimeMs / 1000) * 1000 !== file.mtimeMs)
    )
      continue;
    const name = rel.split(sep).join("/");
    if (/[\r\n]/u.test(name)) continue;
    const literal = /[*?[]/u.test(name)
      ? name.replace(/[\\*?[]/gu, "\\$&")
      : name;
    rules.push(`/${literal}\n`);
  }
  return rules.join("");
}

function publish(path: string, data: Buffer, mode: number, mtimeMs: number) {
  const dir = dirname(path);
  directory(dir, true);
  const tmp = join(dir, `.agentmine-${randomUUID()}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, data);
      chmodSync(tmp, mode);
      utimesSync(tmp, new Date(), mtimeMs / 1000);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(tmp, path);
  } finally {
    unlinkSync(tmp);
  }
  flush(dir);
}

function unchanged(path: string, s: Stats) {
  const now = lstatSync(path);
  if (
    !now.isFile() ||
    s.ino !== now.ino ||
    s.dev !== now.dev ||
    s.ctimeMs !== now.ctimeMs ||
    s.size !== now.size ||
    now.nlink !== 1
  )
    throw Errors.ioError(
      "File changed during conversion. Stop other writers and retry.",
      path,
    );
}

function finish(source: string, s: Stats, target: string) {
  flush(target);
  flush(dirname(target));
  unchanged(source, s);
  unlinkSync(source);
  flush(dirname(source));
}

function assertSeparateStores() {
  if (!inspect(paths.sessionsRoot)) return;
  const sessions = realpathSync(paths.sessionsRoot);
  for (const source of [
    paths.sourceCodexSessions,
    paths.sourceClaudeProjects,
  ]) {
    if (!inspect(source)) continue;
    const upstream = realpathSync(source);
    if (
      sessions === upstream ||
      sessions.startsWith(upstream + sep) ||
      upstream.startsWith(sessions + sep)
    ) {
      throw Errors.invalidPath(
        source,
        "Move the upstream store outside Agentmine before converting mirrors",
      );
    }
  }
}

export function convertMirrors(restore: boolean, apply: boolean) {
  assertSeparateStores();
  const cutoff = Date.now() - 30 * 86400000;
  const data = {
    dry_run: !apply,
    restore,
    files: 0,
    before_bytes: 0,
    after_bytes: 0,
    skipped: 0,
    conflicts: 0,
  };
  for (const root of mirrors) {
    const archived = compressedFiles(root);
    const inputs = restore
      ? archived.keys()
      : directory(root)
        ? walk(root, false)
        : [];
    for (const plain of inputs) {
      directory(dirname(plain));
      const s = inspect(plain);
      const old = archived.get(plain);
      if (restore && old) {
        const packed = lstatSync(old.path);
        const raw = readPacked(old);
        if (
          s &&
          (!s.isFile() ||
            s.nlink !== 1 ||
            s.size !== old.size ||
            digest(readFileSync(plain)) !== old.hash)
        )
          throw Errors.ioError(
            "A different plain file exists. Preserve both versions and resolve the conflict before restoring.",
            plain,
          );
        if (
          s &&
          ((s.mode & 0o7777) !== old.mode ||
            Math.round(s.mtimeMs) !== old.mtimeMs)
        ) {
          data.conflicts++;
          continue;
        }
        if (apply) {
          if (!s) publish(plain, raw, old.mode, old.mtimeMs);
          const restored = lstatSync(plain);
          if (
            digest(readFileSync(plain)) !== old.hash ||
            (restored.mode & 0o777) !== old.mode ||
            Math.round(restored.mtimeMs) !== old.mtimeMs
          )
            throw Errors.ioError(
              "Restore verification failed. Compressed copy retained.",
              plain,
            );
          finish(old.path, packed, plain);
        }
        data.before_bytes += packed.size;
        if (!s) data.after_bytes += raw.length;
      } else {
        if (
          !s?.isFile() ||
          s.nlink !== 1 ||
          s.mtimeMs >= cutoff ||
          s.mtimeMs < 0 ||
          s.size === 0 ||
          s.size > limit ||
          (s.mode & 0o7000) !== 0
        ) {
          data.skipped++;
          continue;
        }
        const raw = readFileSync(plain);
        const hash = digest(raw);
        const mode = (s.mode & 0o777).toString(8).padStart(3, "0");
        const base = join(archiveRoot(root), relative(root, plain));
        const target = `${base}.${s.size}.${Math.round(s.mtimeMs)}.${mode}.${hash}.zst`;
        const file = {
          path: target,
          size: s.size,
          hash,
          mode: s.mode,
          mtimeMs: s.mtimeMs,
        };
        if (old && old.path !== target) {
          data.conflicts++;
          continue;
        }
        if (Buffer.byteLength(basename(target)) > 255) {
          data.skipped++;
          continue;
        }
        if (!old) {
          const encoded = zstdCompressSync(raw, {
            params: { [constants.ZSTD_c_compressionLevel]: 3 },
          });
          if (encoded.length >= raw.length) {
            data.skipped++;
            continue;
          }
          if (apply) publish(target, encoded, 0o600, Math.round(s.mtimeMs));
          else unpack(file, encoded);
          data.after_bytes += encoded.length;
        }
        if (apply || old) {
          readPacked(file);
          if (apply) finish(plain, s, target);
        }
        data.before_bytes += s.size;
      }
      data.files++;
      reportProgress("compress", {
        current: data.files,
        before_bytes: data.before_bytes,
        after_bytes: data.after_bytes,
      });
    }
  }
  return { data };
}
