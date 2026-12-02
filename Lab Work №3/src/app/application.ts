import { AppError, PublicationPolicy } from "./domain.js"
import type { Publication, UnitOfWork } from "./ports.js"

export interface Actor {
  readonly id: string
  readonly publishTournamentIds: readonly string[]
}

export interface PublishCommand {
  readonly tournamentId: string
  readonly categoryId: string
  readonly bracketId: string
  readonly expectedVersion: number
  readonly actorId: string
}

// 	Проверяет право пользователя публиковать сетку конкретного турнира
export class AccessPolicy {
  assertCanPublish(actor: Actor, tournamentId: string): void {
    if (!actor.publishTournamentIds.includes(tournamentId)) {
      throw new AppError(
        403,
        "FORBIDDEN",
        "Нет права публикации в этом турнире.",
      )
    }
  }
}

// 	Управляет последовательностью публикации сетки
export class DrawCoordinator {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly policy: PublicationPolicy,
  ) {}

  publish(command: PublishCommand): Promise<Publication> {
    return this.uow.run(async (tx) => {
      const snapshot = await tx.loadForUpdate(
        command.tournamentId,
        command.categoryId,
        command.bracketId,
      )
      const { category, bracket } = snapshot

      if (
        category.publishedBracketId === bracket.id &&
        bracket.publishedAt &&
        bracket.publishedBy
      ) {
        return {
          categoryId: category.id,
          bracketId: bracket.id,
          version: category.version,
          publishedAt: bracket.publishedAt,
          publishedBy: bracket.publishedBy,
        }
      }

      this.policy.check(snapshot, command.expectedVersion)

      const at = new Date().toISOString()
      const publication = await tx.publish(snapshot, command.actorId, at)

      await tx.appendAudit({
        categoryId: category.id,
        bracketId: bracket.id,
        previousBracketId: category.publishedBracketId,
        actorId: command.actorId,
        at,
      })

      return publication
    })
  }
}
