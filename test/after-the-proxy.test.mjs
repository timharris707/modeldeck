import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const read = (name) => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const page = read('docs/after-the-proxy.md');

test('the page is where README and the deck message say it is, and its own links lead somewhere', () => {
  assert.match(read('README.md'), /\]\(docs\/after-the-proxy\.md\)/);
  assert.match(read('macos/ModelDeckMac/Sources/ModelDeckMacCore/BuiltInProxyRemovedNotice.swift'), /\/docs\/after-the-proxy\.md"/);
  const headings = [...page.matchAll(/^#+ (.*)$/gm)].map(([, text]) => text.toLowerCase().replace(/[^a-z0-9 -]/g, '').replaceAll(' ', '-'));
  for (const [, anchor] of page.matchAll(/\]\(#([^)]+)\)/g)) assert.ok(headings.includes(anchor), anchor);
});

test('every delete comes after what is lost for good, in its own section', () => {
  let deletes = 0;
  for (const part of page.split(/^#+ /m)) {
    for (const { index } of part.matchAll(/^(?:rm |security delete|node .* revoke |scripts\/.* --uninstall)|text editor and delete/gm)) {
      assert.match(part.slice(0, index), /lost for good/i, part.slice(index).split('\n')[0]);
      deletes += 1;
    }
  }
  assert.ok(deletes > 8);
});

test('every command on the page parses, and none deletes the Keychain item other tools can use', () => {
  const blocks = [...page.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map(([, block]) => block);
  assert.ok(blocks.length > 10);
  for (const block of blocks) {
    const parsed = spawnSync('/bin/bash', ['-n'], { input: block, encoding: 'utf8' });
    assert.equal(parsed.status, 0, `${block}${parsed.stderr}`);
  }
  for (const name of ['README.md', 'docs/after-the-proxy.md']) {
    assert.doesNotMatch(read(name), /delete-generic-password -s "?cli-proxy-api-client"?(?![.\w])/, name);
  }
});
