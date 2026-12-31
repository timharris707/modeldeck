import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONFIG_LINT_RULES, evaluateConfigLint } from '../src/config-linter.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/config-linter/', import.meta.url));
const readFixture = (name) => JSON.parse(fs.readFileSync(`${fixtures}${name}.json`, 'utf8'));
const expectedSeverities = new Map([
  ['MD-L01', 'error'],
  ['MD-L02', 'error'],
  ['MD-L03', 'warn'],
  ['MD-L04', 'error'],
  ['MD-L05', 'error'],
  ['MD-L06', 'warn'],
  ['MD-L07', 'error'],
  ['MD-L08', 'warn'],
  ['MD-L09', 'error'],
  ['MD-L10', 'warn'],
  ['MD-L11', 'info'],
  ['MD-L12', 'error'],
  ['MD-L15', 'warn'],
]);

// MD-L13, MD-L14 and MD-L17 are retired and MD-L16 is reserved for #585: no
// new rule may take one of those ids.
test('registry carries all required fields for MD-L01 through MD-L12 and MD-L15', () => {
  assert.deepEqual(CONFIG_LINT_RULES.map((rule) => rule.id), [...expectedSeverities.keys()]);
  for (const rule of CONFIG_LINT_RULES) {
    assert.equal(typeof rule.predicate, 'function', rule.id);
    assert.ok(rule.incidentSource, rule.id);
    assert.ok(rule.verifiedAgainstCliVersions && typeof rule.verifiedAgainstCliVersions === 'object', rule.id);
    assert.ok(rule.suggestedFix, rule.id);
    assert.equal(rule.severity, expectedSeverities.get(rule.id), rule.id);
  }
  assert.match(CONFIG_LINT_RULES.find((rule) => rule.id === 'MD-L11').provenanceNote, /demoted.*info.*forbid.*spawn/i);
});

test('every rule fires in the broken fixture estate', () => {
  const findings = evaluateConfigLint(readFixture('fire'));
  for (const [ruleId, severity] of expectedSeverities) {
    const matching = findings.filter((finding) => finding.ruleId === ruleId);
    assert.ok(matching.length > 0, `${ruleId} did not fire`);
    assert.ok(matching.some((finding) => (
      finding.severity === severity && !/could not evaluate/i.test(finding.message)
    )), `${ruleId} produced only could-not-evaluate output`);
  }
});

test('no rule fires in the clean fixture estate', () => {
  assert.deepEqual(evaluateConfigLint(readFixture('clean')), []);
});

test('every rule reports could-not-evaluate without an error in the unreadable fixture estate', () => {
  const findings = evaluateConfigLint(readFixture('unknown'));
  for (const ruleId of expectedSeverities.keys()) {
    const matching = findings.filter((finding) => finding.ruleId === ruleId);
    assert.ok(matching.length > 0, `${ruleId} silently skipped unreadable evidence`);
    assert.ok(matching.some((finding) => /could not evaluate/i.test(finding.message)), `${ruleId} message`);
    assert.ok(matching.every((finding) => finding.severity !== 'error'), `${ruleId} false error`);
  }
});

test('findings carry the complete JSON data model and stable rerun fingerprints', () => {
  const first = evaluateConfigLint(readFixture('fire'));
  const second = evaluateConfigLint(readFixture('fire'));
  assert.deepEqual(first.map((finding) => finding.fingerprint), second.map((finding) => finding.fingerprint));
  for (const finding of first) {
    assert.deepEqual(Object.keys(finding).sort(), [
      'evidence',
      'fingerprint',
      'message',
      'provenance',
      'ruleId',
      'scope',
      'severity',
      'suggestedFix',
    ]);
    assert.ok(Array.isArray(finding.evidence));
    assert.equal(finding.fingerprint.length, 64);
  }
});

test('managed-but-disabled profiles still bind activation and Codex pinning rules', () => {
  const snapshot = readFixture('clean');
  snapshot.accounts = snapshot.accounts.map((account) => ({ ...account, enabled: false }));
  snapshot.activation.claude.state = 'missing';
  snapshot.activation.codex.state = 'missing';
  snapshot.shell.zshenv.hasCodexBlock = false;
  const findings = evaluateConfigLint(snapshot);
  assert.deepEqual(
    findings.filter((finding) => finding.ruleId === 'MD-L04').map((finding) => finding.scope),
    ['machine:claude', 'machine:codex'],
  );
  assert.equal(findings.filter((finding) => finding.ruleId === 'MD-L05').length, 0);
  assert.equal(findings.filter((finding) => finding.ruleId === 'MD-L06').length, 1);
});

// Decision 0047: ModelDeck moves the profiles it routed itself, and a
// profile can wait for more than a sign-in, so the advice there points at its
// card. Any other address is the person's own. The advice must hold on every
// installed CLI version, also one newer than the rule was checked against.
test('MD-L01 and MD-L03 give the advice that fits who set the address', () => {
  const routes = [
    { value: { apiKeyHelper: true, routedByModelDeck: true, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' } },
      fires: ['MD-L01', 'MD-L03'], says: /old proxy|ModelDeck gave it/, fix: /^ModelDeck connects this subscription directly by itself.*under Settings, Subscriptions/ },
    { value: { apiKeyHelper: true, env: { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' } },
      fires: ['MD-L01', 'MD-L03'], says: /another address \(https:\/\/gateway\.example\.invalid\)/, fix: /remove ANTHROPIC_BASE_URL and apiKeyHelper/ },
    { value: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317' } },
      fires: ['MD-L03'], says: /another address/, fix: /remove ANTHROPIC_BASE_URL and apiKeyHelper/ },
    { value: { apiKeyHelper: true, env: {} },
      fires: ['MD-L01'], says: /apiKeyHelper is present/, fix: /^Remove apiKeyHelper/ },
    { value: { apiKeyHelper: true, env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } },
      fires: ['MD-L01'], says: /apiKeyHelper is present/, fix: /^Remove apiKeyHelper/ },
  ];
  for (const { value, fires, says, fix } of routes) {
    for (const version of ['2.1.223', '99.0.0']) {
      const snapshot = readFixture('clean');
      snapshot.installedCliVersions.claude.version = version;
      snapshot.claudeProfiles[0].settings.value = value;
      const findings = evaluateConfigLint(snapshot);
      assert.deepEqual(findings.map((finding) => finding.ruleId), fires, JSON.stringify(value));
      for (const finding of findings) {
        assert.match(finding.suggestedFix, fix);
        if (version === '2.1.223') assert.match(finding.message, says);
      }
    }
  }
});

test('MD-L05 takes a shell file that names only the folder, and still catches a second name that differs', () => {
  const snapshot = readFixture('clean');
  const found = () => evaluateConfigLint(snapshot).filter((finding) => finding.ruleId === 'MD-L05').length;
  assert.equal(found(), 0, 'the pair 1.1.30 wrote');
  snapshot.shell.claudeEnv.secureStorageConfigDir = null;
  assert.equal(found(), 0, 'the folder alone');
  snapshot.shell.claudeEnv.secureStorageConfigDir = '/fixture/claude-profiles/b';
  assert.equal(found(), 1, 'split');
  snapshot.shell.claudeEnv = { ...snapshot.shell.claudeEnv, configDir: '/fixture/claude-profiles/b', secureStorageConfigDir: null };
  assert.equal(found(), 1, 'the folder of another profile');
});

test('a missing Claude activation link produces MD-L04 without a duplicate MD-L05 row', () => {
  const snapshot = readFixture('clean');
  snapshot.activation.claude.state = 'missing';

  const findings = evaluateConfigLint(snapshot).filter((finding) => (
    finding.scope === 'machine:claude' || finding.scope === 'machine:claude-shell'
  ));
  assert.deepEqual(findings.map((finding) => finding.ruleId), ['MD-L04']);
});

test('absent unused profile roots do not invent drift', () => {
  const snapshot = readFixture('clean');
  snapshot.accounts = [];
  snapshot.claudeProfiles = [];
  snapshot.codexProfiles = [];
  snapshot.profileRoots.claude = { status: 'ok', path: '/fixture/missing-claude', exists: false, isDirectory: false };
  snapshot.profileRoots.codex = { status: 'ok', path: '/fixture/missing-codex', exists: false, isDirectory: false };
  const findings = evaluateConfigLint(snapshot);
  assert.equal(findings.some((finding) => finding.ruleId === 'MD-L08'), false);
});

test('spawn-failed launchd state without an exit verdict is could-not-evaluate', () => {
  const snapshot = readFixture('clean');
  snapshot.launchd.daemon = {
    status: 'ok',
    label: 'ai.hermes.modeldeck',
    state: 'spawn-failed',
    lastExitCode: null,
    needsLwcrUpdate: false,
  };
  const findings = evaluateConfigLint(snapshot).filter((finding) => finding.ruleId === 'MD-L12');
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /could not evaluate/i);
  assert.notEqual(findings[0].severity, 'error');
});

test('newer CLI versions make version-stamped behavior unverified instead of asserted', () => {
  const snapshot = readFixture('fire');
  snapshot.installedCliVersions.claude.version = '99.0.0';
  const findings = evaluateConfigLint(snapshot);
  for (const ruleId of ['MD-L01', 'MD-L02', 'MD-L03', 'MD-L05', 'MD-L11']) {
    const matching = findings.filter((finding) => finding.ruleId === ruleId);
    assert.ok(matching.length > 0, ruleId);
    assert.ok(matching.every((finding) => /newer than this rule.*verified/i.test(finding.message)), ruleId);
    assert.ok(matching.every((finding) => finding.severity !== 'error'), ruleId);
  }
  const claudeDuplicates = findings.filter((finding) => (
    finding.ruleId === 'MD-L07' && finding.evidence.some((entry) => entry.source === 'daemon weekly-reset fingerprints')
  ));
  assert.ok(claudeDuplicates.length > 0);
  assert.ok(claudeDuplicates.every((finding) => /newer than this rule.*verified/i.test(finding.message)));
  assert.ok(claudeDuplicates.every((finding) => finding.severity !== 'error'));
});

test('malformed daemon CLI version facts cannot turn version-gated rules into errors', () => {
  const snapshot = readFixture('clean');
  snapshot.installedCliVersions.claude.version = 'garbage-version';
  snapshot.claudeProfiles[0].settings.value.apiKeyHelper = true;

  const finding = evaluateConfigLint(snapshot).find((item) => item.ruleId === 'MD-L01');
  assert.match(finding?.message || '', /could not evaluate/i);
  assert.notEqual(finding?.severity, 'error');
});

test('MD-L06 points Linux at modeldeck launch, never the macOS-only shell installer', () => {
  const snapshot = readFixture('clean');
  snapshot.shell.zshenv.hasCodexBlock = false;
  const fix = (platform) => evaluateConfigLint({ ...snapshot, platform })
    .find((finding) => finding.ruleId === 'MD-L06').suggestedFix;
  assert.match(fix('darwin'), /install-shell-env\.sh/);
  assert.doesNotMatch(fix('linux'), /install-shell-env\.sh/);
  assert.match(fix('linux'), /modeldeck launch codex/);
});
