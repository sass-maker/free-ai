import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('the reporting job runs only pinned checkout and isolated trusted code', () => {
  const workflow = readFileSync('.github/workflows/daily-actions.yml', 'utf8');
  assert.match(workflow, /github\.repository_id == '1158400711'/u);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/u);
  assert.match(workflow, /persist-credentials: false/u);
  assert.doesNotMatch(workflow, /pull_request|workflow_call|environment:|self-hosted/u);
  assert.equal(workflow.match(/uses: .+/gu)?.length, 1);
  assert.match(workflow, /uses: actions\/checkout@[0-9a-f]{40} /u);
  assert.deepEqual(workflow.match(/run: .+/gu), ['run: python3 -I scripts/daily_actions.py']);
});

test('one bounded query and one aggregate post, using only SQLite fixtures', () => {
  execFileSync('python3', ['-I', 'scripts/test_daily_actions.py'], { stdio: 'pipe' });
});
