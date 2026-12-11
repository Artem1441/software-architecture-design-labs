import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Pool } from 'pg';
import { DrawCoordinator } from '../app/application.js';
import StateRule, { PublicationPolicy, RosterRule, type PublicationRule, type PublicationSnapshot } from '../app/domain.js';
import { createApp, DemoIdentityAdapter, DEMO_TOURNAMENT, DEMO_ACTOR } from '../app/http.js';
import { PgUnitOfWork } from '../app/postgres.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Для интеграционных тестов задайте DATABASE_URL. Тесты создают отдельную временную схему.');
const schema = `lab3_test_${process.pid}`;
const admin = new Pool({ connectionString: databaseUrl });
const pool = new Pool({ connectionString: databaseUrl, options: `-csearch_path=${schema}` });
const category = '20000000-0000-4000-8000-000000000001';
const bracket1 = '50000000-0000-4000-8000-000000000001';
const bracket2 = '50000000-0000-4000-8000-000000000002';
const token = 'lab3-local-publisher-token';
const viewerToken = 'lab3-local-viewer-token';
let seed: string;
let server: Server;
let base: string;

before(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await pool.query(await readFile('schema.sql', 'utf8'));
  seed = await readFile('seed.sql', 'utf8');
  const coordinator = new DrawCoordinator(new PgUnitOfWork(pool), new PublicationPolicy([new StateRule(), new RosterRule()]));
  server = createApp(coordinator, new DemoIdentityAdapter(token, viewerToken)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/tournaments/${DEMO_TOURNAMENT}/categories/${category}/publication`;
});

beforeEach(async () => {
  await pool.query('TRUNCATE tournaments, categories, registrations, bracket_versions, bracket_entries, audit_events CASCADE');
  await pool.query(seed);
});

after(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

async function publish(bracketId = bracket1, expectedVersion = 1, bearer = token) {
  const response = await fetch(base, { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`,
  }, body: JSON.stringify({ bracketId, expectedVersion }) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function assertUnchanged(): Promise<void> {
  assert.deepEqual((await pool.query('SELECT version, published_bracket_id FROM categories')).rows,
    [{ version: 1, published_bracket_id: null }]);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM audit_events')).rows[0].count, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM bracket_versions WHERE published_at IS NOT NULL')).rows[0].count, 0);
}

test('Контракт PublicationRule: общий вход, отсутствие мутаций, стабильный список ошибок', () => {
  const snapshot: PublicationSnapshot = {
    category: { id: category, version: 1, rosterVersion: 1, startedAt: null, publishedBracketId: null },
    bracket: { id: bracket1, version: 1, rosterVersion: 1, approvedAt: '2026-12-01T10:00:00Z', approvedBy: DEMO_ACTOR,
      publishedAt: null, publishedBy: null },
    admittedIds: ['a', 'b'], entries: [{ registrationId: 'a', position: 1 }, { registrationId: 'b', position: 2 }],
  };
  function freeze(value: unknown): void {
    if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freeze); }
  }
  freeze(snapshot);
  const rules: PublicationRule[] = [new StateRule(), new RosterRule()];
  for (const rule of rules) {
    assert.deepEqual(rule.validate(snapshot), []);
    assert.deepEqual(rule.validate(snapshot), []);
  }
  const invalid = { ...snapshot, bracket: { ...snapshot.bracket, approvedAt: null }, entries: [] };
  freeze(invalid);
  for (const rule of rules) {
    const result = rule.validate(invalid);
    assert.ok(result.length > 0);
    assert.deepEqual(rule.validate(invalid), result);
  }
  const five = { ...snapshot, admittedIds: ['a', 'b', 'c', 'd', 'e'],
    entries: ['a', 'b', 'c', 'd', 'e'].map((registrationId, i) => ({ registrationId, position: i + 1 })) };
  assert.equal(new RosterRule().validate(five)[0]?.code, 'INVALID_ROSTER');
  const spreadByes = { ...five, entries: five.entries.map((entry, i) => ({ ...entry, position: [1, 2, 3, 5, 7][i]! })) };
  assert.deepEqual(new RosterRule().validate(spreadByes), []);
});

test('Успех и повтор: публикация, автор, время и один аудит', async () => {
  const first = await publish();
  assert.equal(first.status, 200);
  assert.equal(first.body.version, 2);
  assert.equal(first.body.publishedBy, DEMO_ACTOR);
  assert.equal(first.body.bracketId, bracket1);
  assert.ok(Number.isFinite(Date.parse(first.body.publishedAt as string)));
  const repeated = await publish();
  assert.deepEqual(repeated, first);
  const events = (await pool.query('SELECT bracket_id, previous_bracket_id, actor_id FROM audit_events')).rows;
  assert.deepEqual(events, [{ bracket_id: bracket1, previous_bracket_id: null, actor_id: DEMO_ACTOR }]);
});

test('Нет токена, прав или корректного JSON: отказ до изменения данных', async () => {
  assert.equal((await publish(bracket1, 1, 'wrong-token')).status, 401);
  assert.equal((await publish(bracket1, 1, viewerToken)).status, 403);
  assert.equal((await publish('not-a-uuid')).status, 400);
  assert.equal((await publish(bracket1, 0)).status, 400);
  const invalidJson = await fetch(base, { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
  }, body: '{broken' });
  assert.equal(invalidJson.status, 400);
  const oversized = await fetch(base, { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
  }, body: JSON.stringify({ padding: 'x'.repeat(2500) }) });
  assert.equal(oversized.status, 413);
  await assertUnchanged();
});

test('Устаревшая версия запроса даёт 409, отсутствующая сетка – 404', async () => {
  const stale = await publish(bracket1, 7);
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'VERSION_CONFLICT');
  assert.equal((await publish('50000000-0000-4000-8000-000000000099')).status, 404);
  await assertUnchanged();
});

test('Неутверждённая версия и начавшаяся категория не публикуются', async () => {
  await pool.query('UPDATE bracket_versions SET approved_at = NULL, approved_by = NULL WHERE id = $1', [bracket1]);
  assert.equal((await publish()).body.code, 'NOT_APPROVED');
  await pool.query('UPDATE categories SET started_at = now()');
  assert.equal((await publish(bracket2)).body.code, 'CATEGORY_STARTED');
  await assertUnchanged();
});

test('Изменённый допуск, версия состава и неверная позиция блокируют публикацию', async () => {
  await pool.query('UPDATE categories SET roster_version = 2');
  assert.equal((await publish()).body.code, 'ROSTER_CHANGED');
  await pool.query('UPDATE categories SET roster_version = 1');
  await pool.query("UPDATE registrations SET admitted = false WHERE id = '30000000-0000-4000-8000-000000000001'");
  assert.equal((await publish()).body.code, 'INVALID_ROSTER');
  await pool.query('UPDATE registrations SET admitted = true');
  await pool.query('UPDATE bracket_entries SET position = 99 WHERE bracket_id = $1 AND position = 1', [bracket1]);
  assert.equal((await publish()).body.code, 'INVALID_ROSTER');
  await assertUnchanged();
});

test('Сбой записи аудита откатывает уже выполненные UPDATE', async () => {
  await pool.query(`CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test audit failure'; END; $$;
    CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_audit()`);
  try {
    assert.equal((await publish()).status, 500);
    await assertUnchanged();
  } finally {
    await pool.query('DROP TRIGGER reject_audit ON audit_events; DROP FUNCTION reject_audit()');
  }
});

test('Две конкурентные разные публикации: одна успешна, другая получает 409', async () => {
  const results = await Promise.all([publish(bracket1), publish(bracket2)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal((await pool.query('SELECT version FROM categories')).rows[0].version, 2);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM audit_events')).rows[0].count, 1);
});

test('Два конкурентных повтора одной команды создают одну публикацию', async () => {
  const results = await Promise.all([publish(), publish()]);
  assert.equal(results[0]!.status, 200);
  assert.deepEqual(results[0], results[1]);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM audit_events')).rows[0].count, 1);
});

test('Новая публикация сохраняет предыдущую версию и связь в аудите', async () => {
  const first = await publish(bracket1);
  const second = await publish(bracket2, 2);
  assert.equal(second.status, 200);
  assert.equal(second.body.version, 3);
  const old = (await pool.query('SELECT published_at FROM bracket_versions WHERE id = $1', [bracket1])).rows[0];
  assert.equal(old.published_at.toISOString(), first.body.publishedAt);
  const events = (await pool.query('SELECT previous_bracket_id FROM audit_events WHERE bracket_id = $1', [bracket2])).rows;
  assert.deepEqual(events, [{ previous_bracket_id: bracket1 }]);
});

test('Ограничения БД запрещают повтор позиции и участника из другой категории', async () => {
  await assert.rejects(pool.query('UPDATE bracket_entries SET position = 2 WHERE bracket_id = $1 AND position = 1', [bracket1]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23505');
  const otherCategory = '20000000-0000-4000-8000-000000000002';
  const otherRegistration = '30000000-0000-4000-8000-000000000005';
  await pool.query("INSERT INTO categories (id, tournament_id, name) VALUES ($1, $2, 'Другая категория')", [otherCategory, DEMO_TOURNAMENT]);
  await pool.query('INSERT INTO registrations (id, category_id, athlete_id) VALUES ($1, $2, $3)',
    [otherRegistration, otherCategory, '40000000-0000-4000-8000-000000000005']);
  await assert.rejects(pool.query('INSERT INTO bracket_entries VALUES ($1, $2, $3, 5)', [bracket1, category, otherRegistration]),
    (error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === '23503');
});
