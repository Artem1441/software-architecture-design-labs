import type { PublicationSnapshot } from "./domain.js"

export interface Publication {
  categoryId: string
  bracketId: string
  version: number
  publishedAt: string
  publishedBy: string
}

export interface PublicationReader {
  loadForUpdate(
    tournamentId: string,
    categoryId: string,
    bracketId: string,
  ): Promise<PublicationSnapshot>
}

export interface PublicationWriter {
  publish(
    snapshot: PublicationSnapshot,
    actorId: string,
    at: string,
  ): Promise<Publication>
}

export interface AuditWriter {
  appendAudit(event: {
    categoryId: string
    bracketId: string
    previousBracketId: string | null
    actorId: string
    at: string
  }): Promise<void>
}

export interface PublicationTransaction
  extends PublicationReader, PublicationWriter, AuditWriter {}

// 	Задаёт договор о выполнении операций в одной транзакции
export interface UnitOfWork {
  run<T>(action: (tx: PublicationTransaction) => Promise<T>): Promise<T>
}
