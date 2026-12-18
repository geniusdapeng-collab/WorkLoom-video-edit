/** Private local storage. The host supplies the root, tenant and workspace, never the customer payload. */
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { types } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { sceneHash } from "./scene-image.js";

export class WorkshopError extends Error {
  constructor(readonly code: string, readonly status = 422) { super(code); }
}

export function check(condition: unknown, code: string, status?: number): asserts condition {
  if (!condition) throw new WorkshopError(code, status);
}

/** Object keys have no semantic order. Arrays (especially shot and input order) do. */
export function digest(value: unknown): string {
  return sceneHash(JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item));
}

const schema = `
  CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, version INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS blob (sha TEXT PRIMARY KEY, bytes BLOB NOT NULL, thumbnail TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS draft (id TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS supplement (
    previous TEXT PRIMARY KEY REFERENCES draft(id), replacement TEXT NOT NULL REFERENCES draft(id)
  );
  CREATE TABLE IF NOT EXISTS revision (
    id TEXT PRIMARY KEY, draft TEXT NOT NULL UNIQUE REFERENCES draft(id),
    kind TEXT NOT NULL, asset TEXT NOT NULL, purpose TEXT NOT NULL, project TEXT,
    parent TEXT REFERENCES revision(id), body TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_asset ON revision(kind, purpose, asset);
  CREATE UNIQUE INDEX IF NOT EXISTS by_parent ON revision(parent) WHERE parent IS NOT NULL;
  CREATE TABLE IF NOT EXISTS suspension (
    revision TEXT NOT NULL REFERENCES revision(id), view TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(revision, view)
  );
  CREATE TABLE IF NOT EXISTS binding (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, round INTEGER NOT NULL, body TEXT NOT NULL,
    UNIQUE(project, round)
  );
  CREATE TABLE IF NOT EXISTS selection (
    binding TEXT NOT NULL REFERENCES binding(id), shot TEXT NOT NULL, ordinal INTEGER NOT NULL,
    source TEXT NOT NULL, revision TEXT NOT NULL, view TEXT NOT NULL,
    PRIMARY KEY(binding, shot, ordinal)
  );
  CREATE INDEX IF NOT EXISTS by_view ON selection(revision, view);
  CREATE TABLE IF NOT EXISTS delivery (
    id TEXT PRIMARY KEY, binding TEXT NOT NULL, shot TEXT NOT NULL, ordinal INTEGER NOT NULL,
    body TEXT NOT NULL, UNIQUE(binding, shot, ordinal),
    FOREIGN KEY(binding, shot, ordinal) REFERENCES selection(binding, shot, ordinal)
  );
  CREATE TABLE IF NOT EXISTS event (
    id TEXT PRIMARY KEY, binding TEXT NOT NULL, shot TEXT NOT NULL, ordinal INTEGER NOT NULL,
    stage TEXT NOT NULL, body TEXT NOT NULL,
    FOREIGN KEY(binding, shot, ordinal) REFERENCES selection(binding, shot, ordinal)
  );
  CREATE INDEX IF NOT EXISTS by_shot ON event(binding, shot, ordinal);
  CREATE UNIQUE INDEX IF NOT EXISTS by_stage ON event(binding, shot, ordinal, stage)
    WHERE stage <> 'feedback';
`;

function privatePath(root: string, scope: string, readOnly: boolean): string {
  check(isAbsolute(root) && resolve(root) === root, "WORKSHOP_ROOT_INVALID");
  const folder = join(root, scope);
  const verify = (path: string, directory: boolean) => {
    const stat = lstatSync(path);
    check(realpathSync(path) === path && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
      && (process.platform === "win32" || (!(stat.mode & 0o077) && stat.uid === process.getuid?.())),
    "WORKSHOP_STORAGE_NOT_PRIVATE");
  };
  for (const path of [root, folder]) {
    if (!readOnly) mkdirSync(path, { mode: 0o700, recursive: true });
    verify(path, true);
  }
  const file = join(folder, "workshop.db");
  if (!readOnly) {
    try { writeFileSync(file, "", { flag: "wx", mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  verify(file, false);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try { verify(file + suffix, false); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return file;
}

function protect<T>(operation: () => T): T {
  try { return operation(); }
  catch (error) {
    if (error instanceof WorkshopError) throw error;
    const failure = error as { errcode?: number; code?: string };
    if (failure?.errcode === 5 || failure?.errcode === 6) throw new WorkshopError("WORKSHOP_BUSY", 409);
    if (failure?.code === "ERR_SQLITE_ERROR" && failure.errcode && (failure.errcode & 255) === 19)
      throw new WorkshopError("WORKSHOP_CONFLICT", 409);
    // Driver errors may expose host paths. Do not return them to clients.
    throw new WorkshopError("WORKSHOP_STORAGE_FAILURE", 500);
  }
}

export class WorkshopStore {
  readonly scope: string;
  constructor(private readonly root: string, tenantId: string, workspaceId: string, private readonly readOnly = false) {
    this.scope = digest(["edit.workshop/v1", tenantId, workspaceId]);
    if (readOnly) return;
    this.connect(db => {
      db.exec(schema);
      db.prepare("INSERT OR IGNORE INTO identity VALUES (1, ?, 1)").run(this.scope);
      this.verify(db);
    }, true);
  }

  private verify(db: DatabaseSync): void {
    const row = db.prepare("SELECT * FROM identity WHERE id=1").get();
    check(row?.scope === this.scope && row.version === 1, "WORKSHOP_SCOPE_OR_VERSION_INVALID", 403);
  }

  private connect<T>(operation: (db: DatabaseSync) => T, initial = false): T {
    return protect(() => {
      // Load only on demand so that unrelated video jobs don't initialize SQLite.
      const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
      const db = new sqlite.DatabaseSync(privatePath(this.root, this.scope, this.readOnly), { timeout: 5000, readOnly: this.readOnly });
      try {
        if (!initial && !this.readOnly) this.verify(db);
        return operation(db);
      } finally { db.close(); }
    });
  }

  run<T>(write: boolean, operation: (db: DatabaseSync) => T): T {
    check(!write || !this.readOnly, "WORKSHOP_READ_ONLY", 403);
    return this.connect(db => {
      db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
      try {
        if (this.readOnly) this.verify(db);
        const value = operation(db);
        db.exec("COMMIT");
        return value;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  key(type: string, value: unknown): string {
    return digest([this.scope, type, value]);
  }

  read<T>(db: DatabaseSync, type: "draft" | "revision" | "binding" | "event" | "delivery", id: string): T {
    const row = db.prepare(`SELECT body FROM ${type} WHERE id=?`).get(id);
    check(typeof row?.body === "string", "WORKSHOP_NOT_FOUND", 404);
    const body = JSON.parse(row.body) as T;
    check(this.key(type, body) === id, "WORKSHOP_RECORD_CHANGED", 409);
    return body;
  }

  bytes(db: DatabaseSync, sha256: string): Buffer {
    const row = db.prepare("SELECT bytes FROM blob WHERE sha=?").get(sha256);
    check(types.isUint8Array(row?.bytes), "WORKSHOP_MEDIA_MISSING", 404);
    const data = Buffer.from(row.bytes);
    check(sceneHash(data) === sha256, "WORKSHOP_MEDIA_CHANGED", 409);
    return data;
  }
}
