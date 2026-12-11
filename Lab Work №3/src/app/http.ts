import express, { type ErrorRequestHandler } from "express"
import { timingSafeEqual } from "node:crypto"
import { AppError } from "./domain.js"
import {
  AccessPolicy,
  type Actor,
  type DrawCoordinator,
} from "./application.js"

export const DEMO_TOURNAMENT = "10000000-0000-4000-8000-000000000001"
export const DEMO_ACTOR = "90000000-0000-4000-8000-000000000001"

// Локальная замена A09 для стенда. Роль и турнир задаёт сервер, а не HTTP-клиент.
export class DemoIdentityAdapter {
  constructor(
    private readonly publisherToken: string,
    private readonly viewerToken: string,
  ) {
    if (
      publisherToken.length < 16 ||
      viewerToken.length < 16 ||
      publisherToken === viewerToken
    ) {
      throw new Error(
        "Для стенда нужны два различных DEMO_*_TOKEN длиной от 16 символов.",
      )
    }
  }

  authenticate(authorization: string | undefined): Actor {
    const token = authorization?.startsWith("Bearer ")
      ? authorization.slice(7)
      : ""
    const matches = (expected: string) => {
      const a = Buffer.from(token)
      const b = Buffer.from(expected)
      return a.length === b.length && timingSafeEqual(a, b)
    }
    if (matches(this.publisherToken))
      return { id: DEMO_ACTOR, publishTournamentIds: [DEMO_TOURNAMENT] }
    if (matches(this.viewerToken))
      return {
        id: "90000000-0000-4000-8000-000000000002",
        publishTournamentIds: [],
      }
    throw new AppError(
      401,
      "UNAUTHENTICATED",
      "Нужен действующий токен стенда.",
    )
  }
}

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  )

export function createApp(
  coordinator: DrawCoordinator,
  identity: DemoIdentityAdapter,
  access = new AccessPolicy(),
) {
  const app = express()
  app.disable("x-powered-by")
  app.use(express.json({ limit: "2kb" }))
  app.get("/health", (_req, res) => res.json({ status: "ok" }))
  app.post(
    "/api/tournaments/:tournamentId/categories/:categoryId/publication",
    async (req, res) => {
      const actor = identity.authenticate(req.get("authorization"))
      const { tournamentId, categoryId } = req.params
      const body: unknown = req.body
      if (
        !uuid(tournamentId) ||
        !uuid(categoryId) ||
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        !("bracketId" in body) ||
        !uuid(body.bracketId) ||
        !("expectedVersion" in body) ||
        typeof body.expectedVersion !== "number" ||
        !Number.isSafeInteger(body.expectedVersion) ||
        body.expectedVersion < 1 ||
        Object.keys(body).some(
          (key) => key !== "bracketId" && key !== "expectedVersion",
        )
      ) {
        throw new AppError(
          400,
          "INVALID_REQUEST",
          "Нужны UUID турнира, категории, bracketId и положительный expectedVersion.",
        )
      }
      access.assertCanPublish(actor, tournamentId)
      const publication = await coordinator.publish({
        tournamentId,
        categoryId,
        bracketId: body.bracketId,
        expectedVersion: body.expectedVersion,
        actorId: actor.id,
      })
      res.status(200).json(publication)
    },
  )
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof AppError) {
      res
        .status(error.status)
        .json({ code: error.code, message: error.message })
    } else if (error instanceof SyntaxError && "body" in error) {
      res
        .status(400)
        .json({ code: "INVALID_JSON", message: "Некорректный JSON." })
    } else if (
      typeof error === "object" &&
      error !== null &&
      "type" in error &&
      error.type === "entity.too.large"
    ) {
      res
        .status(413)
        .json({
          code: "PAYLOAD_TOO_LARGE",
          message: "Тело запроса превышает 2 КБ.",
        })
    } else {
      res
        .status(500)
        .json({ code: "INTERNAL_ERROR", message: "Публикация не выполнена." })
    }
  }
  app.use(errors)
  return app
}
