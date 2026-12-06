// CLI for scripts/check-subnets.sh. Reads one JSON object on stdin:
// { compose: the resolved compose config, networks: the `docker network
// inspect` array, routes: the `ip -4 route show` text }. It takes no file
// paths, so it reads nothing but what the caller hands it. Prints each
// conflict on its own line to stderr; exit 0 when there is none, 1 when
// there are conflicts, 2 on bad input.
import { readFileSync } from 'node:fs'
import { findConflicts, parseRoutes } from './lib.mjs'

try {
  // Input that is not this shape (no compose object, a network list that is
  // not an array, routes that are not text) throws below and exits 2.
  const { compose, networks = [], routes = '' } = JSON.parse(readFileSync(0, 'utf8'))
  const problems = findConflicts({ compose, networks, routes: parseRoutes(routes) })
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(problems.length === 0 ? 0 : 1)
} catch (err) {
  console.error(`check-subnets: ${err.message}`)
  process.exit(2)
}
