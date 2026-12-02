import { Pool } from "pg"
import { DrawCoordinator } from "./application.js"
import StateRule, { PublicationPolicy, RosterRule } from "./domain.js"
import { createApp, DemoIdentityAdapter } from "./http.js"
import { PgUnitOfWork } from "./postgres.js"

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`Не задана переменная ${name}.`)
  return value
}
const pool = new Pool({ connectionString: required("DATABASE_URL") })
const coordinator = new DrawCoordinator(
  new PgUnitOfWork(pool),
  new PublicationPolicy([new StateRule(), new RosterRule()]),
)
const identity = new DemoIdentityAdapter(
  required("DEMO_PUBLISHER_TOKEN"),
  required("DEMO_VIEWER_TOKEN"),
)
await pool.query("SELECT 1")
const server = createApp(coordinator, identity).listen(
  Number(process.env.PORT ?? 3000),
  () => {
    console.log(
      "ПроБои: стенд публикации сетки, порт",
      process.env.PORT ?? 3000,
    )
  },
)
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => void pool.end()))
}
