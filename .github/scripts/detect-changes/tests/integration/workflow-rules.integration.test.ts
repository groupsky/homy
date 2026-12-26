/**
 * Three rules that have broken `ci-unified.yml` before:
 *
 * 1. A job after a skipped job is skipped too, unless its `if` has `always()`
 *    and accepts both `success` and `skipped` for that job (PR #1229).
 * 2. A value written to GITHUB_OUTPUT as `name=value` must be one line. `jq -s`
 *    prints several lines unless it also gets `-c` (PR #1237).
 *
 * 3. A pull request from a fork has a read-only token: no push to GHCR, and
 *    never `pull_request_target`, which would run its code with a write token
 *    (issue #2130).
 *
 * The tests read the committed workflow files.
 */

import { describe, test, expect } from '@jest/globals';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as yaml from 'js-yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '../../../../..');
const workflowsDir = path.join(repoRoot, '.github/workflows');

interface Step {
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}

interface Job {
  permissions?: Record<string, string>;
  needs?: string | string[];
  if?: string;
  steps?: Step[];
}

function readJobs(file: string): Record<string, Job> {
  const parsed = yaml.load(fs.readFileSync(path.join(workflowsDir, file), 'utf-8')) as {
    jobs?: Record<string, Job>;
  };
  return parsed.jobs ?? {};
}

/** The parts of a condition joined by `&&` outside of any brackets. */
function andParts(condition: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let part = '';
  for (let i = 0; i < condition.length; i++) {
    const char = condition[i]!;
    if (char === '(') depth++;
    if (char === ')') depth--;
    if (depth === 0 && condition.startsWith('&&', i)) {
      parts.push(part);
      part = '';
      i++;
    } else {
      part += char;
    }
  }
  return [...parts, part].map((p) => p.replace(/\s+/g, ' ').trim());
}

/**
 * The calls of `jq` in a script that have `-s` but not `-c`, in any spelling
 * (`-s`, `-rs`, `--slurp`; `-c`, `-sc`, `--compact-output`), before or after the
 * filter. A `|`, `;`, `)` or new line inside quotes does not end the call.
 */
function multiLineSlurps(script: string): string[] {
  const quoted = String.raw`'[^']*'|"(?:\\.|[^"\\])*"`;
  const code = script
    .replace(/\\\n/g, ' ')
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  return (code.match(new RegExp(String.raw`\bjq\s(?:${quoted}|[^|;)\n'"])*`, 'g')) ?? []).filter(
    (call) => {
      const options = call
        .replace(new RegExp(quoted, 'g'), ' ')
        .split(/\s+/)
        .filter((word) => word.startsWith('-'));
      const has = (short: string, long: string) =>
        options.some((o) => o === long || (/^-[a-zA-Z]+$/.test(o) && o.includes(short)));
      return has('s', '--slurp') && !has('c', '--compact-output');
    }
  );
}

const ciJobs = readJobs('ci-unified.yml');
const STAGE_4_JOBS = ['version-consistency-check', 'healthcheck-tests', 'lights-integration-test'];

describe('jobs of ci-unified.yml that run after a skipped job', () => {
  test.each([
    ['build-app-images', ['prepare-base-images']],
    ['push-built-images', ['build-app-images', ...STAGE_4_JOBS]],
    ['retag-unchanged-images', ['build-app-images', ...STAGE_4_JOBS]],
  ])('%s has always() and accepts success and skipped', (name, dependencies) => {
    const job = ciJobs[name]!;
    const parts = andParts(job.if ?? '');

    expect(parts).toContain('always()');
    // An `||` outside of brackets, or one more status check, could undo the rest
    expect(parts.filter((part) => part.replace(/\(.*\)/g, '').includes('||'))).toEqual([]);
    expect(job.if).not.toMatch(/\b(success|failure|cancelled)\(\)/);
    for (const dependency of dependencies) {
      expect(job.needs).toContain(dependency);
      expect(parts.filter((part) => part.includes(`needs.${dependency}.result`))).toEqual([
        `(needs.${dependency}.result == 'success' || needs.${dependency}.result == 'skipped')`,
      ]);
    }
  });
});

describe('one-line outputs', () => {
  test.each([
    ['jq -s .', 1],
    ['A=$(jq -R . | jq -s .)', 1],
    ['jq -rs "."', 1],
    ['jq --slurp .', 1],
    ['jq \\\n  -s .', 1],
    ['jq -c . a.json; jq -s .', 1],
    ["jq '.[] | .a' -s a.json", 1],
    ["jq '.[]\n  | .a' -s a.json", 1],
    ["jq -s'.' a.json", 1],
    ['echo "$(jq -s . "$FILE")"', 1],
    ["jq -s '.a | .b' -c a.json", 0],
    ['jq -sc .', 0],
    ['jq -c -s .', 0],
    ['jq --slurp --compact-output .', 0],
    ['jq -r . a.json', 0],
    ['# jq -s .', 0],
  ])('the check of %j finds %i call(s)', (script, count) => {
    expect(multiLineSlurps(script)).toHaveLength(count);
  });

  const files = fs.readdirSync(workflowsDir).filter((file) => file.endsWith('.yml'));

  test('there are workflow files to check', () => {
    expect(files).toContain('ci-unified.yml');
  });

  test.each(files)('%s: no step that writes to GITHUB_OUTPUT uses jq -s without -c', (file) => {
    const wrong = Object.entries(readJobs(file)).flatMap(([job, { steps = [] }]) =>
      steps
        .filter(({ run }) => run?.includes('GITHUB_OUTPUT'))
        .flatMap(({ name, run }) => multiLineSlurps(run!).map((call) => `${job} / ${name}: ${call}`))
    );

    expect(wrong).toEqual([]);
  });
});

describe('a pull request from a fork', () => {
  const FORK = "needs.detect-changes.outputs.is_fork == 'true'";
  const NOT_FORK = "needs.detect-changes.outputs.is_fork != 'true'";
  const jobs = readJobs('ci-unified.yml');
  const step = (job: string, name: string): Step => {
    const found = jobs[job]?.steps?.find((s) => s.name === name);
    expect(found).toBeDefined();
    return found!;
  };

  test.each(fs.readdirSync(workflowsDir).filter((file) => file.endsWith('.yml')))(
    '%s: does not run on pull_request_target',
    (file) => {
      const text = fs.readFileSync(path.join(workflowsDir, file), 'utf-8');
      const { on } = yaml.load(text, { schema: yaml.CORE_SCHEMA }) as { on: unknown };
      expect(JSON.stringify(on)).not.toContain('pull_request_target');
    }
  );

  /** Runs the build step with a fake docker and returns its docker calls. */
  const build = (isFork: string, dockerExit = 0): { status: number | null; calls: string } => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-step-'));
    try {
      fs.writeFileSync(path.join(dir, 'Dockerfile'), '');
      fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\necho "$@" >> "${dir}/calls"\nexit ${dockerExit}\n`, {
        mode: 0o755,
      });
      const { run, env } = step('build-app-images', 'Build service image');
      expect(env?.['IS_FORK']).toBe('${{ needs.detect-changes.outputs.is_fork }}');
      const script = run!.replace(/\$\{\{[^}]*\}\}/g, 'example');
      const { status } = spawnSync('bash', ['-e', '-c', script], {
        env: {
          PATH: `${dir}:${process.env['PATH']}`,
          BUILD_PATH: dir,
          SERVICES: 'example',
          PRIMARY_SERVICE: 'example',
          SHA: '0'.repeat(40),
          RUNNER_TEMP: dir,
          IS_FORK: isFork,
        },
      });
      return { status, calls: fs.readFileSync(path.join(dir, 'calls'), 'utf-8') };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test('Stage 3 builds without a push, and still fails when the build fails', () => {
    const { status, calls } = build('true');
    expect(status).toBe(0);
    expect(calls).toMatch(/ --load /);
    expect(calls).not.toContain('push');
    expect(build('true', 1).status).toBe(1);
  });

  test('Stage 3 pushes for this repository', () => {
    const { status, calls } = build('false');
    expect(status).toBe(0);
    expect(calls).toMatch(/ --push /);
    expect(calls).not.toContain('--load');
  });

  test('Stage 4 tests the image of Stage 3 for a fork, and the one in GHCR for this repository', () => {
    expect(step('healthcheck-tests', 'Load the image (fork)').if).toBe(FORK);
    expect(step('healthcheck-tests', 'Pull image from GHCR').if).toBe(NOT_FORK);
    expect(step('lights-integration-test', 'Load the images (fork)').if).toBe(FORK);
  });

  test('the jobs that push to GHCR do not run', () => {
    const pushing = Object.entries(jobs)
      .filter(([, { permissions }]) => permissions?.['packages'] === 'write')
      .map(([name]) => name)
      .filter((name) => name !== 'build-app-images');
    expect(pushing).toContain('push-built-images');
    for (const name of pushing) {
      const condition = jobs[name]!.if!.replace(/\s+/g, ' ');
      const forPullRequests = condition.includes("github.event_name == 'pull_request'");
      expect([name, !forPullRequests || condition.includes('head.repo.full_name == github.repository')]).toEqual([name, true]);
    }
  });
});
