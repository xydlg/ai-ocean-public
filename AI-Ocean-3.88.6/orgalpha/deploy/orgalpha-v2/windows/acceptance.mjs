import assert from 'node:assert/strict';
import {runWindowsAcceptance} from './acceptance-suite.mjs';

await runWindowsAcceptance((info, tools, build) => {
  assert.deepEqual(info, {name: 'orgalpha', version: build});
  assert.ok(tools.every(tool => tool.name.startsWith('orgalpha_')));
  for (const name of ['orgalpha_list_session_reviews', 'orgalpha_list_experience_patterns', 'orgalpha_list_operator_lessons']) {
    const tool = tools.find(row => row.name === name);
    assert.equal(tool?.annotations.readOnlyHint, true, name);
    assert.equal(tool?.annotations.destructiveHint, false, name);
  }
  const lessons = tools.find(tool => tool.name === 'orgalpha_list_operator_lessons');
  assert.deepEqual(lessons.inputSchema.properties.view.enum, ['lessons', 'episodes', 'sequences', 'strategies']);
  assert.equal(lessons.inputSchema.properties.view.default, 'lessons');
  assert.deepEqual(lessons.inputSchema.required, []);
});
