import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { execa } from "execa";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";

const repo = dirname(import.meta.dirname);
const old = new Date("2024-07-01T10:00:00.123Z");
const payload = "Synthetic transcript. ".repeat(500);
const rollout = "codex/2024/07/01/rollout-demo.jsonl";
let home: string;
let sessions: string;
let plain: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "am-compress-"));
  sessions = join(home, "data/agentmine/sessions");
  plain = join(sessions, rollout);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function seed(path: string, text = payload) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, old, old);
}

function archive(relative = rollout) {
  const dir = join(sessions, "compressed", dirname(relative));
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  return join(dir, files[0]!);
}

async function cli(args: string[], failure = false) {
  const { exitCode, stdout, stderr } = await execa(
    join(repo, "node_modules/.bin/tsx"),
    [join(repo, "src/cli.ts"), ...args],
    {
      cwd: repo,
      reject: false,
      extendEnv: false,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_DATA_HOME: join(home, "data"),
        AGENTMINE_DB: join(home, "override.db"),
        AGENTMINE_LOCK_TIMEOUT_MS: "0",
      },
    },
  );
  expect(exitCode === 0, stdout || stderr).toBe(!failure);
  const result = z
    .object({
      status: z.string(),
      data: z.unknown(),
      errors: z
        .array(z.object({ name: z.string(), message: z.string() }))
        .optional(),
    })
    .parse(JSON.parse(stdout));
  expect(result.status, stdout).toBe(failure ? "error" : "success");
  return result;
}

it("requires an explicit mode in both directions", async () => {
  seed(plain);
  for (const args of [[], ["--restore"], ["--apply", "--dry-run"]]) {
    const result = await cli(["compress", ...args], true);
    expect(result.errors?.[0]?.name).toBe("INVALID_INPUT");
  }
  expect(readFileSync(plain, "utf8")).toBe(payload);
}, 30_000);

it("previews and reverses a verified conversion, skipping ineligible mirrors", async () => {
  const bytes = Buffer.from(payload);
  seed(plain);
  chmodSync(plain, 0o640);
  const dir = dirname(plain);
  const hard = join(dir, "linked.jsonl");
  const sym = join(dir, "symlink.jsonl");
  seed(hard);
  linkSync(hard, join(home, "other"));
  symlinkSync(hard, sym);
  seed(join(dir, "tiny.jsonl"), "{}\n");
  writeFileSync(join(dir, "recent.jsonl"), payload);
  const journal = join(
    sessions,
    "claude-code/p/subagents/workflows/wf_run/journal.jsonl",
  );
  seed(journal);

  const preview = await cli(["compress", "--dry-run"]);
  expect(preview.data).toMatchObject({ files: 1, before_bytes: bytes.length });
  expect(existsSync(join(sessions, "compressed"))).toBe(false);
  expect(readFileSync(plain)).toEqual(bytes);
  expect((await cli(["compress", "--apply"])).data).toMatchObject({ files: 1 });
  expect(existsSync(plain)).toBe(false);
  expect(lstatSync(sym).isSymbolicLink()).toBe(true);
  expect(statSync(hard).nlink).toBe(2);
  expect(readFileSync(journal, "utf8")).toBe(payload);
  expect(readFileSync(join(dir, "recent.jsonl"), "utf8")).toBe(payload);
  expect(readFileSync(join(dir, "tiny.jsonl"), "utf8")).toBe("{}\n");
  const packed = archive();
  const sha = createHash("sha256").update(bytes).digest("hex");
  expect(packed).toContain(
    `${rollout}.${bytes.length}.${old.getTime()}.640.${sha}.zst`,
  );
  expect(zstdDecompressSync(readFileSync(packed))).toEqual(bytes);

  expect(
    (await cli(["compress", "--restore", "--dry-run"])).data,
  ).toMatchObject({ files: 1 });
  expect(existsSync(plain)).toBe(false);
  await cli(["compress", "--restore", "--apply"]);
  expect(readFileSync(plain)).toEqual(bytes);
  expect(statSync(plain).mode & 0o777).toBe(0o640);
  expect(Math.round(statSync(plain).mtimeMs)).toBe(old.getTime());
  expect(existsSync(packed)).toBe(false);
}, 30_000);

it("refuses to restore a decodable frame with a different SHA-256", async () => {
  seed(plain);
  await cli(["compress", "--apply"]);
  const packed = archive();
  const replacement = zstdCompressSync(Buffer.from("X".repeat(payload.length)));
  writeFileSync(packed, replacement);
  const result = await cli(["compress", "--restore", "--apply"], true);
  expect(result.errors?.[0]?.message).toContain("SHA-256");
  expect(existsSync(plain)).toBe(false);
  expect(readFileSync(packed)).toEqual(replacement);
}, 30_000);

function claude(id: string) {
  return `${JSON.stringify({
    type: "user",
    sessionId: "parent",
    agentId: id,
    isSidechain: true,
    timestamp: old.toISOString(),
    message: { role: "user", content: payload },
  })}\n`;
}

it("force-normalizes both compressed sources with logical paths and subagent metadata", async () => {
  const child = join(
    sessions,
    "claude-code/p/parent/subagents/agent-child.jsonl",
  );
  seed(child, claude("child"));
  seed(
    join(dirname(child), "agent-child.meta.json"),
    JSON.stringify({ agentType: "reviewer" }),
  );
  const timestamp = old.toISOString();
  seed(
    plain,
    `${[
      {
        timestamp,
        type: "session_meta",
        payload: { id: "demo", cwd: "/workspace/example" },
      },
      {
        timestamp,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: payload }],
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")}\n`,
  );
  expect((await cli(["compress", "--apply"])).data).toMatchObject({ files: 2 });
  await cli(["normalize", "--force"]);
  const result = await cli([
    "query",
    "SELECT id, parent_session_id, agent_type, raw_path FROM sessions ORDER BY id",
  ]);
  expect(result.data).toMatchObject({
    rows: [
      {
        id: "cc--child",
        parent_session_id: "cc--parent",
        agent_type: "reviewer",
        raw_path: child,
      },
      { id: "cx--demo", raw_path: plain },
    ],
  });
  expect(existsSync(plain)).toBe(false);
  expect(existsSync(child)).toBe(false);
}, 30_000);

it("skips unchanged compressed mirrors and syncs live edits including a revert", async () => {
  const source = join(home, ".codex/sessions/2024/07/01/rollout-demo.jsonl");
  seed(source);
  const sync = ["sync", "--source", "codex"];
  await cli(sync);
  const wholeSeconds = Math.floor(old.getTime() / 1000);
  utimesSync(plain, wholeSeconds, wholeSeconds);
  await cli(["compress", "--apply"]);
  await cli(sync);
  expect(existsSync(plain)).toBe(false);
  writeFileSync(source, `${payload}edited`);
  await cli(sync);
  expect(readFileSync(plain, "utf8")).toBe(`${payload}edited`);
  seed(source);
  await cli(sync);
  expect(readFileSync(plain, "utf8")).toBe(payload);
  expect(readFileSync(source, "utf8")).toBe(payload);
}, 30_000);

it("prefers plain Claude history on collision and refuses to restore over it", async () => {
  const relative = "claude-code/p/session.jsonl";
  const path = join(sessions, relative);
  seed(path, claude("earlier"));
  await cli(["compress", "--apply"]);
  const packed = archive(relative);
  const history = join(home, "history.tar.gz");
  const input = join(home, "history");
  seed(join(input, ".claude/projects/p/session.jsonl"), claude("later"));
  await execa("tar", ["-czf", history, "-C", input, ".claude/projects"]);
  mkdirSync(join(home, ".claude/projects"), { recursive: true });
  await cli(["sync", "--source", "claude-code", "--claude-history", history]);
  await cli(["normalize", "--force", "--source", "claude-code"]);
  expect((await cli(["query", "SELECT id FROM sessions"])).data).toMatchObject({
    rows: [{ id: "cc--later" }],
  });
  await cli(["compress", "--restore", "--apply"], true);
  expect(readFileSync(path, "utf8")).toBe(claude("later"));
  expect(zstdDecompressSync(readFileSync(packed)).toString()).toBe(
    claude("earlier"),
  );
}, 30_000);

it("serializes mirror writers even with a different database path", async () => {
  seed(plain);
  seed(join(home, ".codex/sessions/demo.jsonl"));
  const lock = join(sessions, "sessions.db.lock");
  writeFileSync(lock, "held");
  for (const args of [
    ["compress", "--apply"],
    ["sync", "--source", "codex"],
    ["normalize", "--force", "--source", "codex"],
  ]) {
    expect((await cli(args, true)).errors?.[0]?.name).toBe("LOCKED");
  }
  expect(readFileSync(lock, "utf8")).toBe("held");
  expect(readFileSync(plain, "utf8")).toBe(payload);
}, 30_000);

it("finishes an interrupted replacement only when both copies match", async () => {
  seed(plain);
  await cli(["compress", "--apply"]);
  const packed = archive();
  const encoded = readFileSync(packed);
  seed(plain);
  writeFileSync(packed, encoded.subarray(0, 8));
  await cli(["compress", "--apply"], true);
  expect(readFileSync(plain, "utf8")).toBe(payload);
  writeFileSync(packed, encoded);
  await cli(["compress", "--apply"]);
  expect(existsSync(plain)).toBe(false);
  expect((await cli(["compress", "--apply"])).data).toMatchObject({ files: 0 });
  seed(plain);
  await cli(["compress", "--restore", "--apply"]);
  expect(existsSync(packed)).toBe(false);
  expect(readFileSync(plain, "utf8")).toBe(payload);
}, 30_000);

it("rejects an upstream directory pointing into a mirror", async () => {
  seed(plain);
  const upstream = join(home, ".codex/sessions");
  mkdirSync(dirname(upstream), { recursive: true });
  symlinkSync(join(sessions, "codex"), upstream);
  const result = await cli(["compress", "--apply"], true);
  expect(result.errors?.[0]?.name).toBe("INVALID_PATH");
  expect(readFileSync(plain, "utf8")).toBe(payload);
  expect(existsSync(join(sessions, "compressed"))).toBe(false);
}, 30_000);

it("keeps the same session when plain and archived paths share an ID", async () => {
  seed(join(sessions, "claude-code/a/old.jsonl"), claude("shared"));
  const latest = join(sessions, "claude-code/a-new.jsonl");
  writeFileSync(latest, claude("shared").replace(payload, "latest"));
  const rebuild = async () => {
    await cli(["normalize", "--force", "--source", "claude-code"]);
    return (
      await cli([
        "query",
        "SELECT sessions.id AS id, sessions.raw_path, sessions.content_hash, messages.text FROM sessions JOIN messages ON sessions.id = messages.session_id",
      ])
    ).data;
  };
  const before = await rebuild();
  expect(before).toMatchObject({
    rows: [{ raw_path: latest, text: "latest" }],
  });
  await cli(["compress", "--apply"]);
  expect(await rebuild()).toEqual(before);
}, 30_000);

it("keeps both timestamps without blocking restoration of unrelated files", async () => {
  seed(plain);
  const other = join(sessions, "codex/z.jsonl");
  seed(other);
  await cli(["compress", "--apply"]);
  const packed = archive();
  seed(plain);
  const newer = new Date(old.getTime() + 244);
  utimesSync(plain, newer, newer);
  for (const mode of ["--dry-run", "--apply"]) {
    const result = await cli(["compress", "--restore", mode]);
    expect(result.data).toMatchObject({ files: 1, conflicts: 1 });
    expect(Math.round(statSync(plain).mtimeMs)).toBe(newer.getTime());
    expect(existsSync(packed)).toBe(true);
  }
  expect(readFileSync(other, "utf8")).toBe(payload);
}, 30_000);
