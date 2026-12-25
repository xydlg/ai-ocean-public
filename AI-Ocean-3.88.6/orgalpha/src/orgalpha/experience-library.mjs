import {readTransaction} from '../runtime/transaction.mjs';
import {matureAdSession} from './ad-knowledge.mjs';
import {buildActionEvidence} from './experience-actions.mjs';
import {experiencePage} from './experience-catalog.mjs';
import {reviewPageLimit, validExperienceRequest, validSessionReviewRequest} from './experience-reader.mjs';
import {buildSessionReview} from './experience-review.mjs';
import {validateSessionReviews} from './experience-validation.mjs';

function publish(room, validation) {
  const {roomId, anchorId, awemeId, anchorName, accountIds, startedAt, endedAt, availableAt, orderAnalysis, mature,
    corrected, summary, lesson, nextCheck, stages, operatorSummary, aiSummary, limitations, costFen} = room;
  return {roomId, anchorId, awemeId, anchorName, accountIds, startedAt, endedAt, availableAt, orderAnalysis, mature,
    corrected, sessionSpendFen: orderAnalysis.spendFen, payments: orderAnalysis.count,
    summary, lesson, nextCheck, stages, operatorSummary, aiSummary, limitations, costFen, validation: {...validation,
      supportRoomIds: validation.supportRoomIds.slice(0, 50), againstRoomIds: validation.againstRoomIds.slice(0, 50)}};
}

function reviewPage({sessions, asOf, admin, request}) {
  const {roomId, awemeId, status, offset = 0, limit = reviewPageLimit} = request;
  const results = validateSessionReviews(sessions, asOf);
  const selected = sessions.filter(row => (!roomId || row.roomId === roomId) && (!awemeId || row.awemeId === awemeId) &&
    (!status || results.get(row.roomId)?.status === status)).reverse();
  const rows = selected.slice(offset, offset + limit).map(row => publish(row, results.get(row.roomId)));
  return {asOf, admin, source: 'ad', scope: 'room', rows, total: selected.length, truncated: offset + rows.length < selected.length};
}

export function createExperienceLibrary({db, now, operators, agents}) {
  return function read(full, accountIds, admin, request) {
    const patterns = request.action === 'experiencePatterns';
    if (!(patterns ? validExperienceRequest(request) : validSessionReviewRequest(request))) {
      throw Object.assign(new Error('请核对经验查询的筛选和分页参数'), {status: 400});
    }
    return readTransaction(db, () => {
      const asOf = now();
      const {visible, reference} = operators.history(full, accountIds, asOf, request, true);
      const timeline = visible.filter(row => !reference || patterns ||
        row.binding === reference.binding && row.anchorId === reference.anchorId);
      timeline.sort((a, b) => a.endedAt - b.endedAt || a.roomId.localeCompare(b.roomId));
      const groups = new Map();
      const sessions = timeline.map(room => {
        const group = groups.get(room.binding) ?? [];
        const previous = group.findLast(row => row.availableAt < room.startedAt && row.anchorId === room.anchorId);
        const decisions = patterns ? [] : agents.decisions(room);
        const review = buildSessionReview({room, previous, decisions, at: asOf});
        if (matureAdSession(room, asOf)) {
          group.push(room);
          groups.set(room.binding, group);
        }
        return {...room, ...review, hasOperatorLogs: room.episodes.length > 0, actions: buildActionEvidence(room)};
      });
      if (!patterns) operators.decorate(sessions, asOf, reference);
      const render = patterns ? experiencePage : reviewPage;
      return render({sessions, reference, asOf, request, admin});
    });
  };
}
