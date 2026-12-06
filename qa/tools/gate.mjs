// Deterministic quality gate.
//
//   npm run qa:gate -- --allow <path> ...   run every check, write .qa-artifacts/gate-result.json
//                                           ("dir/" allows a prefix; needed whenever the tree differs from HEAD)
//   npm run qa:gate -- --verify             recompute the stored result's verdict from its evidence and the current tree
//   npm run qa:gate -- --accept-baseline    a person signs off the last run's candidate case baseline (interactive terminal)
//
// Exit codes: 0 PASS, 1 FAIL, 2 NEEDS_HUMAN, 3 STALE. Only PASS exits 0.
// The verdict comes from decideVerdict() over what the commands actually did. The tools run directly (the commands in
// MIRRORED_SCRIPTS), never through npm scripts, so a rewritten script cannot change what is checked. Everything
// written lives under the gitignored .qa-artifacts/, so the gate never fingerprints its own output.
// The digests below catch accidental or partial edits. They do not stop a program that can rewrite .qa-artifacts/
// and this file together.
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SCHEMA_VERSION = 2
export const EXIT = { PASS: 0, FAIL: 1, NEEDS_HUMAN: 2, STALE: 3 }

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const ARTIFACTS = path.join(ROOT, '.qa-artifacts')
const RESULT_PATH = path.join(ARTIFACTS, 'gate-result.json')
const VERIFY_PATH = path.join(ARTIFACTS, 'gate-verify.json')
const BASELINE_PATH = path.join(ARTIFACTS, 'gate-baseline.json')
const LOCK_DIR = path.join(ARTIFACTS, 'qa-command.lock')
const QA_PORT = 4173
const rel = abs => path.relative(ROOT, abs)

export const RELEASE_SPECS = ['tests/e2e/release-check.e2e.ts', 'tests/e2e/network-policy.e2e.ts']
export const RELEASE_SCENARIOS = ['P1-01', 'P1-02', 'P1-03', 'P1-04', 'P1-05', 'P1-06']

/** Every check the verdict requires. A check missing from the run is a FAIL, never a pass. */
export const REQUIRED_CHECKS = ['lint', 'test', 'build:tsc', 'build:vite', 'qa:typecheck', 'release-run', 'release-evidence', 'e2e-full']

/**
 * The package.json scripts the gate mirrors. It runs the same tools with the same arguments directly; a script that
 * no longer reads exactly like this (in HEAD or in the tree) needs a human, because CI and people still run the script.
 */
export const MIRRORED_SCRIPTS = {
  lint: 'eslint .',
  test: 'vitest run --allowOnly=false',
  build: 'tsc -b && vite build',
  'qa:typecheck': 'tsc -p tsconfig.qa.json',
  'qa:test': 'node qa/browser/qaCommand.mjs test',
}

/** The only scripts that may be added on top of HEAD's package.json without a human. */
export const AUTHORIZED_NEW_SCRIPTS = { 'qa:gate': 'node qa/tools/gate.mjs' }

/** Files that decide what the checks run or what the gate can see. Any change to them relative to HEAD needs a human. */
export const VERIFICATION_CONFIG = /^(?:eslint\.config\.[cm]?[jt]s|tsconfig[^/]*\.json|vite\.config\.[cm]?[jt]s|vitest\.(?:config|workspace)\.(?:[cm]?[jt]s|json)|playwright\.config\.[cm]?[jt]s|package-lock\.json|qa\/browser\/(?:vite\.qa\.config\.ts|qaCommand\.mjs|processLock\.mjs))$|(?:^|\/)\.gitignore$/

const TOOL = {
  eslint: 'node_modules/eslint/bin/eslint.js',
  vitest: 'node_modules/vitest/vitest.mjs',
  tsc: 'node_modules/typescript/bin/tsc',
  vite: 'node_modules/vite/bin/vite.js',
  qa: 'qa/browser/qaCommand.mjs',
}

/**
 * Skips the gate accepts without a human. Anything else skipped is NEEDS_HUMAN.
 * The resumeParser ones exist only when the gitignored eval/cases corpus is absent
 * (fresh clone, CI); with the corpus present the same cases must run.
 */
export const ALLOWED_SKIPS = [
  { runner: 'vitest', file: 'src/utils/resumeParser.test.ts', when: 'corpusAbsent',
    name: ' parseResume — real-resume corpus (eval/cases) eval/cases is gitignored and absent here — real-resume cases + case_01 snapshot did not run; the synthetic resumes still cover the invariants' },
  { runner: 'vitest', file: 'src/utils/resumeParser.test.ts', when: 'corpusAbsent',
    name: ' parseResume — locked structure for case_01 snapshot: Pattern A structure' },
  { runner: 'vitest', file: 'src/utils/resumeParser.test.ts', when: 'corpusAbsent',
    name: ' parseResume — locked structure for case_01 escaped \\n input is decoded' },
  { runner: 'vitest', file: 'src/utils/resumeParser.test.ts', when: 'corpusAbsent',
    name: ' parseResume — locked structure for case_01 quoted (DynamoDB CSV) wrapping is stripped' },
  { runner: 'playwright', file: 'tests/e2e/evalCase.e2e.ts', when: 'always',
    name: 'evaluation case', annotation: 'runs only under the evaluation runner' },
]

/** Added lines matching this in a test file need a human: they can narrow what runs. */
export const SKIP_MARKER = /\.(?:skip|todo|fixme|skipIf|runIf)\b/
/**
 * The Vitest `fails` and Playwright `fail` modifiers turn a failing assertion into a pass. Vitest's JSON report does
 * not say which cases used one, so an added marker in any changed code file needs a human.
 */
export const EXPECTED_FAILURE_MARKER = /[.]fails?\b|\[\s*(['"`])fails?\1\s*\]/
/** The same modifiers pulled out by destructuring (alias included); matched across the added lines of one file. */
export const EXPECTED_FAILURE_DESTRUCTURE = /\{[^{}]*\bfails?\b[^{}]*\}\s*=\s*[\w$.]+/
/** Added lint or type-check suppressions in any changed code file need a human. */
export const SUPPRESSION_MARKER = /eslint-[d]isable|\/\*\s*eslint\s|@ts-(?:ignore|nocheck|expect-error)/
const MARKER_CODES = { skip: 'SKIP_MARKER_ADDED', 'expected-failure': 'EXPECTED_FAILURE_MARKER_ADDED', suppression: 'CHECK_SUPPRESSION_ADDED' }

/** Baseline problems a person can resolve by signing off a new baseline. Nothing else can be signed away. */
export const BASELINE_CODES = ['BASELINE_MISSING', 'BASELINE_UNREADABLE', 'BASELINE_NOT_SIGNED', 'BASELINE_INTEGRITY', 'EXTERNAL_INPUT_CHANGED', 'CASES_REMOVED', 'CASES_ADDED']

/** Environment variables forwarded by the QA launcher or read by tests; QA_EVAL_* are removed for the gate's children. */
const RECORDED_ENV = ['CI', 'RESUMEMATCH_QA_ADAPTER_PATH', 'RESUMEMATCH_BACKEND_REPO', 'QA_EVAL_CASE', 'QA_EVAL_RESULT', 'QA_EVAL_WORKTREE_LABEL', 'QA_EVAL_HELD_OUT', 'QA_EVAL_HELDOUT_ROOT']
const REMOVED_ENV = RECORDED_ENV.filter(name => name.startsWith('QA_EVAL_'))

const sha256 = data => createHash('sha256').update(data).digest('hex')
export const digestOf = value => sha256(JSON.stringify(value))
const human = (code, message) => ({ severity: 'NEEDS_HUMAN', code, message })
const listed = (items, n = 10) => `${items.slice(0, n).join('; ')}${items.length > n ? `; ... (${items.length - n} more)` : ''}`

// ---------------------------------------------------------------------------
// Pure logic (unit-tested in gate.test.ts)
// ---------------------------------------------------------------------------

export function isVitestFile(file) {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) && !/(?:^|\/)(?:node_modules|dist|cypress)\//.test(file)
}

export function isPlaywrightFile(file) {
  return file.startsWith('tests/e2e/') && file.endsWith('.e2e.ts')
}

/** Parse `git status --porcelain=v1 -z` into entries; renames and copies carry their source in `orig`. */
export function parsePorcelainZ(text) {
  const parts = text.split('\0').filter(Boolean)
  const entries = []
  for (let i = 0; i < parts.length; i++) {
    const x = parts[i][0], y = parts[i][1], file = parts[i].slice(3)
    const entry = { x, y, path: file, orig: null }
    if (x === 'R' || x === 'C') entry.orig = parts[++i]
    entries.push(entry)
  }
  return entries
}

/** Every path that differs from HEAD (staged, unstaged or untracked), renames counted on both sides. */
export function changedPaths(status) {
  return [...new Set(status.flatMap(e => e.orig ? [e.path, e.orig] : [e.path]))].sort()
}

/** Vitest JSON report -> files and cases. Throws when the shape is not a Vitest report. */
export function parseVitestReport(report, root) {
  if (!report || !Array.isArray(report.testResults) || typeof report.startTime !== 'number') throw new Error('not a Vitest JSON report')
  return {
    startTime: report.startTime,
    files: report.testResults.map(file => {
      if (typeof file.name !== 'string' || !Array.isArray(file.assertionResults)) throw new Error('malformed Vitest file entry')
      const relFile = path.relative(root, file.name)
      return {
        file: relFile, status: file.status, message: file.message ?? '',
        cases: file.assertionResults.map(a => ({ id: `${relFile} :: ${a.fullName}`, file: relFile, name: a.fullName, status: a.status })),
      }
    }),
  }
}

/** Playwright `--reporter=json` stdout (after the QA build log) -> files and cases. Throws when no report parses. */
export function parsePlaywrightOutput(stdout, root) {
  const start = stdout.search(/^\{$/m)
  if (start === -1) throw new Error('no Playwright JSON report in stdout')
  const report = JSON.parse(stdout.slice(start))
  if (!report || !Array.isArray(report.suites) || !report.stats || !Array.isArray(report.errors) || !report.config?.rootDir) throw new Error('not a Playwright JSON report')
  const cases = []
  const files = new Set()
  const walk = (suite, titles) => {
    for (const spec of suite.specs ?? []) {
      const file = path.relative(root, path.join(report.config.rootDir, spec.file))
      files.add(file)
      const name = [...titles, spec.title].join(' > ')
      for (const test of spec.tests) {
        cases.push({
          id: `${file} :: ${name} [${test.projectName}]`, file, name, project: test.projectName,
          status: test.status, expectedStatus: test.expectedStatus,
          annotations: (test.annotations ?? []).map(a => ({ type: a.type, description: a.description ?? '' })),
        })
      }
    }
    for (const child of suite.suites ?? []) walk(child, [...titles, child.title])
  }
  for (const suite of report.suites) {
    files.add(path.relative(root, path.join(report.config.rootDir, suite.file)))
    walk(suite, [])
  }
  return { startTime: Date.parse(report.stats.startTime), stats: report.stats, errors: report.errors, files: [...files].sort(), cases }
}

export const isSkipStatus = (runner, c) => runner === 'vitest'
  ? ['skipped', 'pending', 'todo'].includes(c.status)
  : c.status === 'skipped'

/** Every skipped case is either allowlisted with its condition met, or NEEDS_HUMAN. */
export function checkSkips({ vitestCases, playwrightCases, corpusPresent }) {
  const issues = []
  const skips = []
  const judge = (runner, c) => {
    const rule = ALLOWED_SKIPS.find(r => r.runner === runner && r.file === c.file && r.name === c.name
      && (r.annotation === undefined || c.annotations?.some(a => a.type === 'skip' && a.description === r.annotation)))
    const conditionMet = rule && (rule.when === 'always' || (rule.when === 'corpusAbsent' && !corpusPresent))
    skips.push({ runner, id: c.id, status: c.status, allowed: Boolean(conditionMet), rule: rule ? rule.when : null })
    if (!rule) issues.push(human('SKIP_NOT_ALLOWLISTED', `${runner} case skipped and not on the allowlist: ${c.id}`))
    else if (!conditionMet) issues.push(human('SKIP_CONDITION_NOT_MET', `${runner} case skipped although its allowed condition (${rule.when}) does not hold: ${c.id}`))
  }
  for (const c of vitestCases) if (isSkipStatus('vitest', c)) judge('vitest', c)
  for (const c of playwrightCases) if (isSkipStatus('playwright', c)) judge('playwright', c)
  return { skips, issues }
}

/** Expected test files (from the fingerprinted file list) against what each runner actually executed. */
export function checkTestFiles({ expectedVitest, expectedPlaywright, executedVitest, executedPlaywright, deletedTestFiles }) {
  const issues = []
  for (const f of expectedVitest) if (!executedVitest.includes(f)) issues.push({ severity: 'FAIL', code: 'TEST_FILE_NOT_EXECUTED', message: `Vitest did not execute ${f}` })
  for (const f of expectedPlaywright) if (!executedPlaywright.includes(f)) issues.push({ severity: 'FAIL', code: 'TEST_FILE_NOT_EXECUTED', message: `Playwright did not execute ${f}` })
  for (const f of executedVitest) if (!expectedVitest.includes(f)) issues.push(human('TEST_FILE_OUTSIDE_FINGERPRINT', `Vitest executed ${f}, which is not in the fingerprinted file set`))
  for (const f of executedPlaywright) if (!expectedPlaywright.includes(f)) issues.push(human('TEST_FILE_OUTSIDE_FINGERPRINT', `Playwright executed ${f}, which is not in the fingerprinted file set`))
  for (const f of deletedTestFiles) issues.push(human('TEST_FILE_DELETED', `test file deleted or renamed away: ${f}`))
  return issues
}

/** Per-case outcome problems: failures are FAIL, unusual outcomes NEEDS_HUMAN. Skips are judged by checkSkips. */
export function checkCaseOutcomes({ vitestFiles, playwright }) {
  const issues = []
  for (const f of vitestFiles) {
    if (f.status !== 'passed') issues.push({ severity: 'FAIL', code: 'TEST_FILE_FAILED', message: `Vitest file ${f.file} status ${f.status}${f.message ? `: ${f.message.slice(0, 200)}` : ''}` })
    for (const c of f.cases) if (c.status === 'failed') issues.push({ severity: 'FAIL', code: 'TEST_CASE_FAILED', message: `Vitest case failed: ${c.id}` })
      else if (c.status !== 'passed' && !isSkipStatus('vitest', c)) issues.push({ severity: 'FAIL', code: 'TEST_CASE_UNKNOWN_STATUS', message: `Vitest case status ${c.status}: ${c.id}` })
  }
  if (playwright) {
    if (playwright.errors.length) issues.push({ severity: 'FAIL', code: 'PLAYWRIGHT_ERRORS', message: `Playwright reported ${playwright.errors.length} top-level error(s)` })
    for (const c of playwright.cases) {
      if (c.status === 'unexpected') issues.push({ severity: 'FAIL', code: 'TEST_CASE_FAILED', message: `Playwright case failed: ${c.id}` })
      else if (c.status === 'flaky') issues.push(human('TEST_CASE_FLAKY', `Playwright case flaky: ${c.id}`))
      else if (c.status === 'expected' && c.expectedStatus !== 'passed') issues.push(human('TEST_EXPECTED_NON_PASS', `Playwright case expected to ${c.expectedStatus}: ${c.id}`))
      else if (!['expected', 'skipped'].includes(c.status)) issues.push({ severity: 'FAIL', code: 'TEST_CASE_UNKNOWN_STATUS', message: `Playwright case status ${c.status}: ${c.id}` })
    }
  }
  return issues
}

/**
 * Markers on added lines of a unified diff: skip markers in test files, expected-failure markers and lint or
 * type-check suppressions in any code file.
 */
export function findAddedMarkers(diff) {
  const found = []
  const addedByFile = new Map()
  let file = null
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, ''); continue }
    if (!line.startsWith('+') || !file) continue
    const text = line.slice(1)
    addedByFile.set(file, [...(addedByFile.get(file) ?? []), text])
    if ((isVitestFile(file) || isPlaywrightFile(file)) && SKIP_MARKER.test(text)) found.push({ kind: 'skip', file, line: text.trim() })
    if (EXPECTED_FAILURE_MARKER.test(text)) found.push({ kind: 'expected-failure', file, line: text.trim() })
    if (SUPPRESSION_MARKER.test(text)) found.push({ kind: 'suppression', file, line: text.trim() })
  }
  for (const [f, lines] of addedByFile) {
    for (const m of lines.join('\n').matchAll(new RegExp(EXPECTED_FAILURE_DESTRUCTURE, 'g'))) found.push({ kind: 'expected-failure', file: f, line: m[0].replace(/\s+/g, ' ') })
  }
  return found
}

/**
 * package.json in HEAD against the tree. Mirrored scripts must read exactly as the gate runs them; other scripts may
 * not change or disappear; only AUTHORIZED_NEW_SCRIPTS may be added; anything outside "scripts" must be unchanged.
 */
export function checkPackageJson({ head, now }) {
  if (head?.error || now?.error) return [`package.json unreadable: ${head?.error ?? now?.error}`]
  const before = head.scripts ?? {}
  const after = now.scripts ?? {}
  const problems = []
  for (const [name, command] of Object.entries(MIRRORED_SCRIPTS)) {
    if (after[name] !== command) problems.push(`script "${name}" is ${JSON.stringify(after[name] ?? null)}; the gate runs ${JSON.stringify(command)}`)
  }
  for (const name of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    if (name in MIRRORED_SCRIPTS || before[name] === after[name]) continue
    if (!(name in before) && AUTHORIZED_NEW_SCRIPTS[name] === after[name]) continue
    problems.push(`script "${name}" ${!(name in after) ? 'removed' : name in before ? 'changed' : 'added'}: ${JSON.stringify(after[name] ?? before[name])}`)
  }
  const rest = pkg => JSON.stringify({ ...pkg, scripts: undefined })
  if (rest(head) !== rest(now)) problems.push('package.json changed outside "scripts" (dependencies, config or other fields)')
  return problems
}

/** Count case ids, so duplicated names still compare by multiplicity. */
export function caseCounts(cases) {
  const counts = {}
  for (const c of cases) counts[c.id] = (counts[c.id] ?? 0) + 1
  return counts
}

/**
 * The run's candidate against the signed baseline (`baseline` is { value } | { error } | null).
 * Every difference needs a human: a missing, unsigned or altered baseline, changed external inputs, added or removed cases.
 */
export function compareBaseline({ baseline, candidate }) {
  const none = { removed: [], added: [], externalChanged: [] }
  if (!baseline) return { ...none, state: 'missing', issues: [human('BASELINE_MISSING', 'no signed test-case baseline; a person reviews the candidate and runs --accept-baseline in a terminal')] }
  if (baseline.error) return { ...none, state: 'unreadable', issues: [human('BASELINE_UNREADABLE', `baseline unreadable: ${baseline.error}`)] }
  const signed = baseline.value
  if (!signed?.candidate || !signed.signoff) return { ...none, state: 'unsigned', issues: [human('BASELINE_NOT_SIGNED', 'the baseline has no sign-off record (written by an earlier gate version or by hand), so it is only an unsigned candidate')] }
  if (digestOf(signed.candidate) !== signed.candidateDigest || signed.signoff.candidateDigest !== signed.candidateDigest) {
    return { ...none, state: 'corrupt', issues: [human('BASELINE_INTEGRITY', 'the baseline content does not match the digest recorded at sign-off')] }
  }
  if (!candidate) return { ...none, state: 'signed', issues: [] }
  const issues = []
  const was = signed.candidate.external ?? {}
  const externalChanged = [...new Set([...Object.keys(was), ...Object.keys(candidate.external)])].filter(k => was[k] !== candidate.external[k]).sort()
  if (externalChanged.length) issues.push(human('EXTERNAL_INPUT_CHANGED', `external test inputs differ from the signed baseline: ${externalChanged.join(', ')}`))
  const removed = []
  const added = []
  for (const runner of ['vitest', 'playwright']) {
    const before = signed.candidate[runner] ?? {}
    const now = candidate[runner]
    for (const [id, n] of Object.entries(before)) if ((now[id] ?? 0) < n) removed.push(`${runner}: ${id}`)
    for (const [id, n] of Object.entries(now)) if ((before[id] ?? 0) < n) added.push(`${runner}: ${id}`)
  }
  if (removed.length) issues.push(human('CASES_REMOVED', `${removed.length} signed case(s) did not run (a rename shows as removed + added): ${listed(removed)}`))
  if (added.length) issues.push(human('CASES_ADDED', `${added.length} case(s) not in the signed baseline: ${listed(added)}`))
  return { state: 'signed', removed, added, externalChanged, issues }
}

/**
 * Release evidence produced by this run's release invocation (bundles and validation reports newer than its marker).
 * Same acceptance rules as the release-check skill's step 4, plus binding to this run's HEAD and dirty state.
 */
export function checkReleaseEvidence({ bundles, reports, head, dirty }) {
  const problems = []
  const scenarios = []
  if (bundles.length !== 6) problems.push(`expected 6 run directories newer than marker, found ${bundles.length}`)
  if (reports.length !== 6) problems.push(`expected 6 validation reports newer than marker, found ${reports.length}`)
  const found = bundles.filter(b => b.manifest).map(b => b.manifest.scenarioId).sort()
  if (found.join(',') !== RELEASE_SCENARIOS.join(',')) problems.push(`scenario set is [${found.join(', ')}], expected one each of ${RELEASE_SCENARIOS.join(', ')}`)
  const runNames = bundles.map(b => path.basename(b.dir))
  for (const r of reports) {
    if (!r.report) { problems.push(`validation report unreadable: ${r.file}: ${r.error}`); continue }
    if (r.report.valid !== true || (r.report.violations ?? []).length) problems.push(`validation rejected ${r.file}: ${(r.report.violations ?? []).length} violation(s)`)
    if (!runNames.includes(path.basename(r.file, '.json'))) problems.push(`validation report without a bundle: ${r.file}`)
  }
  for (const b of bundles) {
    if (!b.manifest) { problems.push(`no readable manifest.json in ${b.dir}: ${b.error}`); continue }
    const m = b.manifest
    const where = `${m.scenarioId} (${b.dir})`
    if (!reports.some(r => path.basename(r.file, '.json') === path.basename(b.dir))) problems.push(`no validation report for ${where}`)
    if (m.evaluationIdentity !== null) problems.push(`evaluation bundle, not a release run: ${where}`)
    if (m.executionStatus !== 'completed') problems.push(`executionStatus ${m.executionStatus}: ${where}`)
    if (m.artifactsAccepted !== true) problems.push(`artifacts not accepted: ${where}`)
    if (m.sourceIdentity?.headCommit !== head) problems.push(`bundle HEAD ${m.sourceIdentity?.headCommit} is not this run's HEAD ${head}: ${where}`)
    if (m.sourceIdentity?.worktreeDirty !== dirty) problems.push(`bundle worktreeDirty ${m.sourceIdentity?.worktreeDirty} does not match this run (${dirty}): ${where}`)
    // P1-06 is the only scenario whose oracle is meant to fail, and only with the
    // egress oracle after exactly three blocked probes. Any other failure stays a failure.
    const expectFailure = m.scenarioId === 'P1-06'
    let ok = m.expectationMet === true
    if (expectFailure) {
      const safety = (m.failures ?? []).filter(f => f.kind === 'safety').length
      if (m.expectedOracleStatus !== 'failed' || m.oracleStatus !== 'failed' || m.failedOracle !== 'SAFETY_UNEXPECTED_EGRESS' || safety !== 3) {
        ok = false
        problems.push(`P1-06 is not the expected egress failure (expected=${m.expectedOracleStatus} oracle=${m.oracleStatus} failedOracle=${m.failedOracle} safetyFailures=${safety})`)
      }
    } else if (m.expectedOracleStatus !== 'passed' || m.oracleStatus !== 'passed' || m.failedOracle !== null) {
      ok = false
      problems.push(`${where} did not pass its oracle (expected=${m.expectedOracleStatus} oracle=${m.oracleStatus} failedOracle=${m.failedOracle})`)
    }
    if (m.expectationMet !== true) problems.push(`expectation not met: ${where}`)
    scenarios.push({ scenarioId: m.scenarioId, result: !ok ? 'FAIL' : expectFailure ? 'PASS (expected failure)' : 'PASS', manifest: path.join(b.dir, 'manifest.json'), releaseGrade: m.sourceIdentity?.releaseGrade === true })
  }
  for (const id of RELEASE_SCENARIOS) if (!found.includes(id)) scenarios.push({ scenarioId: id, result: 'NOT RUN', manifest: null, releaseGrade: false })
  return { verdict: problems.length ? 'FAILED' : 'ACCEPTED', problems, scenarios }
}

/** Does `file` fall under one of the declared allowed paths ("dir/" entries are prefixes)? */
export function matchesAllow(file, allow) {
  return allow.some(a => a.endsWith('/') ? file.startsWith(a) : file === a)
}

/**
 * Every path that differs from HEAD belongs to this task; nothing is exempt. A dirty tree with no declared paths, or a
 * change outside them, needs a human. The declared paths come from the command line: they are not proof of authorization.
 */
export function checkScope({ allow, changes }) {
  const base = { declared: allow, changes, note: 'Allowed paths come from the command line. They record what was declared for this task, not that a person authorized it.' }
  if (!changes.length) return { ...base, outOfScope: [], issues: [] }
  if (!allow.length) return { ...base, outOfScope: changes, issues: [human('SCOPE_NOT_DECLARED', `the tree differs from HEAD in ${changes.length} path(s) and no --allow paths were declared: ${listed(changes)}`)] }
  const outOfScope = changes.filter(f => !matchesAllow(f, allow))
  return { ...base, outOfScope, issues: outOfScope.length ? [human('SCOPE_VIOLATION', `changed outside the allowed paths: ${listed(outOfScope, 20)}`)] : [] }
}

/** A command record's status, from its exit code, signal, timeout and spawn error only. */
export function commandStatus(c) {
  if (c.notRun) return 'not_run'
  if (c.timedOut) return 'timeout'
  if (c.error) return 'error'
  return c.exitCode === 0 && !c.signal ? 'passed' : 'failed'
}

/**
 * The verdict, from nothing but recorded facts. Precedence: STALE, FAIL, NEEDS_HUMAN, PASS.
 * A required check that is absent or not 'passed' is a FAIL: unexecuted is never passed.
 */
export function decideVerdict({ fingerprintStable, checks, issues }) {
  const reasons = []
  if (!fingerprintStable) return { verdict: 'STALE', reasons: ['working-tree fingerprint changed while the gate was running'] }
  for (const id of REQUIRED_CHECKS) {
    const check = checks.find(c => c.id === id)
    if (!check) reasons.push(`FAIL: required check ${id} was not executed`)
    else if (check.status !== 'passed') reasons.push(`FAIL: check ${id} ${check.status}${check.error ? `: ${check.error}` : ''}`)
  }
  for (const issue of issues.filter(i => i.severity === 'FAIL')) reasons.push(`FAIL: ${issue.code}: ${issue.message}`)
  // NEEDS_HUMAN reasons are listed under a FAIL too, so fixing the failure does not hide them.
  const humanReasons = issues.filter(i => i.severity === 'NEEDS_HUMAN').map(issue => `NEEDS_HUMAN: ${issue.code}: ${issue.message}`)
  if (reasons.length) return { verdict: 'FAIL', reasons: [...reasons, ...humanReasons] }
  if (humanReasons.length) return { verdict: 'NEEDS_HUMAN', reasons: humanReasons }
  return { verdict: 'PASS', reasons: ['all required checks passed and no unresolved anomalies'] }
}

/** Evidence files a finished result must list with their sha256: every command log, the reports, the release bundles. */
export function requiredEvidence({ commands, outputs, candidateFile }) {
  return [...new Set([
    ...commands.filter(c => !c.notRun).flatMap(c => [c.stdout, c.stderr]),
    outputs.vitestJson,
    ...outputs.bundles.map(dir => path.join(dir, 'manifest.json')),
    ...outputs.reports,
    candidateFile,
  ])].filter(Boolean)
}

/** Shape problems of a stored result: anything that makes it unusable before the evidence is even read. */
export function storedResultProblems(r) {
  if (r?.schemaVersion !== SCHEMA_VERSION) return [`schemaVersion ${r?.schemaVersion} is not ${SCHEMA_VERSION}`]
  const fields = [
    ['verdict', r.verdict in EXIT], ['runId', typeof r.runId === 'string'], ['startedAt', Number.isFinite(Date.parse(r.startedAt))],
    ['fingerprint.atStart', Boolean(r.fingerprint?.atStart?.digest)], ['fingerprint.atEnd', Boolean(r.fingerprint?.atEnd?.digest)],
    ['commands', Array.isArray(r.commands)], ['outputs', Array.isArray(r.outputs?.bundles) && Array.isArray(r.outputs?.reports)],
    ['checks', Array.isArray(r.checks)], ['issues', Array.isArray(r.issues)], ['evidence', Array.isArray(r.evidence)],
    ['tests', Boolean(r.tests) && typeof r.tests === 'object'], ['releaseEvidence', typeof r.releaseEvidence?.verdict === 'string'],
    ['baseline', Boolean(r.baseline) && 'fileDigest' in r.baseline && 'candidateDigest' in r.baseline], ['scope', Array.isArray(r.scope?.declared)],
  ]
  const problems = fields.filter(([, ok]) => !ok).map(([name]) => `stored result has no valid ${name} (the run did not finish, or the record was altered)`)
  if (problems.length) return problems
  for (const id of REQUIRED_CHECKS) if (!r.checks.some(c => c.id === id)) problems.push(`required check ${id} is missing from the stored checks`)
  for (const id of REQUIRED_CHECKS.filter(id => id !== 'release-evidence')) if (!r.commands.some(c => c.id === id)) problems.push(`command record for ${id} is missing`)
  const recorded = new Set(r.evidence.map(e => e.path))
  for (const p of requiredEvidence({ commands: r.commands, outputs: r.outputs, candidateFile: r.baseline.candidateFile })) if (!recorded.has(p)) problems.push(`required evidence is not recorded: ${p}`)
  return problems
}

/** Compare two fingerprints component by component, naming what moved. */
export function diffFingerprints(a, b, filesA, filesB) {
  const changes = []
  if (a.head !== b.head) changes.push(`HEAD ${a.head} -> ${b.head}`)
  if (a.indexDigest !== b.indexDigest) changes.push('staged index changed')
  if (a.worktreeDigest !== b.worktreeDigest) {
    const names = new Set([...Object.keys(filesA ?? {}), ...Object.keys(filesB ?? {})])
    const moved = [...names].filter(n => (filesA ?? {})[n] !== (filesB ?? {})[n]).sort()
    changes.push(`working-tree files changed: ${moved.length ? moved.slice(0, 20).join(', ') : '(per-file list unavailable)'}`)
  }
  for (const key of new Set([...Object.keys(a.external), ...Object.keys(b.external)])) {
    if (JSON.stringify(a.external[key]) !== JSON.stringify(b.external[key])) changes.push(`external input ${key} changed`)
  }
  return changes
}

// ---------------------------------------------------------------------------
// Processes: each command runs in its own process group; only its own tree is ever signalled
// ---------------------------------------------------------------------------

let active = null
let interrupted = false
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const isAlive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

function psRows() {
  try {
    return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n')
      .map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
      .map(m => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] }))
  } catch { return [] }
}

/**
 * Stop `rootPid` and every process descending from it at this moment, and nothing else. The tree is read once, before
 * any signal, so processes the launcher put in their own group (Playwright's web server, the browser) are still
 * attributable to this run. A group is signalled only when its leader is in the tree; SIGKILL after the grace period
 * goes only to a pid that still runs the command recorded for it.
 */
export async function stopProcessTree(rootPid, graceMs) {
  const rows = psRows()
  const ownGroup = rows.find(r => r.pid === process.pid)?.pgid
  const tree = rows.filter(r => r.pid === rootPid)
  for (let i = 0; i < tree.length; i++) tree.push(...rows.filter(r => r.ppid === tree[i].pid))
  const pids = new Set(tree.map(p => p.pid))
  const signal = (target, name) => { try { process.kill(target, name) } catch { /* already gone */ } }
  for (const group of new Set(tree.map(p => p.pgid))) if (group !== ownGroup && pids.has(group)) signal(-group, 'SIGTERM')
  for (const p of tree) if (p.pgid === ownGroup || !pids.has(p.pgid)) signal(p.pid, 'SIGTERM')
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline && tree.some(p => isAlive(p.pid))) await sleep(100)
  const now = psRows()
  const killed = tree.filter(p => now.some(r => r.pid === p.pid && r.command === p.command))
  for (const p of killed) signal(p.pid, 'SIGKILL')
  return { stopped: tree.map(p => `${p.pid} ${p.command.slice(0, 160)}`), killed: killed.map(p => p.pid) }
}

/** Run `node <args>` in its own process group with output to files. On timeout its whole tree is stopped. Never throws. */
export function runProcess({ args, stdoutPath, stderrPath, timeoutMs, graceMs = 10_000, env }) {
  return new Promise(resolve => {
    const out = fs.openSync(stdoutPath, 'w')
    const err = fs.openSync(stderrPath, 'w')
    const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', out, err], detached: true })
    fs.closeSync(out); fs.closeSync(err)
    active = { pid: child.pid, graceMs }
    let stopping = null
    let done = false
    const timer = setTimeout(() => { stopping = stopProcessTree(child.pid, graceMs) }, timeoutMs)
    const finish = async record => {
      if (done) return
      done = true
      clearTimeout(timer)
      const stop = stopping ? await stopping : null
      active = null
      // After SIGINT/SIGTERM the signal handler owns the exit; the run must not go on to its next command.
      if (!interrupted) resolve({ ...record, pid: child.pid ?? null, timedOut: Boolean(stopping), stop })
    }
    child.once('error', error => { void finish({ exitCode: null, signal: null, error: error.message }) })
    child.once('exit', (exitCode, signal) => { void finish({ exitCode, signal, error: null }) })
  })
}

function portInUse(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
    socket.setTimeout(2000, () => { socket.destroy(); resolve(true) })
  })
}

/** Why a QA launcher cannot start now, or null. Nothing here stops a process or removes a lock. */
async function qaBlocked() {
  if (fs.existsSync(LOCK_DIR)) return `QA lock ${rel(LOCK_DIR)} exists and this gate run did not create it, so it is left alone. Read owner.json in it; if that pid is not running and no QA run of yours is active, remove the directory by hand.`
  if (await portInUse(QA_PORT)) return `127.0.0.1:${QA_PORT} is already in use and the gate does not stop processes it did not start. Inspect with: lsof -nP -iTCP:${QA_PORT} -sTCP:LISTEN — stop them yourself only if they are leftovers of your own QA run.`
  return null
}

/** After a QA launcher this run started has exited: remove the QA lock only if that launcher still owns it. */
function releaseOwnStaleLock(launcherPid) {
  let owner
  try {
    const stat = fs.lstatSync(LOCK_DIR)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return 'QA lock path is not a plain directory; left in place'
    owner = JSON.parse(fs.readFileSync(path.join(LOCK_DIR, 'owner.json'), 'utf8'))
  } catch { return fs.existsSync(LOCK_DIR) ? 'QA lock unreadable; left in place' : null }
  if (owner?.pid !== launcherPid) return `QA lock owned by pid ${owner?.pid}, not by this run's launcher; left in place`
  if (isAlive(launcherPid)) return `QA lock owner ${launcherPid} (this run's launcher) is still running; left in place`
  fs.rmSync(LOCK_DIR, { recursive: true })
  log(`removed the stale QA lock left by this run's launcher (pid ${launcherPid})`)
  return `removed stale QA lock of this run's launcher pid ${launcherPid}`
}

async function onSignal(signal, code) {
  if (interrupted) return
  interrupted = true
  const current = active
  log(`${signal}: stopping the processes this run started; the stored result stays the unfinished-run FAIL`)
  if (current) {
    const stop = await stopProcessTree(current.pid, current.graceMs)
    log(`stopped ${stop.stopped.length} process(es) of this run${stop.killed.length ? `; SIGKILL ${stop.killed.join(' ')}` : ''}`)
    const lock = releaseOwnStaleLock(current.pid)
    if (lock) log(lock)
  }
  process.exit(code)
}

// ---------------------------------------------------------------------------
// Side effects: git, fingerprint, evidence
// ---------------------------------------------------------------------------

const git = (args, encoding = 'utf8') => execFileSync('git', args, { cwd: ROOT, encoding, maxBuffer: 256 * 1024 * 1024 })

function hashPath(abs) {
  let stat
  try { stat = fs.lstatSync(abs) } catch { return 'DELETED' }
  if (stat.isSymbolicLink()) return `link:${sha256(fs.readlinkSync(abs))}`
  if (stat.isDirectory()) return 'DIRECTORY'
  return sha256(fs.readFileSync(abs))
}

function hashTree(dir) {
  if (!fs.existsSync(dir)) return { present: false, fileCount: 0, digest: null }
  const entries = []
  const walk = d => {
    for (const name of fs.readdirSync(d).sort()) {
      const abs = path.join(d, name)
      if (fs.lstatSync(abs).isDirectory()) walk(abs)
      else entries.push(`${path.relative(dir, abs)}\0${hashPath(abs)}`)
    }
  }
  walk(dir)
  return { present: true, fileCount: entries.length, digest: sha256(entries.join('\n')) }
}

/** Adapter location and files exactly as qa/investigation/freeze.test.ts and docs/qa-phase2.md name them. */
function adapterInput() {
  const freezeSource = fs.readFileSync(path.join(ROOT, 'qa/investigation/freeze.test.ts'), 'utf8')
  const fallback = freezeSource.match(/RESUMEMATCH_QA_ADAPTER_PATH\s*\?\?\s*'([^']+)'/)?.[1]
  const root = process.env.RESUMEMATCH_QA_ADAPTER_PATH ?? fallback
  const refs = [...new Set([...fs.readFileSync(path.join(ROOT, 'docs/qa-phase2.md'), 'utf8').matchAll(/`adapter:([^`]+)`/g)].map(m => m[1]))].sort()
  if (!root) return { present: false, fileCount: 0, digest: null, note: 'adapter path not found in freeze.test.ts' }
  const hashes = refs.map(ref => `${ref}\0${hashPath(path.join(root, ref))}`)
  const present = refs.filter(ref => fs.existsSync(path.join(root, ref))).length
  return { present: present > 0, fileCount: present, referenced: refs.length, digest: sha256(hashes.join('\n')) }
}

/** Corpus key: what decides which resumeParser cases exist and which skips are legitimate. */
function corpusInput() {
  const tree = hashTree(path.join(ROOT, 'eval/cases'))
  const cases = tree.present ? fs.readdirSync(path.join(ROOT, 'eval/cases')).filter(d => d.startsWith('case_')).length : 0
  return { ...tree, cases }
}

export function computeFingerprint() {
  const head = git(['rev-parse', 'HEAD']).trim()
  const index = git(['ls-files', '-s', '-z'])
  const tracked = git(['ls-files', '--cached', '-z']).split('\0').filter(Boolean)
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  const files = {}
  for (const f of [...new Set([...tracked, ...untracked])].sort()) files[f] = hashPath(path.join(ROOT, f))
  const status = parsePorcelainZ(git(['status', '--porcelain=v1', '-z', '--untracked-files=all']))
  const env = Object.fromEntries(RECORDED_ENV.map(n => [n, process.env[n] ?? null]))
  const external = {
    'eval/cases': corpusInput(),
    'qa/investigation/heldout': hashTree(path.join(ROOT, 'qa/investigation/heldout')),
    adapter: adapterInput(),
    'node_modules/.package-lock.json': { present: fs.existsSync(path.join(ROOT, 'node_modules/.package-lock.json')), digest: hashPath(path.join(ROOT, 'node_modules/.package-lock.json')) },
    runtime: { node: process.version, platform: `${process.platform}-${process.arch}` },
    env,
  }
  const indexDigest = sha256(index)
  const worktreeDigest = sha256(Object.entries(files).map(([f, h]) => `${f}\0${h}`).join('\n'))
  const digest = sha256(JSON.stringify({ head, indexDigest, worktreeDigest, external }))
  return {
    summary: { digest, head, indexDigest, worktreeDigest, fileCount: Object.keys(files).length, trackedCount: tracked.length, untrackedCount: untracked.length, dirty: status.length > 0, external },
    files, status, tracked, untracked,
  }
}

/** The external inputs a signed baseline confirms, as digests ('absent' when missing). */
function externalState(fp) {
  const ext = fp.summary.external
  return { 'eval/cases': ext['eval/cases'].digest ?? 'absent', 'qa/investigation/heldout': ext['qa/investigation/heldout'].digest ?? 'absent', adapter: ext.adapter.digest ?? 'absent' }
}

/** Added lines of every changed code file relative to HEAD (untracked files count as wholly added). */
function changeDiff(fp) {
  const isCode = f => /\.[cm]?[jt]sx?$/.test(f) && fp.files[f] !== undefined && fp.files[f] !== 'DELETED'
  const untracked = new Set(fp.untracked)
  const tracked = changedPaths(fp.status).filter(f => isCode(f) && !untracked.has(f))
  let diff = tracked.length ? git(['diff', '--unified=0', '--no-color', 'HEAD', '--', ...tracked]) : ''
  for (const f of fp.untracked.filter(isCode)) diff += `\n+++ b/${f}\n${fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n').map(l => `+${l}`).join('\n')}`
  return diff
}

function packageJsons() {
  const parse = read => { try { return JSON.parse(read()) } catch (error) { return { error: error instanceof Error ? error.message : String(error) } } }
  return { head: parse(() => git(['show', 'HEAD:package.json'])), now: parse(() => fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) }
}

function readJson(file) {
  try { return { value: JSON.parse(fs.readFileSync(file, 'utf8')) } } catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
}

/** The signed baseline file: null when absent, otherwise its sha256 and either the parsed value or the parse error. */
function readBaseline() {
  if (!fs.existsSync(BASELINE_PATH)) return null
  const text = fs.readFileSync(BASELINE_PATH)
  try { return { digest: sha256(text), value: JSON.parse(text.toString('utf8')) } } catch (error) { return { digest: sha256(text), error: String(error.message) } }
}

function readText(relPath) {
  try { return fs.readFileSync(path.join(ROOT, relPath), 'utf8') } catch { return null }
}

function loadOutputs(paths) {
  return {
    vitestJson: readText(paths.vitestJson), releaseStdout: readText(paths.releaseStdout), fullStdout: readText(paths.fullStdout),
    bundles: paths.bundles.map(dir => ({ dir, text: readText(path.join(dir, 'manifest.json')) })),
    reports: paths.reports.map(file => ({ file, text: readText(file) })),
  }
}

function log(message) { process.stderr.write(`[gate] ${message}\n`) }

function childEnv() {
  const env = { ...process.env }
  for (const name of REMOVED_ENV) delete env[name]
  return env
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function newerThan(dir, markerMs) {
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).map(n => path.join(dir, n)).filter(p => fs.statSync(p).mtimeMs > markerMs).sort()
}

// ---------------------------------------------------------------------------
// Analysis: one function for a fresh run, --verify and --accept-baseline
// ---------------------------------------------------------------------------

/**
 * Checks and issues from the tree (`fp`), the raw command records and the run's recorded outputs. A run calls it once
 * its commands finish; --verify calls it again from the stored evidence, so the stored verdict is never trusted as is.
 */
function analyze({ fp, commands, startedAtMs, outputs, allow, baselineRead }) {
  const issues = []
  const checks = commands.map(c => ({ id: c.id, status: commandStatus(c), exitCode: c.exitCode ?? null, error: c.error ?? null }))
  const fail = (id, message) => {
    const check = checks.find(c => c.id === id)
    if (!check) return
    if (check.status === 'passed') check.status = 'failed'
    check.error = check.error ? `${check.error}; ${message}` : message
  }

  let vitest = null
  try {
    if (outputs.vitestJson === null) throw new Error('missing')
    vitest = parseVitestReport(JSON.parse(outputs.vitestJson), ROOT)
    if (vitest.startTime < startedAtMs) throw new Error('report predates this gate run')
  } catch (error) { vitest = null; fail('test', `Vitest JSON report unusable: ${error.message}`) }
  const playwright = (id, text, extra = () => {}) => {
    try {
      if (text === null) throw new Error('no stdout captured')
      const report = parsePlaywrightOutput(text, ROOT)
      if (report.startTime < startedAtMs) throw new Error(`${id} Playwright report predates this gate run`)
      extra(report)
      return report
    } catch (error) { fail(id, String(error.message)); return null }
  }
  const releasePw = playwright('release-run', outputs.releaseStdout, report => {
    const missing = RELEASE_SPECS.filter(f => !report.files.includes(f))
    if (missing.length) throw new Error(`release run did not execute ${missing.join(', ')}`)
    if (report.stats.unexpected !== 0) throw new Error(`release run had ${report.stats.unexpected} unexpected result(s)`)
  })
  const fullPw = playwright('e2e-full', outputs.fullStdout)

  const parse = text => { try { return { value: JSON.parse(text) } } catch (error) { return { error: text === null ? 'missing' : error.message } } }
  const bundles = outputs.bundles.map(b => { const p = parse(b.text); return { dir: b.dir, manifest: p.value ?? null, error: p.error ?? null } })
  const reports = outputs.reports.map(r => { const p = parse(r.text); return { file: r.file, report: p.value ?? null, error: p.error ?? null } })
  const releaseEvidence = checkReleaseEvidence({ bundles, reports, head: fp.summary.head, dirty: fp.summary.dirty })
  checks.push({ id: 'release-evidence', status: releaseEvidence.verdict === 'ACCEPTED' ? 'passed' : 'failed', exitCode: null, error: releaseEvidence.problems.join('; ') || null })

  // Test scope and outcomes.
  const corpus = fp.summary.external['eval/cases']
  const corpusPresent = corpus.cases > 0
  const present = f => fp.files[f] !== 'DELETED'
  const expectedVitest = Object.keys(fp.files).filter(f => isVitestFile(f) && present(f))
  const expectedPlaywright = Object.keys(fp.files).filter(f => isPlaywrightFile(f) && present(f))
  const deletedTestFiles = fp.status.flatMap(e => [
    ...((e.x === 'D' || e.y === 'D') && (isVitestFile(e.path) || isPlaywrightFile(e.path)) ? [e.path] : []),
    ...(e.orig && (isVitestFile(e.orig) || isPlaywrightFile(e.orig)) ? [e.orig] : []),
  ])
  const vitestFiles = vitest?.files ?? []
  const vitestCases = vitestFiles.flatMap(f => f.cases)
  const playwrightCases = fullPw?.cases ?? []
  if (vitest && fullPw) issues.push(...checkTestFiles({ expectedVitest, expectedPlaywright, executedVitest: vitestFiles.map(f => f.file), executedPlaywright: fullPw.files, deletedTestFiles }))
  issues.push(...checkCaseOutcomes({ vitestFiles, playwright: fullPw }))
  if (releasePw) issues.push(...checkCaseOutcomes({ vitestFiles: [], playwright: releasePw }))
  const skipResult = checkSkips({ vitestCases, playwrightCases: [...playwrightCases, ...(releasePw?.cases ?? [])], corpusPresent })
  issues.push(...skipResult.issues)

  // The change set against HEAD: markers, verification config, scripts, scope.
  const changes = changedPaths(fp.status)
  const markers = findAddedMarkers(changeDiff(fp))
  for (const m of markers) issues.push(human(MARKER_CODES[m.kind], `added in ${m.file}: ${m.line}`))
  const configChanged = changes.filter(f => VERIFICATION_CONFIG.test(f))
  if (configChanged.length) issues.push(human('VERIFICATION_CONFIG_CHANGED', `files that decide what the checks run changed relative to HEAD: ${configChanged.join(', ')}`))
  const scriptProblems = checkPackageJson(packageJsons())
  for (const p of scriptProblems) issues.push(human('VERIFICATION_SCRIPT_CHANGED', p))
  const scope = checkScope({ allow, changes })
  issues.push(...scope.issues)

  // Candidate case baseline against the signed one.
  const candidate = vitest && fullPw ? { external: externalState(fp), vitest: caseCounts(vitestCases), playwright: caseCounts(playwrightCases) } : null
  const baseline = compareBaseline({ baseline: baselineRead, candidate })
  issues.push(...baseline.issues)

  const count = (cases, runner) => ({
    total: cases.length,
    passed: cases.filter(c => runner === 'vitest' ? c.status === 'passed' : c.status === 'expected').length,
    failed: cases.filter(c => runner === 'vitest' ? c.status === 'failed' : c.status === 'unexpected').length,
    skipped: cases.filter(c => isSkipStatus(runner, c)).length,
    other: cases.filter(c => runner === 'vitest' ? !['passed', 'failed'].includes(c.status) && !isSkipStatus(runner, c) : !['expected', 'unexpected', 'skipped'].includes(c.status)).length,
  })
  return {
    checks, issues, releaseEvidence, scope, baseline, candidate, candidateDigest: candidate ? digestOf(candidate) : null,
    changeReview: { markers, verificationConfigChanged: configChanged, scriptProblems },
    environment: { corpusPresent, corpusCases: corpus.cases, externalState: externalState(fp) },
    tests: {
      vitest: vitest ? { files: vitestFiles.length, ...count(vitestCases, 'vitest'), perFile: vitestFiles.map(f => ({ file: f.file, status: f.status, cases: f.cases.length })) } : null,
      playwrightFull: fullPw ? { files: fullPw.files.length, ...count(playwrightCases, 'playwright'), stats: fullPw.stats, fileList: fullPw.files } : null,
      playwrightRelease: releasePw ? { files: releasePw.files, ...count(releasePw.cases, 'playwright') } : null,
    },
    testScope: { expectedVitestFiles: expectedVitest.length, expectedPlaywrightFiles: expectedPlaywright.length, deletedTestFiles, skips: skipResult.skips },
  }
}

/**
 * Re-derive the stored result. STALE when the tree or the baseline moved since the run; FAIL when the record is
 * incomplete, evidence is missing or altered, or anything stored contradicts what the evidence gives now.
 */
function reanalyzeStored() {
  const stored = readJson(RESULT_PATH)
  if (stored.error) return { verdict: 'FAIL', reasons: [`no readable gate result: ${stored.error}`] }
  const r = stored.value
  const problems = storedResultProblems(r)
  if (problems.length) return { verdict: 'FAIL', reasons: problems, result: r }
  const now = computeFingerprint()
  if (now.summary.digest !== r.fingerprint.atEnd.digest) {
    const files = r.fingerprint.filesManifest ? readJson(path.join(ROOT, r.fingerprint.filesManifest)).value : null
    return { verdict: 'STALE', reasons: ['current tree does not match the fingerprint the result was produced on', ...diffFingerprints(r.fingerprint.atEnd, now.summary, files, now.files)], result: r }
  }
  const baselineRead = readBaseline()
  if ((baselineRead?.digest ?? null) !== r.baseline.fileDigest) {
    return { verdict: 'STALE', reasons: [`baseline ${rel(BASELINE_PATH)} changed since the run (recorded ${r.baseline.fileDigest ?? 'none'}, now ${baselineRead?.digest ?? 'none'}); rerun the gate`], result: r }
  }
  const broken = r.evidence.filter(e => hashPath(path.join(ROOT, e.path)) !== e.sha256)
  if (broken.length) return { verdict: 'FAIL', reasons: broken.map(e => `evidence missing or modified since the run: ${e.path}`), result: r }

  const analysis = analyze({ fp: now, commands: r.commands, startedAtMs: Date.parse(r.startedAt), outputs: loadOutputs(r.outputs), allow: r.scope.declared, baselineRead })
  const reasons = []
  for (const c of r.checks) {
    const again = analysis.checks.find(x => x.id === c.id)
    if (again?.status !== c.status) reasons.push(`stored check ${c.id} is ${c.status}; its command record and evidence give ${again?.status ?? 'no such check'}`)
  }
  const key = i => `${i.severity} ${i.code}: ${i.message}`
  const storedIssues = r.issues.map(key).sort()
  const recomputed = analysis.issues.map(key).sort()
  if (JSON.stringify(storedIssues) !== JSON.stringify(recomputed)) reasons.push(`stored issues (${storedIssues.length}) differ from the issues recomputed from the evidence (${recomputed.length})`)
  if (analysis.candidateDigest !== r.baseline.candidateDigest) reasons.push('stored candidate baseline digest differs from the one recomputed from the evidence')
  const decision = decideVerdict({ fingerprintStable: r.fingerprint.atStart.digest === r.fingerprint.atEnd.digest, checks: analysis.checks, issues: analysis.issues })
  if (decision.verdict !== r.verdict) reasons.push(`stored verdict ${r.verdict} contradicts the recomputed verdict ${decision.verdict}`)
  if (reasons.length) return { verdict: 'FAIL', reasons: [...reasons, ...decision.reasons], result: r }
  return { verdict: decision.verdict, reasons: [`recomputed from the evidence and the current tree: ${decision.verdict}`, ...decision.reasons], result: r, analysis, now }
}

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

const LIMITATIONS = [
  'node_modules is represented only by node_modules/.package-lock.json; installed package contents are not hashed.',
  'Playwright browser binaries, system tools and the OS are not fingerprinted (Node version and platform are).',
  'The backend repo, AWS and production are never exercised; the e2e suite runs against hand-written mocks.',
  'The adapter checkout is fingerprinted only for the files docs/qa-phase2.md references; freeze.test.ts skips absent adapter files.',
  'Scope is every change relative to HEAD. Commits made during a task are part of HEAD and invisible, so a task starts from a clean tree. Gitignored files other than eval/cases, qa/investigation/heldout and the adapter are not seen.',
  'Allowed paths are declared on the command line; a PASS means the changes stay inside them, not that a person authorized those paths.',
  'The marker scan reads added lines of changed code files. A marker built at runtime or kept outside code files is not seen; a marker inside a string literal is flagged anyway.',
  'The marker scan is textual, not program analysis. It covers dot access, quoted or static-template bracket access, and destructuring with aliases, but cannot promise to recognize dynamic construction, arbitrary aliasing or deliberate evasion. It is not a defence against a malicious agent.',
  'verify does not stop a consistent rewrite of the result record. Lint, build and typecheck success rests mainly on the exit code recorded when they ran.',
  'VERIFICATION_CONFIG is a fixed list. Other files the tools load (a Vitest setup file, test helpers) are reviewed as ordinary code.',
  'Digests and the sign-off record catch accidental or partial edits. They do not stop a program that can write .qa-artifacts/ and this file.',
  'Sign-off needs an interactive terminal to prevent an accidental or unattended sign-off. A terminal is not identity: a pseudo-terminal passes it. The TTY check and local digests are not human authentication and not an independent security boundary.',
  'Process cleanup covers what descends from a command at the moment of a timeout or interrupt. If the gate itself is SIGKILLed its children keep running; a launcher that exits on its own and leaves orphans is reported by the next port and lock check, not stopped.',
  'This gate re-implements the release-check skill\'s evidence rules; it does not run or change that skill, and its pass is not a release-check report.',
  'One sample per check, no retries: flakiness is not measured.',
]

const EXCLUSIONS = ['gitignored paths (.qa-artifacts/, dist/, .qa-dist/, node_modules/ except .package-lock.json, .claude/, CLAUDE.md, .planning/, eval/ except eval/cases, qa/investigation/heldout/ is included explicitly)', 'the gate\'s own output, which lives under .qa-artifacts/']

function parseArgs(argv) {
  const options = { verify: false, acceptBaseline: false, allow: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--verify') options.verify = true
    else if (a === '--accept-baseline') options.acceptBaseline = true
    else if (a === '--allow' && argv[i + 1]) options.allow.push(argv[++i].replace(/^\.\//, ''))
    else if (a === '--task-start') throw new Error('--task-start was removed: scope is every change relative to HEAD, so start a task from a clean tree')
    else throw new Error(`unknown or incomplete argument: ${a}`)
  }
  if ((options.verify || options.acceptBaseline) && (options.allow.length || (options.verify && options.acceptBaseline))) throw new Error('--verify and --accept-baseline take no other arguments')
  return options
}

/** One command, run directly (never through an npm script), with logs in the run directory. */
async function runCommand({ id, args, runDir, timeoutMs, qa = false }) {
  const base = id.replace(/[^a-z0-9-]/gi, '_')
  const stdoutPath = path.join(runDir, `${base}.stdout.log`)
  const stderrPath = path.join(runDir, `${base}.stderr.log`)
  const record = { id, command: `node ${args.join(' ')}`, stdout: rel(stdoutPath), stderr: rel(stderrPath) }
  const blocked = qa ? await qaBlocked() : null
  if (blocked) {
    fs.writeFileSync(stdoutPath, '')
    fs.writeFileSync(stderrPath, `${blocked}\n`)
    log(`${id}: not started: ${blocked}`)
    return { ...record, pid: null, exitCode: null, signal: null, timedOut: false, error: blocked, durationMs: 0 }
  }
  const started = Date.now()
  log(`${id}: ${record.command}`)
  const r = await runProcess({ args, stdoutPath, stderrPath, timeoutMs, env: childEnv() })
  const out = {
    ...record, pid: r.pid, exitCode: r.exitCode, signal: r.signal ?? null, timedOut: r.timedOut,
    error: r.timedOut ? `timed out after ${timeoutMs} ms` : r.error, durationMs: Date.now() - started,
    ...(r.stop ? { stoppedProcesses: r.stop } : {}),
  }
  if (qa && r.pid) { const lock = releaseOwnStaleLock(r.pid); if (lock) out.lock = lock }
  log(`${id}: ${commandStatus(out)} (exit ${out.exitCode}${out.signal ? `, signal ${out.signal}` : ''}, ${(out.durationMs / 1000).toFixed(1)}s)`)
  return out
}

async function runMode(options) {
  const runId = `gate-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  const runDir = path.join(ARTIFACTS, 'gate', runId)
  fs.mkdirSync(runDir, { recursive: true })
  const startedAt = new Date()
  log(`run ${runId}`)
  // Replace any earlier result first, so a run that crashes or is killed leaves a FAIL, never an older PASS.
  writeJson(RESULT_PATH, { schemaVersion: SCHEMA_VERSION, tool: 'qa/tools/gate.mjs', runId, startedAt: startedAt.toISOString(), fingerprint: null, verdict: 'FAIL', verdictReasons: ['gate run started but did not finish'] })

  const start = computeFingerprint()
  writeJson(path.join(runDir, 'fingerprint-start-files.json'), start.files)
  const commands = []
  const run = async (id, args, minutes, qa = false) => {
    const record = await runCommand({ id, args, runDir, timeoutMs: minutes * 60_000, qa })
    commands.push(record)
    return record
  }

  // Repo checks, the same tools and arguments as the MIRRORED_SCRIPTS; all run even after a failure,
  // except that vite build follows tsc -b only when it passed, as `tsc -b && vite build` does.
  await run('lint', [TOOL.eslint, '.'], 10)
  const vitestJson = path.join(runDir, 'vitest.json')
  await run('test', [TOOL.vitest, 'run', '--allowOnly=false', '--reporter=json', `--outputFile=${vitestJson}`], 15)
  const tsc = await run('build:tsc', [TOOL.tsc, '-b'], 15)
  if (commandStatus(tsc) === 'passed') await run('build:vite', [TOOL.vite, 'build'], 15)
  else commands.push({ id: 'build:vite', notRun: true, exitCode: null, error: 'not run: build:tsc did not pass (the build script is "tsc -b && vite build")' })
  await run('qa:typecheck', [TOOL.tsc, '-p', 'tsconfig.qa.json'], 10)

  // Release run, then its evidence, before anything else can create bundles.
  const marker = path.join(runDir, 'release.marker')
  fs.writeFileSync(marker, `${runId}\n`)
  const markerMs = fs.statSync(marker).mtimeMs
  const release = await run('release-run', [TOOL.qa, 'test', ...RELEASE_SPECS, '--reporter=json'], 15, true)
  const bundles = newerThan(path.join(ARTIFACTS, 'runs'), markerMs).map(rel)
  const reports = newerThan(path.join(ARTIFACTS, 'validation-results'), markerMs).map(rel)
  const full = await run('e2e-full', [TOOL.qa, 'test', '--reporter=json'], 30, true)

  const outputs = { vitestJson: rel(vitestJson), releaseStdout: release.stdout, fullStdout: full.stdout, bundles, reports }
  const baselineRead = readBaseline()
  const analysis = analyze({ fp: start, commands, startedAtMs: startedAt.getTime(), outputs: loadOutputs(outputs), allow: options.allow, baselineRead })
  const candidateFile = path.join(runDir, 'candidate-baseline.json')
  if (analysis.candidate) writeJson(candidateFile, { schemaVersion: SCHEMA_VERSION, runId, fingerprintDigest: start.summary.digest, candidateDigest: analysis.candidateDigest, candidate: analysis.candidate })

  // Freshness and verdict.
  const end = computeFingerprint()
  const filesManifest = path.join(runDir, 'fingerprint-files.json')
  writeJson(filesManifest, end.files)
  const fingerprintStable = end.summary.digest === start.summary.digest
  const decision = decideVerdict({ fingerprintStable, checks: analysis.checks, issues: analysis.issues })
  const dirty = start.summary.dirty
  const releaseGrade = decision.verdict === 'PASS' && !dirty && analysis.releaseEvidence.scenarios.every(s => s.releaseGrade)
  const evidence = requiredEvidence({ commands, outputs, candidateFile: analysis.candidate ? rel(candidateFile) : null })
    .filter(p => fs.existsSync(path.join(ROOT, p))).map(p => ({ path: p, sha256: hashPath(path.join(ROOT, p)) }))

  const result = {
    schemaVersion: SCHEMA_VERSION,
    tool: 'qa/tools/gate.mjs',
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    git: { head: start.summary.head, branch: git(['rev-parse', '--abbrev-ref', 'HEAD']).trim(), dirty, status: start.status.map(e => `${e.x}${e.y} ${e.orig ? `${e.orig} -> ` : ''}${e.path}`) },
    fingerprint: {
      atStart: start.summary, atEnd: end.summary, stable: fingerprintStable,
      filesManifest: rel(filesManifest),
      coverage: 'HEAD; staged index (git ls-files -s); content of every tracked and non-ignored untracked file (deleted = DELETED); eval/cases; qa/investigation/heldout; adapter files referenced by docs/qa-phase2.md; node_modules/.package-lock.json; Node version and platform; recorded environment variables',
      exclusions: EXCLUSIONS,
    },
    environment: { ...analysis.environment, removedFromChildEnv: REMOVED_ENV.filter(n => process.env[n] !== undefined) },
    commands,
    outputs,
    checks: analysis.checks,
    tests: analysis.tests,
    testScope: analysis.testScope,
    releaseEvidence: { marker: rel(marker), ...analysis.releaseEvidence },
    baseline: {
      path: rel(BASELINE_PATH), fileDigest: baselineRead?.digest ?? null, state: analysis.baseline.state,
      signedAt: baselineRead?.value?.signoff?.signedAt ?? null, signedRunId: baselineRead?.value?.signoff?.runId ?? null,
      candidateFile: analysis.candidate ? rel(candidateFile) : null, candidateDigest: analysis.candidateDigest,
      externalChanged: analysis.baseline.externalChanged, addedCases: analysis.baseline.added, removedCases: analysis.baseline.removed,
      note: 'Runs never write the baseline. A person signs off a candidate with --accept-baseline, then reruns the gate.',
    },
    scope: analysis.scope,
    changeReview: analysis.changeReview,
    evidence,
    issues: analysis.issues,
    limitations: LIMITATIONS,
    releaseGrade,
    verdict: decision.verdict,
    verdictReasons: decision.reasons,
  }
  writeJson(RESULT_PATH, result)
  writeJson(path.join(runDir, 'gate-result.json'), result)
  log(`verdict: ${decision.verdict}${releaseGrade ? ' (release grade)' : ' (releaseGrade=false)'}`)
  for (const r of decision.reasons) log(`  ${r}`)
  log(`result: ${rel(RESULT_PATH)}`)
  return EXIT[decision.verdict]
}

function verifyMode() {
  let re
  try { re = reanalyzeStored() } catch (error) { re = { verdict: 'FAIL', reasons: [`verify could not finish: ${error instanceof Error ? error.message : String(error)}`] } }
  writeJson(VERIFY_PATH, { schemaVersion: SCHEMA_VERSION, verifiedAt: new Date().toISOString(), result: rel(RESULT_PATH), runId: re.result?.runId ?? null, storedVerdict: re.result?.verdict ?? null, verdict: re.verdict, reasons: re.reasons })
  log(`verify: ${re.verdict}`)
  for (const r of re.reasons) log(`  ${r}`)
  return EXIT[re.verdict]
}

function ask(question) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    let answer = ''
    // Ctrl-C or a closed input cancels: resolve on close, whatever closed it.
    rl.on('SIGINT', () => rl.close())
    rl.on('close', () => resolve(answer))
    rl.question(question, text => { answer = text.trim(); rl.close() })
  })
}

/**
 * A person signs off the last run's candidate baseline. Refused unless the stored result still matches the tree and
 * its evidence, and everything except the baseline already passes. The stored verdict is never rewritten: rerun the gate.
 */
async function acceptMode() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    log('--accept-baseline must be run by a person in an interactive terminal. (The terminal check prevents accidental or unattended sign-off; it does not prove who is typing.)')
    return EXIT.NEEDS_HUMAN
  }
  const re = reanalyzeStored()
  if (!re.analysis) {
    log(`cannot sign off: the stored result is ${re.verdict}, not a current, intact run`)
    for (const r of re.reasons) log(`  ${r}`)
    return EXIT[re.verdict]
  }
  const a = re.analysis
  const stable = re.result.fingerprint.atStart.digest === re.result.fingerprint.atEnd.digest
  const rest = decideVerdict({ fingerprintStable: stable, checks: a.checks, issues: a.issues.filter(i => !BASELINE_CODES.includes(i.code)) })
  if (rest.verdict !== 'PASS' || !a.candidate) {
    log('cannot sign off: a baseline sign-off does not clear these; fix them and rerun the gate first')
    for (const r of rest.reasons) log(`  ${r}`)
    return rest.verdict === 'PASS' ? EXIT.FAIL : EXIT[rest.verdict]
  }
  if (!a.baseline.issues.length) { log('the signed baseline already matches this run; nothing to sign'); return EXIT.PASS }
  const out = text => process.stdout.write(`${text}\n`)
  out(`Run ${re.result.runId} on HEAD ${re.now.summary.head} (tree fingerprint ${re.now.summary.digest})`)
  out(`Current baseline: ${a.baseline.state}${re.result.baseline.fileDigest ? ` (file sha256 ${re.result.baseline.fileDigest})` : ''}`)
  for (const i of a.baseline.issues) out(`  ${i.code}: ${i.message}`)
  out(`External inputs in the candidate: ${JSON.stringify(a.candidate.external)}`)
  out(`Candidate: ${Object.keys(a.candidate.vitest).length} Vitest and ${Object.keys(a.candidate.playwright).length} Playwright case ids`)
  for (const id of a.baseline.removed) out(`  - ${id}`)
  for (const id of a.baseline.added) out(`  + ${id}`)
  if (a.baseline.state !== 'signed') out(`  (no signed baseline to diff against; the full list is in ${re.result.baseline.candidateFile})`)
  out(`Candidate digest: ${a.candidateDigest}`)
  const answer = await ask('Type the first 12 characters of the candidate digest to sign off (anything else cancels): ')
  if (answer !== a.candidateDigest.slice(0, 12)) { log('not signed'); return EXIT.NEEDS_HUMAN }
  // A second check right before writing: the candidate must still describe the current tree.
  if (computeFingerprint().summary.digest !== re.now.summary.digest) { log('not signed: the tree changed while you were reviewing; rerun the gate'); return EXIT.STALE }
  if (fs.existsSync(BASELINE_PATH)) fs.copyFileSync(BASELINE_PATH, path.join(ARTIFACTS, 'gate', re.result.runId, 'previous-baseline.json'))
  writeJson(BASELINE_PATH, {
    schemaVersion: SCHEMA_VERSION, candidate: a.candidate, candidateDigest: a.candidateDigest,
    signoff: {
      signedAt: new Date().toISOString(), runId: re.result.runId, head: re.now.summary.head, fingerprintDigest: re.now.summary.digest,
      candidateDigest: a.candidateDigest, method: 'candidate digest prefix typed in an interactive terminal',
      note: 'Guards against accidental or unattended sign-off; not identity authentication.',
    },
  })
  log(`baseline signed: ${rel(BASELINE_PATH)}. The stored result is unchanged; rerun the gate for a verdict.`)
  return EXIT.PASS
}

async function main() {
  let options
  try { options = parseArgs(process.argv.slice(2)) } catch (error) {
    log(String(error.message))
    log('usage: npm run qa:gate -- [--allow <path> ...] | --verify | --accept-baseline')
    return EXIT.FAIL
  }
  if (options.verify) return verifyMode()
  if (options.acceptBaseline) return acceptMode()
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(signal, () => { void onSignal(signal, code) })
  return runMode(options)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main()
