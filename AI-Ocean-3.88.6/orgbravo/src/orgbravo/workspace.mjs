import {hasFields, isRecord} from './server-config.mjs';
import {discover, discoveryFailures} from './discovery.mjs';

export class WorkspaceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const reject = status => new WorkspaceError(status, '');
const administrative = new Set(['team', 'roster', 'selection', 'limits']);
const safetyAdmin = new Set(['takeover', 'emergency', 'resume', 'inspect', 'resolve']);
const domains = new Set([...administrative, 'overview', 'settlement', 'safety', 'maintenance', 'knowledge']);

export async function dispatchWorkspace({grant, body, allowedIds, scope, summary, team, roster, selection, center, knowledge, safetyFor,
  maintenance, available, active, controlAccountIds, authorize, signal, prepareCatalog, limits, discoveryDirectory}) {
  const {domain, request} = body;
  if (!hasFields(body, ['action', 'domain', 'request'], []) || body.action !== 'workspace' ||
      !domains.has(domain) || !isRecord(request) || typeof request.action !== 'string') throw reject(400);
  const {action} = request;
  if (domain === 'overview') {
    if (action !== 'read' || !hasFields(request, ['action'], [])) throw reject(400);
    if (!available || grant.administrator && !scope?.size) return team.overview(grant, null, []);
    return team.overview(grant, scope, allowedIds);
  }
  if (!active) throw reject(403);
  const admin = team.admin(grant, scope);
  if (!admin && (administrative.has(domain) || domain === 'settlement' && action !== 'list' ||
      domain === 'safety' && safetyAdmin.has(action) || domain === 'maintenance' && action === 'ack')) throw reject(403);
  if (!available || !scope) throw reject(503);
  const deviceId = grant.id;
  try {
    if (domain === 'limits') {
      if (!limits) throw reject(503);
      return limits.dispatch(deviceId, request, authorize);
    }
    if (domain === 'knowledge') {
      if (!knowledge) throw reject(503);
      return knowledge({grant, request, allowedIds, controlAccountIds, scope, summary});
    }
    if (domain === 'team' || domain === 'selection') {
      if (domain === 'selection' && (!selection || !center)) throw reject(503);
      if (domain === 'selection' && action === 'discover') {
        return await discover({request, directory: discoveryDirectory, selection, center, scope, summary, authorize});
      }
      if (domain === 'selection' && action === 'status') return selection.dispatch({request, authorize, center});
      if (domain === 'selection' && action === 'catalog' && prepareCatalog && hasFields(request, ['action'], [])) {
        if (!authorize()) throw reject(403);
        const {pending, running} = center.awemeRefreshStatus();
        if (!pending && !running) await prepareCatalog();
      }
      const failures = domain === 'selection' && (action === 'save' || action === 'refresh') ?
        await discoveryFailures(discoveryDirectory) : undefined;
      const full = summary(scope);
      if (!full) throw reject(503);
      if (domain === 'team') return team.dispatch(grant, request, full);
      return selection.dispatch({deviceId, request, summary: full, authorize, center, discoveryFailures: failures});
    }
    if (domain === 'safety') return await safetyFor().dispatch(grant.principal, request, {signal, authorize});
    const business = team.businessIds();
    if (domain === 'maintenance') {
      if (!maintenance) throw reject(503);
      if (!['list', 'ack'].includes(action)) throw reject(400);
      return await maintenance.dispatch({admin, deviceId, allowedIds, business, controlAccountIds, request});
    }
    if (!(domain === 'roster' ? ['list', 'save', 'remove', 'sync'] : ['list', 'repair']).includes(action)) throw reject(400);
    return await roster.dispatch({deviceId, allowedIds, business, domain, request, authorize, signal});
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause;
    const {status, publicMessage} = cause ?? {};
    const safe = typeof publicMessage === 'string' && /^[\p{Script=Han}，。！？、：；（）“”\d ]{1,128}$/u.test(publicMessage);
    throw new WorkspaceError(status, safe && status < 500 ? publicMessage : '');
  }
}
