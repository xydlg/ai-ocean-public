import {createServer} from 'node:http';
import {createUploadHandler} from '../../api/library/upload.mjs';
import {materialAccess} from '../../api/library/policy.mjs';

process.once('message', ({stateDir, policy, origin, secret}) => {
  const {authorize} = materialAccess(policy, stateDir);
  const server = createServer(createUploadHandler({stateDir, policy, origin, authorize, getToken: async () => secret}));
  server.listen(0, '127.0.0.1', () => process.send(server.address().port));
});
