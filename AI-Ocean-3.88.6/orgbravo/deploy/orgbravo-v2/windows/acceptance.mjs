import assert from 'node:assert/strict';
import {runWindowsAcceptance} from './acceptance-suite.mjs';

await runWindowsAcceptance((info, tools) => {
  assert.equal(tools.find(tool => tool.name === 'list_session_reviews')?.annotations.readOnlyHint, true);
  for (const name of ['list_experience_patterns', 'list_operator_lessons']) {
    const tool = tools.find(row => row.name === name);
    assert.equal(tool?.annotations.readOnlyHint, true, name);
    assert.equal(tool?.annotations.destructiveHint, false, name);
  }
});
