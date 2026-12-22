import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import type { PouchDatabase } from '../src/pouch-database';

const FAULT = 'injected after document insert';

// This covers an unexpected backend
// exception, not ordinary per-document conflicts, which may be mixed with successes.
it('rolls back bulkDocs when SQL throws after the first document-store insert', async () => {
  const stub = env.POUCH_DATABASES.getByName(`bulk-failure-${crypto.randomUUID()}`);
  await stub.ensureDatabase('vault');
  await runInDurableObject(stub, async (instance: PouchDatabase) => {
    const db = instance['database']();
    await db.info();
    const storage = instance['ctx'].storage;
    const { sql } = storage;
    const count = (table: string) =>
      sql.exec<{ count: number }>(`SELECT COUNT(*) AS count FROM '${table}'`).one().count;

    const events: string[] = [];
    let injected = 0;
    const originalExec = sql.exec;
    const originalTransaction = storage.transaction;
    sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
      const cursor = originalExec.call(sql, query, ...bindings);
      const write = /^(?:INSERT INTO|UPDATE|DELETE FROM) '?([\w-]+)/.exec(query);
      if (write) events.push(`write ${write[1]}`);
      if (!injected && query.startsWith("INSERT INTO 'document-store'")) {
        injected += 1;
        events.push('fault');
        throw new Error(FAULT);
      }
      return cursor;
    }) as SqlStorage['exec'];
    storage.transaction = (async <T>(callback: (txn: DurableObjectTransaction) => Promise<T>) => {
      try {
        const value = await originalTransaction.call(storage, async (txn) => {
          try {
            return await callback(txn);
          } catch (error) {
            events.push(`callback rejected: ${(error as { reason?: string }).reason}`);
            throw error;
          }
        });
        events.push('transaction committed');
        return value as T;
      } catch (error) {
        events.push('transaction rejected');
        throw error;
      }
    }) as DurableObjectStorage['transaction'];

    let failure: unknown;
    try {
      await db.bulkDocs([{ _id: 'failed1' }, { _id: 'failed2' }]);
    } catch (error) {
      failure = error;
      events.push('bulkDocs rejected');
    } finally {
      sql.exec = originalExec;
      storage.transaction = originalTransaction;
    }

    // Without these two checks, an unmatched SQL string would make the test vacuous.
    expect(injected).toBe(1);
    expect(failure).toBeDefined();

    // Physical rows first, then the same handle's public view.
    expect({
      documents: count('document-store'),
      sequences: count('by-sequence'),
      ids: (await db.allDocs()).rows.map((row) => row.id),
      changes: (await db.changes({ since: 0 })).results.map((change) => change.id),
      docCount: (await db.info()).doc_count,
    }, events.join(' -> ')).toEqual({ documents: 0, sequences: 0, ids: [], changes: [], docCount: 0 });

    // The fault must abort the transaction, with no later writes and no commit.
    expect(events).toEqual([
      'write by-sequence',
      'write document-store',
      'fault',
      `callback rejected: ${FAULT}`,
      'transaction rejected',
      'bulkDocs rejected',
    ]);

    // Retrying the same documents on the same handle succeeds without conflicts.
    expect(await db.bulkDocs([{ _id: 'failed1' }, { _id: 'failed2' }])).toEqual([
      expect.objectContaining({ ok: true, id: 'failed1' }),
      expect.objectContaining({ ok: true, id: 'failed2' }),
    ]);
    expect((await db.info()).doc_count).toBe(2);
  });
});
