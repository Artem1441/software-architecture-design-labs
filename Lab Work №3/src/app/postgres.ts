import { randomUUID } from "node:crypto"
import type { Pool, PoolClient } from "pg"
import { AppError, type PublicationSnapshot } from "./domain.js"
import type {
  AuditWriter,
  Publication,
  PublicationTransaction,
  UnitOfWork,
} from "./ports.js"

// Выполняет SQL для чтения, публикации и записи аудита
class PgPublicationTransaction implements PublicationTransaction {
  constructor(private readonly client: PoolClient) {}

  async loadForUpdate(
    tournamentId: string,
    categoryId: string,
    bracketId: string,
  ): Promise<PublicationSnapshot> {
    // Все изменяющие состав/начало поединков сценарии сначала блокируют эту же
    // категорию; смена допуска увеличивает roster_version, правка создаёт новую
    // версию сетки. Эти отдельные сценарии не входят в срез публикации.
    const categoryResult = await this.client.query(
      `SELECT id, version, roster_version, started_at, published_bracket_id
         FROM categories WHERE id = $1 AND tournament_id = $2 FOR UPDATE`,
      [categoryId, tournamentId],
    )
    const category = categoryResult.rows[0]
    if (!category)
      throw new AppError(
        404,
        "CATEGORY_NOT_FOUND",
        "Категория не найдена в этом турнире.",
      )
    const bracketResult = await this.client.query(
      `SELECT id, version, roster_version, approved_at, approved_by, published_at, published_by
         FROM bracket_versions WHERE id = $1 AND category_id = $2 FOR UPDATE`,
      [bracketId, categoryId],
    )
    const bracket = bracketResult.rows[0]
    if (!bracket)
      throw new AppError(
        404,
        "BRACKET_NOT_FOUND",
        "Версия сетки не найдена в этой категории.",
      )
    const registrations = await this.client.query(
      `SELECT id, admitted FROM registrations WHERE category_id = $1 ORDER BY id FOR SHARE`,
      [categoryId],
    )
    const entries = await this.client.query(
      `SELECT registration_id, position FROM bracket_entries WHERE bracket_id = $1 ORDER BY position FOR SHARE`,
      [bracketId],
    )
    return {
      category: {
        id: category.id,
        version: category.version,
        rosterVersion: category.roster_version,
        startedAt: category.started_at?.toISOString() ?? null,
        publishedBracketId: category.published_bracket_id,
      },
      bracket: {
        id: bracket.id,
        version: bracket.version,
        rosterVersion: bracket.roster_version,
        approvedAt: bracket.approved_at?.toISOString() ?? null,
        approvedBy: bracket.approved_by,
        publishedAt: bracket.published_at?.toISOString() ?? null,
        publishedBy: bracket.published_by,
      },
      admittedIds: registrations.rows
        .filter((row) => row.admitted)
        .map((row) => row.id as string),
      entries: entries.rows.map((row) => ({
        registrationId: row.registration_id as string,
        position: row.position as number,
      })),
    }
  }

  async publish(
    snapshot: PublicationSnapshot,
    actorId: string,
    at: string,
  ): Promise<Publication> {
    await this.client.query(
      `UPDATE bracket_versions SET published_at = $2, published_by = $3 WHERE id = $1`,
      [snapshot.bracket.id, at, actorId],
    )
    const updated = await this.client.query(
      `UPDATE categories SET published_bracket_id = $2, version = version + 1 WHERE id = $1 RETURNING version`,
      [snapshot.category.id, snapshot.bracket.id],
    )
    return {
      categoryId: snapshot.category.id,
      bracketId: snapshot.bracket.id,
      version: updated.rows[0].version,
      publishedAt: at,
      publishedBy: actorId,
    }
  }

  async appendAudit(
    event: Parameters<AuditWriter["appendAudit"]>[0],
  ): Promise<void> {
    await this.client.query(
      `INSERT INTO audit_events (id, category_id, bracket_id, previous_bracket_id, actor_id, happened_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        randomUUID(),
        event.categoryId,
        event.bracketId,
        event.previousBracketId,
        event.actorId,
        event.at,
      ],
    )
  }
}

// 	Реализует этот договор через PostgreSQL
export class PgUnitOfWork implements UnitOfWork {
  constructor(private readonly pool: Pool) {}

  async run<T>(action: (tx: PublicationTransaction) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      const result = await action(new PgPublicationTransaction(client))
      await client.query("COMMIT")
      return result
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  }
}
