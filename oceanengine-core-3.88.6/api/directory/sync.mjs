import {requireApplication, tenants} from '../applications.mjs';
import {DirectoryError} from './discovery.mjs';
import {failureStatus, readOfficialDirectory} from './official.mjs';
import {publishDirectory, readDirectoryPage, readVerified, recordFailure} from './snapshot.mjs';

async function main() {
  const [, , tenant, option] = process.argv;
  if (!tenants.includes(tenant) || process.argv.length > 4) throw new Error();
  const env = process.env;
  if (![undefined, '0', '1'].includes(env.OE_QUERY_SHADOW) ||
      env.OE_TENANT !== undefined && env.OE_TENANT !== tenant) throw new Error();
  const root = (env.OE_QUERY_SHADOW === '1' ? '/var/lib/oe-directory-shadow-' : '/var/lib/oe-directory-') + tenant;
  if (option === '--check') {
    if (env.STATE_DIRECTORY !== undefined && env.STATE_DIRECTORY !== root) throw new Error();
    return (await readVerified(root, tenant)).health;
  }
  if (option !== undefined || env.STATE_DIRECTORY !== root || env.OE_TENANT !== tenant) throw new Error();
  try {
    const app = requireApplication(tenant, env.OE_APP_ID);
    const directory = await readOfficialDirectory(tenant, app);
    if (directory.otherTenant) console.error('directory_excluded other_tenant=' + directory.otherTenant);
    const health = await publishDirectory(root, tenant, directory);
    await readDirectoryPage(root, tenant, {page: 1, pageSize: 1}, directory.grantVersion);
    return health;
  } catch (error) {
    const status = failureStatus(error);
    await recordFailure(root, tenant, status);
    const reason = error instanceof DirectoryError && error.reason ? ' reason=' + error.reason : '';
    console.error('directory_sync_failed status=' + status + reason);
    process.exitCode = 1;
  }
}

main().then(health => {
  if (health) console.info(JSON.stringify(health));
}).catch(() => {
  console.error('directory_unavailable');
  process.exitCode = 1;
});
