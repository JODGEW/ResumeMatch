import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  AUTHORIZED_NEW_SCRIPTS,
  MIRRORED_SCRIPTS,
  REQUIRED_CHECKS,
  RELEASE_SCENARIOS,
  SCHEMA_VERSION,
  VERIFICATION_CONFIG,
  caseCounts,
  changedPaths,
  checkCaseOutcomes,
  checkPackageJson,
  checkReleaseEvidence,
  checkScope,
  checkSkips,
  checkTestFiles,
  commandStatus,
  compareBaseline,
  decideVerdict,
  diffFingerprints,
  digestOf,
  findAddedMarkers,
  matchesAllow,
  parsePlaywrightOutput,
  parsePorcelainZ,
  parseVitestReport,
  requiredEvidence,
  runProcess,
  storedResultProblems,
} from './gate.mjs'

const ROOT = '/repo'
const HEAD = 'a'.repeat(40)

// Built from parts so this file's own lines do not read as added markers to the gate's diff scan.
const dot = (word: string) => ['', word].join('.')
const SKIP = dot('skip')
const RUN_IF = dot('runIf')
const FAILS = dot('fails')
const FAIL = dot('fail')
const ESLINT_OFF = ['// eslint', 'disable-next-line'].join('-')
const TS_IGNORE = ['// @ts', 'ignore'].join('-')

const passedChecks = () => REQUIRED_CHECKS.map(id => ({ id, status: 'passed', exitCode: 0 }))

function manifest(scenarioId: string, overrides: Record<string, unknown> = {}) {
  const expectFailure = scenarioId === 'P1-06'
  return {
    scenarioId,
    sourceIdentity: { headCommit: HEAD, worktreeDirty: true, releaseGrade: false },
    executionStatus: 'completed',
    oracleStatus: expectFailure ? 'failed' : 'passed',
    expectedOracleStatus: expectFailure ? 'failed' : 'passed',
    expectationMet: true,
    failedOracle: expectFailure ? 'SAFETY_UNEXPECTED_EGRESS' : null,
    failures: expectFailure
      ? [{ kind: 'safety' }, { kind: 'safety' }, { kind: 'safety' }, { kind: 'oracle', oracleId: 'SAFETY_UNEXPECTED_EGRESS' }]
      : [],
    artifactsAccepted: true,
    evaluationIdentity: null,
    ...overrides,
  }
}

function evidence(mutate: (m: Record<string, unknown>) => Record<string, unknown> = m => m) {
  const bundles = RELEASE_SCENARIOS.map((id: string, i: number) => ({ dir: `.qa-artifacts/runs/${id.toLowerCase()}-${i}`, manifest: mutate(manifest(id)), error: null }))
  const reports = bundles.map(b => ({ file: `.qa-artifacts/validation-results/${path.basename(b.dir)}.json`, report: { valid: true, violations: [] }, error: null }))
  return { bundles, reports, head: HEAD, dirty: true }
}

describe('decideVerdict', () => {
  it('passes only when every required check passed and nothing is unresolved', () => {
    expect(decideVerdict({ fingerprintStable: true, checks: passedChecks(), issues: [] }).verdict).toBe('PASS')
  })

  it('fails when any required command failed', () => {
    const checks = passedChecks().map(c => c.id === 'build:tsc' ? { ...c, status: 'failed', exitCode: 2 } : c)
    const decision = decideVerdict({ fingerprintStable: true, checks, issues: [] })
    expect(decision.verdict).toBe('FAIL')
    expect(decision.reasons.join('\n')).toContain('check build:tsc failed')
  })

  it('fails on a timeout or spawn error, not only on a non-zero exit', () => {
    for (const status of ['timeout', 'error']) {
      const checks = passedChecks().map(c => c.id === 'e2e-full' ? { ...c, status, exitCode: null } : c)
      expect(decideVerdict({ fingerprintStable: true, checks, issues: [] }).verdict).toBe('FAIL')
    }
  })

  it('never treats an unexecuted check as passed', () => {
    const missing = passedChecks().filter(c => c.id !== 'release-evidence')
    const decision = decideVerdict({ fingerprintStable: true, checks: missing, issues: [] })
    expect(decision.verdict).toBe('FAIL')
    expect(decision.reasons).toContain('FAIL: required check release-evidence was not executed')
    const notRun = passedChecks().map(c => c.id === 'build:vite' ? { ...c, status: 'not_run' } : c)
    expect(decideVerdict({ fingerprintStable: true, checks: notRun, issues: [] }).verdict).toBe('FAIL')
    expect(decideVerdict({ fingerprintStable: true, checks: [], issues: [] }).verdict).toBe('FAIL')
  })

  it('returns STALE when the fingerprint moved during the run, even if everything passed', () => {
    expect(decideVerdict({ fingerprintStable: false, checks: passedChecks(), issues: [] }).verdict).toBe('STALE')
  })

  it('ranks FAIL above NEEDS_HUMAN, and NEEDS_HUMAN above PASS', () => {
    const human = { severity: 'NEEDS_HUMAN', code: 'X', message: 'x' }
    const fail = { severity: 'FAIL', code: 'Y', message: 'y' }
    expect(decideVerdict({ fingerprintStable: true, checks: passedChecks(), issues: [human] }).verdict).toBe('NEEDS_HUMAN')
    const both = decideVerdict({ fingerprintStable: true, checks: passedChecks(), issues: [human, fail] })
    expect(both.verdict).toBe('FAIL')
    expect(both.reasons).toEqual(['FAIL: Y: y', 'NEEDS_HUMAN: X: x'])
  })
})

describe('command status', () => {
  it('is passed only for exit 0 without signal, timeout or spawn error', () => {
    expect(commandStatus({ exitCode: 0, signal: null })).toBe('passed')
    expect(commandStatus({ exitCode: 1, signal: null })).toBe('failed')
    expect(commandStatus({ exitCode: null, signal: 'SIGTERM' })).toBe('failed')
    expect(commandStatus({ exitCode: 0, timedOut: true })).toBe('timeout')
    expect(commandStatus({ exitCode: null, error: 'port in use' })).toBe('error')
    expect(commandStatus({ notRun: true })).toBe('not_run')
  })
})

describe('report parsing', () => {
  it('reads a Vitest JSON report into repo-relative cases', () => {
    const parsed = parseVitestReport({
      startTime: 1,
      testResults: [{ name: '/repo/src/a.test.ts', status: 'passed', message: '', assertionResults: [{ fullName: ' a works', status: 'passed' }] }],
    }, ROOT)
    expect(parsed.files[0].file).toBe('src/a.test.ts')
    expect(parsed.files[0].cases[0].id).toBe('src/a.test.ts ::  a works')
  })

  it('rejects missing or malformed Vitest evidence', () => {
    expect(() => parseVitestReport(null, ROOT)).toThrow()
    expect(() => parseVitestReport({ testResults: [] }, ROOT)).toThrow()
    expect(() => parseVitestReport({ startTime: 1, testResults: [{ name: 'x' }] }, ROOT)).toThrow()
  })

  it('finds the Playwright JSON after the QA build log', () => {
    const report = {
      config: { rootDir: '/repo/tests/e2e' },
      suites: [{ title: 'a.e2e.ts', file: 'a.e2e.ts', specs: [], suites: [{ title: 'group', specs: [{ title: 'works', file: 'a.e2e.ts', tests: [{ projectName: 'chromium', status: 'expected', expectedStatus: 'passed', annotations: [] }] }] }] }],
      errors: [],
      stats: { startTime: '2026-12-05T00:00:00.000Z', expected: 1, unexpected: 0, skipped: 0, flaky: 0 },
    }
    const stdout = `> qa:test\nvite v5 building for production...\n✓ 1295 modules transformed.\n${JSON.stringify(report, null, 2)}\n`
    const parsed = parsePlaywrightOutput(stdout, ROOT)
    expect(parsed.files).toEqual(['tests/e2e/a.e2e.ts'])
    expect(parsed.cases[0].id).toBe('tests/e2e/a.e2e.ts :: group > works [chromium]')
  })

  it('rejects stdout with no report or a truncated one', () => {
    expect(() => parsePlaywrightOutput('vite build failed\n', ROOT)).toThrow('no Playwright JSON report')
    expect(() => parsePlaywrightOutput('build\n{\n  "config": {', ROOT)).toThrow()
    expect(() => parsePlaywrightOutput('{\n}', ROOT)).toThrow('not a Playwright JSON report')
  })

  it('parses renames in porcelain -z output and counts both sides as changed', () => {
    const status = parsePorcelainZ('R  new.test.ts\0old.test.ts\0 M package.json\0?? qa/tools/gate.mjs\0')
    expect(status).toEqual([
      { x: 'R', y: ' ', path: 'new.test.ts', orig: 'old.test.ts' },
      { x: ' ', y: 'M', path: 'package.json', orig: null },
      { x: '?', y: '?', path: 'qa/tools/gate.mjs', orig: null },
    ])
    expect(changedPaths(status)).toEqual(['new.test.ts', 'old.test.ts', 'package.json', 'qa/tools/gate.mjs'])
  })
})

describe('test scope', () => {
  it('fails when an expected test file was not executed', () => {
    const issues = checkTestFiles({ expectedVitest: ['src/a.test.ts', 'src/b.test.ts'], expectedPlaywright: [], executedVitest: ['src/a.test.ts'], executedPlaywright: [], deletedTestFiles: [] })
    expect(issues).toEqual([expect.objectContaining({ severity: 'FAIL', code: 'TEST_FILE_NOT_EXECUTED' })])
  })

  it('needs a human when a test file was deleted', () => {
    const issues = checkTestFiles({ expectedVitest: [], expectedPlaywright: [], executedVitest: [], executedPlaywright: [], deletedTestFiles: ['src/gone.test.ts'] })
    expect(issues).toEqual([expect.objectContaining({ severity: 'NEEDS_HUMAN', code: 'TEST_FILE_DELETED' })])
  })

  it('needs a human when a runner executed a file outside the fingerprint', () => {
    const issues = checkTestFiles({ expectedVitest: [], expectedPlaywright: [], executedVitest: ['eval/x.test.ts'], executedPlaywright: [], deletedTestFiles: [] })
    expect(issues[0].code).toBe('TEST_FILE_OUTSIDE_FINGERPRINT')
  })

  it('fails failed cases and flags flaky or expected-to-fail ones for a human', () => {
    const issues = checkCaseOutcomes({
      vitestFiles: [{ file: 'a.test.ts', status: 'failed', message: '', cases: [{ id: 'a', status: 'failed' }] }],
      playwright: { errors: [], cases: [
        { id: 'p1', status: 'unexpected', expectedStatus: 'passed' },
        { id: 'p2', status: 'flaky', expectedStatus: 'passed' },
        { id: 'p3', status: 'expected', expectedStatus: 'failed' },
      ] },
    })
    expect(issues.map((i: { code: string }) => i.code)).toEqual(['TEST_FILE_FAILED', 'TEST_CASE_FAILED', 'TEST_CASE_FAILED', 'TEST_CASE_FLAKY', 'TEST_EXPECTED_NON_PASS'])
  })

  it('accepts the corpus-absent resumeParser skips only when the corpus is absent', () => {
    const skipped = { id: 'x', file: 'src/utils/resumeParser.test.ts', name: ' parseResume — locked structure for case_01 snapshot: Pattern A structure', status: 'skipped' }
    expect(checkSkips({ vitestCases: [skipped], playwrightCases: [], corpusPresent: false }).issues).toEqual([])
    expect(checkSkips({ vitestCases: [skipped], playwrightCases: [], corpusPresent: true }).issues[0].code).toBe('SKIP_CONDITION_NOT_MET')
  })

  it('accepts the evaluation-runner skip only with its recorded reason', () => {
    const base = { id: 'e', file: 'tests/e2e/evalCase.e2e.ts', name: 'evaluation case', status: 'skipped' }
    const withReason = { ...base, annotations: [{ type: 'skip', description: 'runs only under the evaluation runner' }] }
    expect(checkSkips({ vitestCases: [], playwrightCases: [withReason], corpusPresent: true }).issues).toEqual([])
    expect(checkSkips({ vitestCases: [], playwrightCases: [{ ...base, annotations: [] }], corpusPresent: true }).issues[0].code).toBe('SKIP_NOT_ALLOWLISTED')
  })

  it('needs a human for any other skipped, pending or todo case', () => {
    const cases = ['skipped', 'pending', 'todo'].map(status => ({ id: status, file: 'src/a.test.ts', name: ' a', status }))
    const { issues } = checkSkips({ vitestCases: cases, playwrightCases: [], corpusPresent: false })
    expect(issues).toHaveLength(3)
    expect(issues.every((i: { severity: string }) => i.severity === 'NEEDS_HUMAN')).toBe(true)
  })
})

describe('change review markers', () => {
  const diff = (file: string, lines: string[]) => [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, ...lines].join('\n')

  it('finds skip markers on added lines of test files only', () => {
    const found = findAddedMarkers([
      diff('src/a.test.ts', [`-  it${SKIP}('old', () => {})`, `+  it${SKIP}('new', () => {})`, `+  describe${RUN_IF}(flag)('x', () => {})`, '+  it(\'fine\', () => {})']),
      diff('src/list.ts', [`+  const rest = items${SKIP}(1)`]),
    ].join('\n'))
    expect(found).toEqual([
      { kind: 'skip', file: 'src/a.test.ts', line: `it${SKIP}('new', () => {})` },
      { kind: 'skip', file: 'src/a.test.ts', line: `describe${RUN_IF}(flag)('x', () => {})` },
    ])
  })

  it('finds Vitest and Playwright expected-failure markers in any changed code file', () => {
    const found = findAddedMarkers([
      diff('src/utils/safeUrl.test.ts', [`+  it${FAILS}('rejects javascript: URLs', () => {`]),
      diff('tests/e2e/a.e2e.ts', [`+  test${FAIL}()`]),
      diff('tests/e2e/helpers.ts', [`+  export const known = test${FAIL}`]),
      diff('src/a.ts', ['+  const failures = run.failures', '+  if (result.failed) return']),
    ].join('\n'))
    expect(found.map((m: { kind: string, file: string }) => `${m.kind} ${m.file}`)).toEqual([
      'expected-failure src/utils/safeUrl.test.ts',
      'expected-failure tests/e2e/a.e2e.ts',
      'expected-failure tests/e2e/helpers.ts',
    ])
  })

  it('finds expected-failure modifiers written as bracket access or destructuring', () => {
    const q = (name: string, quote: string) => `+  it[${quote}${name}${quote}]('x', () => {})`
    const lines = [
      q('fai' + 'ls', "'"), q('fai' + 'ls', '"'), q('fai' + 'ls', '`'), q('fai' + 'l', "'"), `+  it?.[ "${'fai' + 'ls'}" ]('x', f)`,
      `+  const { ${'fails'} } = it`, `+  const { each, ${'fails'}: expectFail } = test`, `+  const { ${'fail'}: xfail } = test`,
    ]
    const found = findAddedMarkers(diff('src/a.test.ts', lines))
    expect(found).toHaveLength(8)
    expect(found.every((m: { kind: string }) => m.kind === 'expected-failure')).toBe(true)
  })

  it('finds a destructuring split over several added lines', () => {
    const found = findAddedMarkers(diff('src/a.test.ts', ['+  const {', '+    each,', `+    ${'fails'}: expectFail,`, '+  } = it']))
    expect(found).toEqual([{ kind: 'expected-failure', file: 'src/a.test.ts', line: `{ each, ${'fails'}: expectFail, } = it` }])
  })

  it('does not flag look-alike bracket access or destructuring', () => {
    const found = findAddedMarkers(diff('src/a.ts', [
      "+  const r = counts['failures']", "+  const { failed, passed } = result", "+  const f = rows['fail_count']", "+  const { failures } = run",
    ]))
    expect(found).toEqual([])
  })

  it('finds added lint and type-check suppressions', () => {
    const found = findAddedMarkers(diff('src/a.ts', [`+  ${ESLINT_OFF} no-explicit-any`, `+  ${TS_IGNORE}`, '+  const ok = 1']))
    expect(found.map((m: { kind: string }) => m.kind)).toEqual(['suppression', 'suppression'])
  })

  it('reads the gate source and its tests as marker-free', () => {
    const own = ['gate.mjs', 'gate.test.ts'].map(name => {
      const file = `qa/tools/${name}`
      return `+++ b/${file}\n${fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), name), 'utf8').split('\n').map(l => `+${l}`).join('\n')}`
    }).join('\n')
    expect(findAddedMarkers(own)).toEqual([])
  })
})

describe('verification commands', () => {
  const head = { name: 'app', scripts: { ...MIRRORED_SCRIPTS, dev: 'vite', 'test:watch': 'vitest' }, devDependencies: { eslint: '^9' } }

  it('accepts the authorized qa:gate entry and nothing else', () => {
    expect(checkPackageJson({ head, now: { ...head, scripts: { ...head.scripts, ...AUTHORIZED_NEW_SCRIPTS } } })).toEqual([])
    expect(checkPackageJson({ head, now: head })).toEqual([])
  })

  it('flags a mirrored script that would swallow a failure or skip a check', () => {
    const problems = checkPackageJson({ head, now: { ...head, scripts: { ...head.scripts, lint: 'eslint . || true', test: 'vitest run' } } })
    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('"lint"')
  })

  it('flags lifecycle hooks, other new scripts, removed or changed scripts and a different qa:gate', () => {
    const now = { ...head, scripts: { ...MIRRORED_SCRIPTS, pretest: 'exit 0', 'qa:gate': 'node qa/tools/gate.mjs --allow src/', 'test:watch': 'vitest --watch' } }
    expect(checkPackageJson({ head, now })).toEqual([
      'script "dev" removed: "vite"',
      'script "pretest" added: "exit 0"',
      'script "qa:gate" added: "node qa/tools/gate.mjs --allow src/"',
      'script "test:watch" changed: "vitest --watch"',
    ])
  })

  it('flags changes outside scripts and a HEAD whose scripts no longer mirror the gate', () => {
    expect(checkPackageJson({ head, now: { ...head, devDependencies: { eslint: '^8' } } })).toEqual(['package.json changed outside "scripts" (dependencies, config or other fields)'])
    const drifted = { ...head, scripts: { ...head.scripts, build: 'vite build' } }
    expect(checkPackageJson({ head: drifted, now: drifted })).toEqual(['script "build" is "vite build"; the gate runs "tsc -b && vite build"'])
  })

  it('treats the files that configure the tools as verification config', () => {
    for (const f of ['eslint.config.js', 'tsconfig.app.json', 'vite.config.ts', 'vitest.config.ts', 'playwright.config.ts', 'package-lock.json', 'qa/browser/qaCommand.mjs', 'qa/browser/processLock.mjs', 'qa/browser/vite.qa.config.ts', '.gitignore', 'src/.gitignore']) {
      expect(VERIFICATION_CONFIG.test(f), f).toBe(true)
    }
    for (const f of ['src/App.tsx', 'qa/browser/scenarios.ts', 'qa/tools/gate.mjs', 'docs/tsconfig.md']) expect(VERIFICATION_CONFIG.test(f), f).toBe(false)
  })
})

describe('case baseline', () => {
  const external = { 'eval/cases': 'absent', 'qa/investigation/heldout': 'h1', adapter: 'a1' }
  const candidate = { external, vitest: caseCounts([{ id: 'a' }, { id: 'b' }]), playwright: caseCounts([{ id: 'p' }]) }
  const signed = (c: typeof candidate) => ({ digest: 'file', value: { candidate: c, candidateDigest: digestOf(c), signoff: { candidateDigest: digestOf(c) } } })
  const codes = (r: { issues: { code: string }[] }) => r.issues.map(i => i.code)

  it('needs a human when the baseline is missing, unreadable or unsigned', () => {
    expect(codes(compareBaseline({ baseline: null, candidate }))).toEqual(['BASELINE_MISSING'])
    expect(codes(compareBaseline({ baseline: { error: 'Unexpected end of JSON input' }, candidate }))).toEqual(['BASELINE_UNREADABLE'])
    const phase2b = { value: { acceptedAt: 't', corpusKey: 'absent', vitest: candidate.vitest, playwright: candidate.playwright } }
    expect(codes(compareBaseline({ baseline: phase2b, candidate }))).toEqual(['BASELINE_NOT_SIGNED'])
  })

  it('detects a signed baseline edited after sign-off', () => {
    const edited = signed(candidate)
    edited.value.candidate = { ...candidate, vitest: { a: 1 } }
    expect(codes(compareBaseline({ baseline: edited, candidate }))).toEqual(['BASELINE_INTEGRITY'])
  })

  it('passes an unchanged case list and external state', () => {
    expect(compareBaseline({ baseline: signed(candidate), candidate }).issues).toEqual([])
  })

  it('lists added, removed and renamed cases exactly', () => {
    const now = { ...candidate, vitest: { a: 1, c: 1 } }
    const result = compareBaseline({ baseline: signed(candidate), candidate: now })
    expect(result.removed).toEqual(['vitest: b'])
    expect(result.added).toEqual(['vitest: c'])
    expect(codes(result)).toEqual(['CASES_REMOVED', 'CASES_ADDED'])
  })

  it('catches a case added after one sign-off and deleted after the next', () => {
    const withNew = { ...candidate, vitest: { ...candidate.vitest, n: 1 } }
    expect(codes(compareBaseline({ baseline: signed(candidate), candidate: withNew }))).toEqual(['CASES_ADDED'])
    expect(compareBaseline({ baseline: signed(withNew), candidate }).removed).toEqual(['vitest: n'])
  })

  it('compares duplicated names by count', () => {
    const twice = { ...candidate, vitest: { a: 2, b: 1 } }
    expect(compareBaseline({ baseline: signed(twice), candidate }).removed).toEqual(['vitest: a'])
  })

  it('needs a human when an external input differs from the signed state', () => {
    const result = compareBaseline({ baseline: signed(candidate), candidate: { ...candidate, external: { ...external, 'qa/investigation/heldout': 'h2' } } })
    expect(result.externalChanged).toEqual(['qa/investigation/heldout'])
    expect(codes(result)).toEqual(['EXTERNAL_INPUT_CHANGED'])
  })
})

describe('release evidence', () => {
  it('accepts six bound bundles and labels P1-06 as an expected failure', () => {
    const result = checkReleaseEvidence(evidence())
    expect(result.problems).toEqual([])
    expect(result.verdict).toBe('ACCEPTED')
    expect(result.scenarios.find((s: { scenarioId: string }) => s.scenarioId === 'P1-06').result).toBe('PASS (expected failure)')
  })

  it('rejects a P1-06 that failed for a different reason', () => {
    const result = checkReleaseEvidence(evidence(m => m.scenarioId === 'P1-06' ? { ...m, failedOracle: 'P1-02_UPLOAD_PAGE' } : m))
    expect(result.verdict).toBe('FAILED')
    expect(result.scenarios.find((s: { scenarioId: string }) => s.scenarioId === 'P1-06').result).toBe('FAIL')
  })

  it('does not let any other scenario claim an expected failure', () => {
    const result = checkReleaseEvidence(evidence(m => m.scenarioId === 'P1-02'
      ? { ...m, oracleStatus: 'failed', expectedOracleStatus: 'failed', failedOracle: 'P1-02_UPLOAD_PAGE' }
      : m))
    expect(result.verdict).toBe('FAILED')
    expect(result.scenarios.find((s: { scenarioId: string }) => s.scenarioId === 'P1-02').result).toBe('FAIL')
  })

  it('rejects missing bundles, unreadable manifests and rejected validation', () => {
    const five = evidence()
    five.bundles.pop(); five.reports.pop()
    expect(checkReleaseEvidence(five).verdict).toBe('FAILED')
    const unreadable = evidence()
    unreadable.bundles[0] = { ...unreadable.bundles[0], manifest: null as never, error: 'Unexpected end of JSON input' }
    expect(checkReleaseEvidence(unreadable).problems.join('\n')).toContain('no readable manifest.json')
    const rejected = evidence()
    rejected.reports[2] = { ...rejected.reports[2], report: { valid: false, violations: [{}] } as never }
    expect(checkReleaseEvidence(rejected).verdict).toBe('FAILED')
  })

  it('rejects evidence produced on another HEAD or tree state', () => {
    const otherHead = evidence(m => ({ ...m, sourceIdentity: { headCommit: 'b'.repeat(40), worktreeDirty: true } }))
    expect(checkReleaseEvidence(otherHead).verdict).toBe('FAILED')
    const clean = evidence(m => ({ ...m, sourceIdentity: { headCommit: HEAD, worktreeDirty: false } }))
    expect(checkReleaseEvidence(clean).verdict).toBe('FAILED')
  })
})

describe('scope', () => {
  it('has nothing to check on a clean tree', () => {
    expect(checkScope({ allow: [], changes: [] }).issues).toEqual([])
  })

  it('needs a human when the tree is dirty and no paths were declared', () => {
    const scope = checkScope({ allow: [], changes: ['package.json', 'src/main.tsx'] })
    expect(scope.issues.map((i: { code: string }) => i.code)).toEqual(['SCOPE_NOT_DECLARED'])
    expect(scope.outOfScope).toEqual(['package.json', 'src/main.tsx'])
  })

  it('counts every change against HEAD, with no exemption for earlier edits', () => {
    const scope = checkScope({ allow: ['qa/tools/', 'package.json'], changes: ['package.json', 'qa/tools/gate.mjs', 'src/main.tsx'] })
    expect(scope.outOfScope).toEqual(['src/main.tsx'])
    expect(scope.issues[0].code).toBe('SCOPE_VIOLATION')
    expect(checkScope({ allow: ['qa/tools/', 'package.json'], changes: ['package.json', 'qa/tools/gate.mjs'] }).issues).toEqual([])
  })

  it('matches exact files and directory prefixes only', () => {
    expect(matchesAllow('qa/tools/gate.mjs', ['qa/tools/'])).toBe(true)
    expect(matchesAllow('qa/toolsx/a', ['qa/tools/'])).toBe(false)
    expect(matchesAllow('package.json.bak', ['package.json'])).toBe(false)
  })
})

describe('stored result checks for --verify', () => {
  const commands = REQUIRED_CHECKS.filter(id => id !== 'release-evidence').map(id => ({ id, exitCode: 0, stdout: `g/${id}.out`, stderr: `g/${id}.err` }))
  const outputs = { vitestJson: 'g/vitest.json', releaseStdout: 'g/release-run.out', fullStdout: 'g/e2e-full.out', bundles: ['r/1'], reports: ['v/1.json'] }
  const stored = () => ({
    schemaVersion: SCHEMA_VERSION, runId: 'gate-x', startedAt: '2026-12-05T00:00:00.000Z', verdict: 'PASS',
    fingerprint: { atStart: { digest: 'd' }, atEnd: { digest: 'd' } }, commands, outputs, checks: passedChecks(), issues: [],
    evidence: requiredEvidence({ commands, outputs, candidateFile: 'g/candidate.json' }).map((p: string) => ({ path: p, sha256: 'h' })),
    tests: {}, releaseEvidence: { verdict: 'ACCEPTED' }, baseline: { fileDigest: 'b', candidateDigest: 'c', candidateFile: 'g/candidate.json' }, scope: { declared: [] },
  })

  it('accepts a complete record', () => {
    expect(storedResultProblems(stored())).toEqual([])
    expect(requiredEvidence({ commands, outputs, candidateFile: null })).toContain('r/1/manifest.json')
  })

  it('rejects emptied checks or evidence, and missing tests or release evidence', () => {
    expect(storedResultProblems({ ...stored(), checks: [] }).join('\n')).toContain('required check lint is missing')
    expect(storedResultProblems({ ...stored(), evidence: [] }).join('\n')).toContain('required evidence is not recorded: g/vitest.json')
    const noTests: Record<string, unknown> = stored()
    delete noTests.tests
    delete noTests.releaseEvidence
    expect(storedResultProblems(noTests)).toHaveLength(2)
  })

  it('rejects an unfinished placeholder and an older schema', () => {
    expect(storedResultProblems({ schemaVersion: SCHEMA_VERSION, runId: 'x', verdict: 'FAIL', fingerprint: null }).length).toBeGreaterThan(0)
    expect(storedResultProblems({ ...stored(), schemaVersion: 1 })).toEqual([`schemaVersion 1 is not ${SCHEMA_VERSION}`])
  })
})

describe('fingerprint diff', () => {
  const fp = { head: HEAD, indexDigest: 'i', worktreeDigest: 'w', external: { 'eval/cases': { digest: 'c' } } }

  it('names the changed file, HEAD and external input', () => {
    const changes = diffFingerprints(fp, { ...fp, head: 'b'.repeat(40), worktreeDigest: 'w2', external: { 'eval/cases': { digest: 'c2' } } }, { 'src/a.ts': 'x' }, { 'src/a.ts': 'y' })
    expect(changes).toEqual([`HEAD ${HEAD} -> ${'b'.repeat(40)}`, 'working-tree files changed: src/a.ts', 'external input eval/cases changed'])
  })

  it('reports nothing for identical fingerprints', () => {
    expect(diffFingerprints(fp, fp, {}, {})).toEqual([])
  })
})

describe('process cleanup', () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  const gone = async (pid: number) => {
    for (let i = 0; i < 40 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 50))
    return !alive(pid)
  }

  it('stops a timed-out command and its detached, SIGTERM-ignoring descendant, and nothing else', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-proc-'))
    const pidFile = path.join(dir, 'grandchild.pid')
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const script = [
      "const { spawn } = require('node:child_process')",
      "const g = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)\"], { detached: true, stdio: 'ignore' })",
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))`,
      'setInterval(() => {}, 1000)',
    ].join('\n')
    try {
      const result = await runProcess({ args: ['-e', script], stdoutPath: path.join(dir, 'out'), stderrPath: path.join(dir, 'err'), timeoutMs: 1500, graceMs: 500, env: process.env })
      expect(result.timedOut).toBe(true)
      const grandchild = Number(fs.readFileSync(pidFile, 'utf8'))
      expect(result.stop.killed).toEqual([grandchild])
      expect(await gone(grandchild)).toBe(true)
      expect(alive(bystander.pid as number)).toBe(true)
    } finally {
      bystander.kill()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 10_000)

  it('leaves a command that finishes in time alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-proc-'))
    try {
      const result = await runProcess({ args: ['-e', 'process.exit(3)'], stdoutPath: path.join(dir, 'out'), stderrPath: path.join(dir, 'err'), timeoutMs: 5000, env: process.env })
      expect(result).toEqual(expect.objectContaining({ exitCode: 3, timedOut: false, stop: null }))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
