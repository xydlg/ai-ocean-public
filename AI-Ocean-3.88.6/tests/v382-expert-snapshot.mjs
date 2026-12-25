import {expertAudience, expertOrigin} from '../core/src/company/expert-scope.mjs';

export function expertSnapshot(company, version, room, items, knowledgeAccountIds) {
  const origin = expertOrigin(company, version, room);
  return {company, version, audience: expertAudience(company, version, knowledgeAccountIds), items: items.map(item => {
    if (!item) return item;
    const {token, ...check} = item;
    return {...check, origins: [{origin, token}]};
  })};
}
