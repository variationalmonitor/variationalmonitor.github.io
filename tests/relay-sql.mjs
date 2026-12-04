// A stand-in for a SQLite-backed Durable Object's storage in tests: `sql.exec(query, ...bindings)` with the cursor's
// toArray(), one(), raw() and iteration, and `transactionSync(fn)` (rolled back when fn throws), on Node's own SQLite.
// Several statements in one exec run only without bindings, as on Cloudflare. Counts the statements, the rows they
// returned and the rows they changed, for the cost figures.

const emit = process.emitWarning;
process.emitWarning = (w, ...a) => (String(w && w.message || w).includes("SQLite") ? undefined : emit.call(process, w, ...a));
const { DatabaseSync } = await import("node:sqlite");
process.emitWarning = emit;

export function sqlStorage(path = ":memory:") {
  const db = new DatabaseSync(path);
  const cache = new Map(), count = { statements: 0, returned: 0, changed: 0 };
  let depth = 0;
  const cursor = (rows, written = 0) => ({
    toArray: () => rows,
    one: () => { if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`); return rows[0]; },
    raw: () => rows.map((r) => Object.values(r))[Symbol.iterator](),
    [Symbol.iterator]: () => rows[Symbol.iterator](),
    rowsRead: rows.length,
    rowsWritten: written,
  });
  const sql = {
    exec(query, ...bindings) {
      count.statements++;
      const q = query.trim();
      if (!bindings.length && q.replace(/;\s*$/, "").includes(";")) { db.exec(q); return cursor([]); }
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(q)) throw new Error("use transactionSync, as on Cloudflare");
      let st = cache.get(q);
      if (!st) { st = db.prepare(q); cache.set(q, st); }
      const args = bindings.map((b) => (b === undefined ? null : b));
      if (/^\s*(SELECT|WITH|PRAGMA)\b/i.test(q) || /\bRETURNING\b/i.test(q)) {
        const rows = st.all(...args).map((r) => ({ ...r }));
        count.returned += rows.length;
        return cursor(rows);
      }
      const r = st.run(...args);
      count.changed += Number(r.changes || 0);
      // the table rows changed (Cloudflare's count adds index entries: workerd's own cursor says how many)
      return cursor([], Number(r.changes || 0));
    },
    get databaseSize() { return db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get().n; },
  };
  return {
    sql, count, db,
    transactionSync(fn) {
      const name = `sp${depth++}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const out = fn();
        db.exec(`RELEASE ${name}`);
        return out;
      } catch (e) {
        db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`);
        throw e;
      } finally {
        depth--;
      }
    },
  };
}
