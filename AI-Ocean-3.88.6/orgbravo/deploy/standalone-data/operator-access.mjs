import {fstatSync, writeSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {openSharedAccess} from '../../src/simple/shared-center-access.mjs';

const directory = '/var/lib/ai-ocean-data/access';
const options = {
  issue: {label: {type: 'string'}, permanent: {type: 'boolean'}},
  list: {},
  revoke: {id: {type: 'string'}},
};
const usage = '用法：issue --label LABEL [--permanent] | list | revoke --id ID';

function main([command, ...args]) {
  if (!Object.hasOwn(options, command)) throw new Error(usage);
  let parsed;
  try { parsed = parseArgs({args, options: options[command], tokens: true}); }
  catch { throw new Error(usage); }
  const {values, tokens} = parsed;
  if (tokens.some(token => token.kind !== 'option') ||
      new Set(tokens.map(token => token.name)).size !== tokens.length ||
      (command === 'issue' && !values.label?.trim()) ||
      (command === 'revoke' && !values.id?.trim())) throw new Error(usage);
  if (command === 'issue' && !fstatSync(1).isFIFO()) {
    throw new Error('请用管道将邀请直接传给独立客户端打包程序');
  }

  process.umask(0o077);
  const access = openSharedAccess(directory);
  try {
    switch (command) {
      case 'list':
        console.log(JSON.stringify(access.list()));
        break;
      case 'revoke':
        if (!access.revoke(values.id)) throw new Error('未找到有效的邀请或会话，请核对 ID');
        console.log('已撤销 ' + values.id);
        break;
      case 'issue': {
        const invitation = access.issue(values.label, {permanent: values.permanent});
        const output = JSON.stringify(invitation) + '\n';
        try {
          if (writeSync(1, output) !== Buffer.byteLength(output)) throw new Error();
        } catch {
          if (access.revoke(invitation.id)) throw new Error('邀请未能传入管道，已撤销');
          throw new Error('邀请未能传入管道，请核对并撤销 ' + invitation.id);
        }
        console.error('签发记录 ID ' + invitation.id);
        break;
      }
    }
  } finally { access.close(); }
}

try { main(process.argv.slice(2)); }
catch (error) {
  process.exitCode = 1;
  console.error(error.message);
}
