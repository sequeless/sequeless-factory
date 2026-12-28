// The Store port on SQLite, through node:sqlite. No native dependency.
// Each call runs one synchronous statement or one short transaction, so no two calls interleave.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canTransitionAll, IllegalTransitionError, SLOT_STATES, type ItemState } from "../core/states";
import type { IntakeEvent, QueueEntry, Store, TransitionPatch, WorkItem } from "../ports";

export type SqliteStore = Store & { close(): void };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  issue_repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  parent_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  target_repo TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  pinned INTEGER NOT NULL,
  pr_number INTEGER
);
CREATE TABLE IF NOT EXISTS queue (
  item_id TEXT PRIMARY KEY,
  position INTEGER NOT NULL UNIQUE,
  pinned INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  key TEXT PRIMARY KEY,
  payload TEXT,
  acked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS seen (
  key TEXT PRIMARY KEY
);
`;

interface ItemRow {
  id: string;
  issue_repo: string;
  issue_number: number;
  parent_number: number;
  title: string;
  body: string;
  target_repo: string;
  state: ItemState;
  attempts: number;
  pinned: number;
  pr_number: number | null;
}

interface QueueRow {
  item_id: string;
  position: number;
  pinned: number;
}

const toItem = (r: ItemRow): WorkItem => ({
  id: r.id,
  issueRepo: r.issue_repo,
  issueNumber: Number(r.issue_number),
  parentNumber: Number(r.parent_number),
  title: r.title,
  body: r.body,
  targetRepo: r.target_repo,
  state: r.state,
  attempts: Number(r.attempts),
  pinned: r.pinned === 1,
  prNumber: r.pr_number === null ? null : Number(r.pr_number),
});

/** Sorted copies. Throws on a duplicate itemId or on positions that are not 0..n-1. */
function normalizeQueue(entries: readonly QueueEntry[]): QueueEntry[] {
  const sorted = entries.map((e) => ({ ...e })).sort((a, b) => a.position - b.position);
  const seen = new Set<string>();
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    if (seen.has(e.itemId)) throw new Error(`duplicate queue item ${e.itemId}`);
    seen.add(e.itemId);
    if (e.position !== i) {
      throw new Error(`queue positions must be dense: expected ${i} for ${e.itemId}, got ${e.position}`);
    }
  }
  return sorted;
}

/** Opens (and creates) the database at `path`. Use ":memory:" for a scratch store. */
export function createSqliteStore(path: string): SqliteStore {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);

  const st = {
    insertItem: db.prepare(
      `INSERT OR IGNORE INTO items (id, issue_repo, issue_number, parent_number, title, body, target_repo,
         state, attempts, pinned, pr_number)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    selectItem: db.prepare("SELECT * FROM items WHERE id = ?"),
    selectItems: db.prepare("SELECT * FROM items ORDER BY rowid"),
    updateItem: db.prepare("UPDATE items SET state = ?, attempts = ?, pinned = ?, pr_number = ? WHERE id = ?"),
    deleteQueue: db.prepare("DELETE FROM queue"),
    insertQueue: db.prepare("INSERT INTO queue (item_id, position, pinned) VALUES (?, ?, ?)"),
    selectQueue: db.prepare("SELECT item_id, position, pinned FROM queue ORDER BY position"),
    topQueued: db.prepare(
      `SELECT i.* FROM queue q JOIN items i ON i.id = q.item_id
       WHERE i.state = 'queued' ORDER BY q.position LIMIT 1`,
    ),
    slotsInUse: db.prepare(
      `SELECT COUNT(*) AS n FROM items WHERE state IN (${SLOT_STATES.map(() => "?").join(", ")})`,
    ),
    insertSeen: db.prepare("INSERT OR IGNORE INTO seen (key) VALUES (?)"),
    insertEvent: db.prepare("INSERT OR IGNORE INTO events (key, payload, acked) VALUES (?, ?, 0)"),
    selectPending: db.prepare("SELECT payload FROM events WHERE acked = 0 ORDER BY rowid"),
    ackEvent: db.prepare("UPDATE events SET acked = 1, payload = NULL WHERE key = ?"),
  };

  /** Runs `fn` in one write transaction. A throw rolls back every change of `fn`. */
  function tx<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  function getItem(id: string): WorkItem | undefined {
    const row = st.selectItem.get(id) as unknown as ItemRow | undefined;
    return row === undefined ? undefined : toItem(row);
  }

  return {
    async create(item) {
      if (item.state !== "queued" || item.attempts !== 0) {
        throw new Error(`new item ${item.id} must be queued with 0 attempts`);
      }
      const r = st.insertItem.run(
        item.id,
        item.issueRepo,
        item.issueNumber,
        item.parentNumber,
        item.title,
        item.body,
        item.targetRepo,
        item.state,
        item.attempts,
        item.pinned ? 1 : 0,
        item.prNumber,
      );
      return Number(r.changes) === 1;
    },

    async get(id) {
      return getItem(id);
    },

    async list() {
      return (st.selectItems.all() as unknown as ItemRow[]).map(toItem);
    },

    async transition(id, to, patch: TransitionPatch = {}) {
      return tx(() => {
        const cur = getItem(id);
        if (cur === undefined) throw new Error(`unknown item ${id}`);
        if (!canTransitionAll(cur.state, to)) throw new IllegalTransitionError(cur.state, to);

        const next: WorkItem = { ...cur, state: to };
        if (cur.state === "blocked" && to === "queued") next.attempts = 0;
        else if (patch.attempts !== undefined) next.attempts = patch.attempts;
        if (patch.prNumber !== undefined) next.prNumber = patch.prNumber;
        if (patch.pinned !== undefined) next.pinned = patch.pinned;

        st.updateItem.run(next.state, next.attempts, next.pinned ? 1 : 0, next.prNumber, id);
        return next;
      });
    },

    async saveQueue(entries) {
      const next = normalizeQueue(entries);
      tx(() => {
        st.deleteQueue.run();
        for (const e of next) st.insertQueue.run(e.itemId, e.position, e.pinned ? 1 : 0);
      });
    },

    async loadQueue() {
      return (st.selectQueue.all() as unknown as QueueRow[]).map((r) => ({
        itemId: r.item_id,
        position: Number(r.position),
        pinned: r.pinned === 1,
      }));
    },

    async topQueued() {
      const row = st.topQueued.get() as unknown as ItemRow | undefined;
      return row === undefined ? undefined : toItem(row);
    },

    async slotsInUse() {
      const row = st.slotsInUse.get(...SLOT_STATES) as unknown as { n: number };
      return Number(row.n);
    },

    async markSeen(key) {
      return Number(st.insertSeen.run(key).changes) === 1;
    },

    async enqueueEvent(e) {
      return Number(st.insertEvent.run(e.key, JSON.stringify(e)).changes) === 1;
    },

    async pendingEvents() {
      return (st.selectPending.all() as unknown as { payload: string }[]).map(
        (r) => JSON.parse(r.payload) as IntakeEvent,
      );
    },

    async ackEvent(key) {
      st.ackEvent.run(key);
    },

    close() {
      db.close();
    },
  };
}
