import {createHash} from 'node:crypto';

export function attributionDigest(room, scope, analysis, samples) {
  const rows = samples.map(({accountId, at, fen}) => [accountId, at, fen])
    .sort(([left], [right]) => left.localeCompare(right));
  const {from, through, count, spendFen} = analysis;
  return createHash('sha256').update(JSON.stringify(['orgalpha', room.roomId, room.anchorId, room.awemeId,
    from, through, scope, count, spendFen, rows])).digest('hex');
}
