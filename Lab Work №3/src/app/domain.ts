export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export interface PublicationSnapshot {
  readonly category: {
    readonly id: string
    readonly version: number
    readonly rosterVersion: number
    readonly startedAt: string | null
    readonly publishedBracketId: string | null
  }
  readonly bracket: {
    readonly id: string
    readonly version: number
    readonly rosterVersion: number
    readonly approvedAt: string | null
    readonly approvedBy: string | null
    readonly publishedAt: string | null
    readonly publishedBy: string | null
  }
  readonly admittedIds: readonly string[]
  readonly entries: readonly {
    readonly registrationId: string
    readonly position: number
  }[]
}

export interface ValidationIssue {
  readonly code: string
  readonly message: string
}

// Контракт каждого правила: любой корректный Snapshot, без изменения входа и I/O.
// Допустимый снимок даёт [], нарушение своего ограничения – список причин.
export interface PublicationRule {
  validate(snapshot: PublicationSnapshot): ValidationIssue[]
}

// 	Проверяет, что сетка утверждена, а поединки ещё не начались
export default class StateRule implements PublicationRule {
  validate({ category, bracket }: PublicationSnapshot): ValidationIssue[] {
    if (category.startedAt) {
      return [{ code: "CATEGORY_STARTED", message: "Поединки уже начались." }]
    }
    if (!bracket.approvedAt || !bracket.approvedBy) {
      return [
        { code: "NOT_APPROVED", message: "Версия сетки ещё не утверждена." },
      ]
    }
    return []
  }
}

// 	Проверяет актуальность состава и размещение допущенных участников
export class RosterRule implements PublicationRule {
  validate({
    category,
    bracket,
    admittedIds,
    entries,
  }: PublicationSnapshot): ValidationIssue[] {
    if (category.rosterVersion !== bracket.rosterVersion) {
      return [
        {
          code: "ROSTER_CHANGED",
          message: "Состав категории изменился после подготовки сетки.",
        },
      ]
    }
    const admitted = new Set(admittedIds)
    const included = new Set(entries.map((entry) => entry.registrationId))
    const positions = new Set(entries.map((entry) => entry.position))
    const capacity = 2 ** Math.ceil(Math.log2(admitted.size))
    const occupiedPairs = new Set(
      entries.map((entry) => Math.floor((entry.position - 1) / 2)),
    )
    const valid =
      admitted.size >= 2 &&
      entries.length === admitted.size &&
      included.size === entries.length &&
      positions.size === entries.length &&
      occupiedPairs.size === capacity / 2 &&
      entries.every(
        (entry) =>
          admitted.has(entry.registrationId) &&
          Number.isInteger(entry.position) &&
          entry.position >= 1 &&
          entry.position <= capacity,
      )
    return valid
      ? []
      : [
          {
            code: "INVALID_ROSTER",
            message:
              "Сетка должна содержать всех допущенных участников по одному разу на допустимых позициях.",
          },
        ]
  }
}

// 	Проверяет версию данных и запускает предметные правила
export class PublicationPolicy {
  constructor(private readonly rules: readonly PublicationRule[]) {}

  check(snapshot: PublicationSnapshot, expectedVersion: number): void {
    if (snapshot.category.version !== expectedVersion) {
      throw new AppError(
        409,
        "VERSION_CONFLICT",
        "Категория уже изменена. Обновите данные.",
      )
    }
    const issue = this.rules.flatMap((rule) => rule.validate(snapshot))[0]
    if (issue) throw new AppError(422, issue.code, issue.message)
  }
}
