import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

const digest = (value) => createHash("sha256").update(value).digest("hex");
// Trusted local storage only. No path from a player tool reaches this class.
export class PrivateJournal {
  #handle; #lock; #reduce; #data = null; #seq = 0; #hash = "root"; #closed = false; #queue = Promise.resolve();
  constructor(handle, lock, reduce) { this.#handle = handle; this.#lock = lock; this.#reduce = reduce; }
  static async open(directory, reduce, { recoverDeadLock = false } = {}) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const lock = path.join(directory, "writer.lock");
    let lockFile;
    try { lockFile = await open(lock, "wx", 0o600); }
    catch (error) {
      if (error.code !== "EEXIST" || !recoverDeadLock) throw new Error("journal_locked");
      // Serialize the whole stale-lock check and replacement. Without this
      // guard, a delayed recoverer can unlink a newly acquired live lock.
      const recoveryPath = path.join(directory, "recovery.lock");
      let recovery;
      try { recovery = await open(recoveryPath, "wx", 0o600); }
      // A crash during recovery requires operator inspection of this guard;
      // recursively recovering recovery locks would recreate the same race.
      catch { throw new Error("journal_recovery_locked"); }
      try {
        await recovery.writeFile(JSON.stringify({ pid: process.pid, token: randomUUID() }));
        await recovery.sync();
        const prior = JSON.parse(await readFile(lock, "utf8"));
        if (!Number.isSafeInteger(prior.pid) || prior.pid <= 0) throw new Error("journal_locked");
        try { process.kill(prior.pid, 0); throw new Error("journal_locked"); }
        catch (e) { if (e.code !== "ESRCH") throw new Error("journal_locked"); }
        await unlink(lock);
        lockFile = await open(lock, "wx", 0o600);
      } finally {
        await recovery.close();
        await unlink(recoveryPath);
      }
    }
    await lockFile.writeFile(JSON.stringify({ pid: process.pid, token: randomUUID() }));
    await lockFile.sync(); await lockFile.close();
    let handle;
    try {
      handle = await open(path.join(directory, "events.jsonl"), constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
      const directoryHandle = await open(directory, constants.O_RDONLY);
      try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
      const journal = new PrivateJournal(handle, lock, reduce);
      const raw = await handle.readFile("utf8");
      const end = raw.lastIndexOf("\n") + 1;
      await journal.#restore(raw.slice(0, end));
      // Only an unterminated final append is recoverable. Complete bad records fail closed.
      if (end !== raw.length) { await handle.truncate(Buffer.byteLength(raw.slice(0, end))); await handle.sync(); }
      return journal;
    } catch (e) { await handle?.close(); await unlink(lock); throw e; }
  }
  async #restore(raw) {
    for (const line of raw.split("\n").filter(Boolean)) {
      const row = JSON.parse(line);
      const expected = digest(JSON.stringify([row.seq, row.previous, row.event]));
      if (row.seq !== this.#seq + 1 || row.previous !== this.#hash || row.hash !== expected)
        throw new Error("journal_corrupt");
      this.#data = await this.#reduce(this.#data, row.event);
      this.#seq = row.seq;
      this.#hash = row.hash;
    }
  }

  // Inspect a completed prefix without locks, repair, appends or new files.
  static async inspect(directory, reduce) {
    const handle = await open(path.join(directory, "events.jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const raw = await handle.readFile("utf8");
      if (!raw.endsWith("\n")) throw new Error("incomplete_journal");
      const reader = new PrivateJournal(null, null, reduce);
      await reader.#restore(raw);
      return reader.#data;
    } finally { await handle.close(); }
  }
  get data() { return structuredClone(this.#data); }
  commit(event) {
    const detached = structuredClone(event);
    const result = this.#queue.then(() => this.#commit(detached));
    this.#queue = result.catch(() => {});
    return result;
  }
  async #commit(event) {
    if (this.#closed) throw new Error("journal_closed");
    const next = await this.#reduce(this.#data, structuredClone(event));
    const row = { seq: this.#seq + 1, previous: this.#hash, event };
    row.hash = digest(JSON.stringify([row.seq, row.previous, row.event]));
    try { await this.#handle.writeFile(JSON.stringify(row) + "\n"); await this.#handle.sync(); }
    catch (e) { this.#closed = true; throw e; }
    this.#data = next; this.#seq = row.seq; this.#hash = row.hash;
    return this.data;
  }
  async close() { await this.#queue; this.#closed = true; await this.#handle.close(); await unlink(this.#lock); }
}
