// SPDX-License-Identifier: AGPL-3.0-or-later
// Undo, from the history PostgreSQL keeps (tabella.changes): put a record's earlier values back, or bring back a
// record that was deleted. Both run as the signed-in person's own role, so PostgreSQL decides exactly as it would
// for any other change: you can only put back what you could have typed yourself. Each undo is itself a change in
// the history, so it can be undone too.
import { q, qt } from './catalog.mjs';
import { getRow, UserError } from './data.mjs';

const SYSTEM = new Set(['created_time', 'modified_time', 'created_by', 'modified_by', 'autonumber', 'formula', 'link', 'lookup', 'rollup', 'count', 'votes']);

// The history (tabella.changes) holds whole rows, so only the server reads it (the administrator connection). What
// is put back is written as the person: their column rights and row rules decide, exactly as for an edit. The old
// values travel as JSON text into jsonb_populate_record, so numbers keep every digit.
async function change(adminPool, id) {
  if (!adminPool) throw new UserError('Undo needs the administrator connection (ADMIN_DATABASE_URL).', 503);
  return (await adminPool.query('SELECT id, txid, schema_name, table_name, op, row_id, changed, old::text AS old_text, old FROM tabella.changes WHERE id = $1', [Number(id) || 0])).rows[0] || null;
}

// Puts the fields one edit changed back to what they were before it. Returns the record as it is now.
export async function revertChange(db, adminPool, cat, t, rowId, changeId) {
  if (!(await getRow(db, cat, t, rowId))) throw new UserError('This record no longer exists, or you can’t see it.', 404); // as the person: row rules apply
  const ch = await change(adminPool, changeId);
  if (!ch || ch.op !== 'UPDATE' || ch.schema_name !== t.schema || ch.table_name !== t.name || ch.row_id !== String(rowId)) throw new UserError('That change isn’t part of this record’s history.', 404);
  const cols = (ch.changed || []).map(n => t.columns.find(c => c.name === n)).filter(c => c && !SYSTEM.has(c.kind) && !c.generated && c.name !== t.idColumn);
  if (!cols.length) throw new UserError('Nothing in that change can be put back (its fields are kept by PostgreSQL itself, or are gone).');
  const denied = cols.filter(c => !c.canUpdate);
  if (t.readOnlyReason || denied.length) throw new UserError(t.readOnlyReason || `You can’t change ${denied.map(c => c.label).join(', ')}, so this can’t be undone by you.`, 403);
  const idType = t.columns.find(c => c.name === t.idColumn).sqlType;
  const r = await db.query(`UPDATE ${qt(t)} r SET ${cols.map(c => `${q(c.name)} = x.${q(c.name)}`).join(', ')}
    FROM jsonb_populate_record(null::${qt(t)}, $1::jsonb) x WHERE r.${q(t.idColumn)} = $2::${idType}`, [ch.old_text, String(rowId)]);
  if (!r.rowCount) throw new UserError('This record no longer exists.', 404);
  return { row: await getRow(db, cat, t, rowId), fields: cols.map(c => c.label) };
}

// Brings back a deleted record with the id it had, and the links that were removed with it (as far as the records
// on the other side still exist). Comments are not kept when a record is deleted, so they do not come back.
// Written as the person: a record their row rules wouldn't let them add (or see) is refused, and nothing of it shown.
export async function restoreDeleted(db, adminPool, cat, changeId) {
  const ch = await change(adminPool, changeId);
  const t = ch && cat.tables[`${ch.schema_name}.${ch.table_name}`];
  if (!ch || ch.op !== 'DELETE' || !t || t.isJunction || !t.idColumn) throw new UserError('That isn’t a deleted record you can bring back.', 404);
  if (t.readOnlyReason || !t.can_insert) throw new UserError(t.readOnlyReason || 'Your database role cannot add records to this table.', 403);
  const idType = t.columns.find(c => c.name === t.idColumn).sqlType;
  if ((await db.query(`SELECT 1 FROM ${qt(t)} WHERE ${q(t.idColumn)} = $1::${idType}`, [ch.row_id])).rowCount) throw new UserError('A record with that id is there already, so nothing was restored.', 409);
  const cols = t.columns.filter(c => !['link', 'lookup', 'rollup', 'count', 'votes'].includes(c.kind) && !c.generated && c.canInsert && Object.hasOwn(ch.old || {}, c.name));
  await db.query('SAVEPOINT restore');
  try {
    await db.query(`INSERT INTO ${qt(t)} (${cols.map(c => q(c.name)).join(', ')}) OVERRIDING SYSTEM VALUE
      SELECT ${cols.map(c => `x.${q(c.name)}`).join(', ')} FROM jsonb_populate_record(null::${qt(t)}, $1::jsonb) x`, [ch.old_text]);
    await db.query('RELEASE SAVEPOINT restore');
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT restore');
    if (e.code === '42501') throw new UserError('That isn’t a deleted record you can bring back.', 404); // a row rule (or rights) refused it: say no more
    throw e;
  }
  // Links removed in the same transaction as the record (the junction rows PostgreSQL cascaded away).
  let links = 0;
  for (const l of t.links || []) {
    const j = cat.tables[l.junction]; if (!j) continue;
    const gone = (await adminPool.query(`SELECT old::text AS old_text, old FROM tabella.changes WHERE txid = $1 AND op = 'DELETE' AND schema_name = $2 AND table_name = $3 AND old ->> $4 = $5`, [ch.txid, j.schema, j.name, l.selfColumn, ch.row_id])).rows;
    for (const g of gone) {
      await db.query('SAVEPOINT relink');
      try {
        const jc = j.columns.filter(c => !c.generated && c.canInsert && Object.hasOwn(g.old, c.name)).map(c => q(c.name));
        links += (await db.query(`INSERT INTO ${qt(j)} (${jc.join(', ')}) OVERRIDING SYSTEM VALUE SELECT ${jc.map(c => 'x.' + c).join(', ')} FROM jsonb_populate_record(null::${qt(j)}, $1::jsonb) x ON CONFLICT DO NOTHING`, [g.old_text])).rowCount;
        await db.query('RELEASE SAVEPOINT relink');
      } catch { await db.query('ROLLBACK TO SAVEPOINT relink'); } // the other record is gone too, or links aren't yours to add
    }
  }
  return { table: t.key, id: ch.row_id, label: t.label, links };
}
