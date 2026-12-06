// CLI for scripts/check-subnets.sh. Reads one JSON object on stdin:
// { compose: the resolved compose config, networks: the `docker network
// inspect` array, routes: the `ip -4 route show` text }. It takes no file
// paths, so it reads nothing but what the caller hands it. Prints each
// conflict on its own line to stderr; exit 0 when there is none, 1 when
// there are conflicts, 2 on bad input.
import { readFileSync } from 'node:fs'
import { findConflicts, parseRoutes } from './lib.mjs'

try {
  const input = JSON.parse(readFileSync(0, 'utf8'))
  if (input === null || typeof input !== 'object' || typeof input.compose !== 'object' || input.compose === null) {
    throw new Error('stdin must be a JSON object with compose, networks and routes')
  }
  const networks = Array.isArray(input.networks) ? input.networks : []
  const routes = parseRoutes(typeof input.routes === 'string' ? input.routes : '')
  const problems = findConflicts({ compose: input.compose, networks, routes })
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(problems.length === 0 ? 0 : 1)
} catch (err) {
  console.error(`check-subnets: ${err.message}`)
  process.exit(2)
}
