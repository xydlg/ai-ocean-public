import {createHash} from 'node:crypto';
import {requireApplication} from './applications.mjs';
import {readProjection} from './delivery.mjs';

export async function readQueryGrant(tenant, app) {
  requireApplication(tenant, app);
  const projection = await readProjection('/run/oe-core-grant-' + tenant + '.sock', app);
  const {access_token: token, access_token_expires_at: expiresAtMs} = projection;
  const version = createHash('sha256').update(JSON.stringify([tenant, app, token, expiresAtMs])).digest('hex');
  return {token, version};
}
