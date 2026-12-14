// CLI for scripts/check-subnets.sh. Reads one JSON object on stdin:
// { compose: the resolved compose config, networks: the `docker network
// inspect` array, routes: the `ip -4 route show` text, allRoutes: the
// `ip -4 route show table all` text }. It takes no file paths, so it reads
// nothing but what the caller hands it.
// Prints { conflicts: [...], warnings: [...] } as JSON on stdout and exits 0;
// the caller decides what a conflict means. Exits 2 on bad input. Any other
// exit (a crash of Node itself) is a failure to run, never a conflict.
import { readFileSync } from 'node:fs'
import { findConflicts, otherTableRoutes, parseRoutes } from './lib.mjs'

try {
  // Input that is not this shape (no compose object, a network list that is
  // not an array, routes that are not text) throws below and exits 2.
  const { compose, networks = [], routes = '', allRoutes = '' } = JSON.parse(readFileSync(0, 'utf8'))
  const main = parseRoutes(routes)
  const result = findConflicts({ compose, networks, routes: main, otherRoutes: otherTableRoutes(allRoutes, main) })
  // No process.exit here: it can cut a long report written to a pipe
  process.stdout.write(JSON.stringify(result) + '\n')
} catch (err) {
  console.error(`check-subnets: ${err.message}`)
  process.exitCode = 2
}
