import {createCreationStore} from './creation-center-store.mjs';
import {denied} from './safety-common.mjs';

export function createCreationCenter({db, safety, allowed}) {
  const store = createCreationStore(db);

  function dispatch(device, request, signal) {
    signal.throwIfAborted();
    if (!allowed(device, request)) denied();
    safety.permission(device.principal, request.accountId, device.administrator ? 'admin' : 'managed');
    if (request.operation === 'list') return {ok: true, templates: [], rows: store.rows(device, request)};
    if (request.operation !== 'status') denied();
    return store.receipt(device, request);
  }

  return {dispatch};
}
