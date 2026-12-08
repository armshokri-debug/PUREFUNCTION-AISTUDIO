// Reconstruct recorded application objects only. Native Supabase schemas come from the disposable stack.
import { readFileSync } from 'node:fs';
const catalog = JSON.parse(readFileSync(new URL('../../supabase/schema-reference-2026-11-13.json', import.meta.url)));
const quote = s => '"' + s.replaceAll('"', '""') + '"';
const qualified = (schema, table) => `${quote(schema)}.${quote(table)}`;
const tables = new Map();
for (const c of catalog.columns) {
  if (c.table_name === 'messages') continue;
  const table = qualified(c.table_schema, c.table_name);
  const type = c.data_type === 'ARRAY' && c.udt_name === '_timestamptz' ? 'timestamptz[]' : c.data_type;
  if (type === 'ARRAY') throw Error('Unsupported captured array type');
  const columns = tables.get(table) ?? [];
  columns.push(`${quote(c.column_name)} ${type}${c.column_default === null ? '' : ' DEFAULT ' + c.column_default}${c.is_nullable === 'NO' ? ' NOT NULL' : ''}`);
  tables.set(table, columns);
}
console.log("BEGIN; SET LOCAL search_path TO public, pg_catalog; SET LOCAL check_function_bodies TO off; CREATE SCHEMA IF NOT EXISTS private;");
for (const [table, columns] of tables) console.log(`CREATE TABLE ${table} (${columns.join(', ')});`);
const constraints = catalog.constraints.filter(c => tables.has(qualified(c.schema, c.table)));
for (const c of [...constraints.filter(c => !c.definition.startsWith('FOREIGN KEY')), ...constraints.filter(c => c.definition.startsWith('FOREIGN KEY'))]) {
  console.log(`ALTER TABLE ${qualified(c.schema, c.table)} ADD CONSTRAINT ${quote(c.name)} ${c.definition};`);
}
for (const f of catalog.functions) console.log(f.definition.trim() + ';');
for (const g of catalog.grants) {
  if (g.grantee !== 'authenticated' && g.grantee !== 'anon') continue;
  const table = qualified(g.table_schema, g.table_name);
  if (tables.has(table)) console.log(`GRANT ${g.privilege_type} ON ${table} TO ${quote(g.grantee)};`);
}
for (const [table] of tables) if (table.startsWith('"public"')) console.log(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
for (const p of catalog.policies) {
  const table = qualified(p.schemaname, p.tablename);
  if (!tables.has(table)) continue;
  console.log(`CREATE POLICY ${quote(p.policyname)} ON ${table} AS ${p.permissive} FOR ${p.cmd} TO ${p.roles.map(r => r === 'public' ? 'PUBLIC' : quote(r)).join(', ')}${p.qual ? ' USING (' + p.qual + ')' : ''}${p.with_check ? ' WITH CHECK (' + p.with_check + ')' : ''};`);
}
for (const t of catalog.triggers) if (t.table !== 'messages') console.log(t.definition + ';');
console.log(`
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.can_manage_client(text), private.my_client_id(), private.basic_is_coach(), private.has_profile(), private.is_coach(), private.can_see_profile(uuid,text) TO authenticated;
REVOKE ALL ON FUNCTION public.save_workout_results_secure(text,text,timestamptz,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_workout_results_secure(text,text,timestamptz,jsonb) TO authenticated;
ALTER PUBLICATION supabase_realtime ADD TABLE public.workouts;
COMMIT;
`);
