import {createHmac, hash} from 'node:crypto';
import {adviceStorage} from '../orgalpha/src/orgalpha/advice.mjs';
import {backupKnowledge} from '../orgalpha/src/orgalpha/knowledge-backup.mjs';

const digest = data => hash('sha256', data);

export async function oldDirectory(options, versions, complete, kind) {
  const {scope, db, send, signal} = options;
  await backupKnowledge(options);
  const legacy = (...values) => createHmac('sha256', Buffer.from(scope, 'hex')).update(JSON.stringify(values)).digest('hex');
  const records = adviceStorage(legacy('knowledge', 1)), headers = adviceStorage(legacy('mirror', 1));
  const owner = legacy('owner'), subject = legacy(kind, 'current');
  let previous = '', packet, payload;
  for (let version = 1; version <= versions; version++) {
    payload = records.seal(JSON.stringify([owner, kind, subject, '', '']), version, {asOf: version});
    const entries = [[1, kind, subject, '', '', version, payload.length, complete]];
    const header = headers.seal([previous, 1, digest(payload)], version, entries);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(header.length);
    const data = Buffer.concat([size, header, payload]);
    packet = {action: 'mirrorPut', version, hash: digest(data), previous, rows: 1,
      offset: 0, size: data.length, data: data.toString('base64')};
    await send(packet, signal);
    previous = packet.hash;
  }
  db.prepare("INSERT INTO learning_log VALUES(1,?,?,?,'','',?,?)").run(owner, kind, subject, versions, payload);
  db.prepare("INSERT INTO learning_latest VALUES(?,?,?,'','',1)").run(owner, kind, subject);
  db.prepare('INSERT INTO learning_backup VALUES(?,?,?,1,1,NULL)').run(owner, versions, previous);
  db.prepare('INSERT INTO learning_backup_proof VALUES(?,?)').run(owner, legacy('mirror', 2, versions, previous, 1, 1));
  return {owner, packet};
}
