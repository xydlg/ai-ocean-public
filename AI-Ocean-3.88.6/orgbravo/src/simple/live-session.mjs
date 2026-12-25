import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {isId} from '../dashboard/managed-action-policy.mjs';

const evidence=Symbol('liveSessionEvidence');
const maxBytes=1024*1024;
const maxRecords=4096;
const earliestMs=Date.UTC(2000,0,1);
const timestamp=value=>Number.isSafeInteger(value) && value>=earliestMs && value<=8_640_000_000_000_000;
const platformId=value=>typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,179}$/u.test(value);

async function readSnapshot(path) {
  const file=await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat=await file.stat();
    if (!stat.isFile() || stat.uid!==process.getuid() || stat.nlink!==1 ||
        ![0o400,0o600].includes(stat.mode & 0o7777) || stat.size>maxBytes) return null;
    const {buffer,bytesRead}=await file.read(Buffer.alloc(stat.size+1));
    const after=await file.stat();
    if (bytesRead!==stat.size || after.size!==stat.size || after.mtimeMs!==stat.mtimeMs) return null;
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,bytesRead)));
  } finally { await file.close(); }
}

function accountObservation(snapshot,{company,accountId}) {
  if (!companies.includes(company) || !isId(accountId) || snapshot?.version!==1 ||
      !Array.isArray(snapshot.records) || snapshot.records.length>maxRecords) return null;

  let latest=null, latestLiveAt=0, knownEnd=null;
  for (const row of snapshot.records) {
    if (row?.company!==company || row.accountId!==accountId) continue;
    const {anchorIdentity,platformSessionId,startedAt,endedAt,platformAt}=row;
    if (!platformId(anchorIdentity) || !platformId(platformSessionId) ||
        !timestamp(startedAt) || !timestamp(platformAt) || platformAt<startedAt ||
        !Object.hasOwn(row,'endedAt') ||
        (endedAt!==null && (!timestamp(endedAt) || endedAt<=startedAt || endedAt>platformAt))) return null;
    if (latest && (latest.platformSessionId!==platformSessionId ||
        latest.anchorIdentity!==anchorIdentity || latest.startedAt!==startedAt)) return null;

    // Repeated observations can arrive out of order. A terminal observation and
    // a live observation from its end time onward disagree about the same broadcast.
    if (endedAt===null) latestLiveAt=Math.max(latestLiveAt,platformAt);
    else {
      if (knownEnd!==null && knownEnd!==endedAt) return null;
      knownEnd=endedAt;
    }
    if (!latest || platformAt>latest.platformAt) {
      latest={company,accountId,anchorIdentity,platformSessionId,startedAt,endedAt,platformAt};
    }
  }
  return knownEnd!==null && latestLiveAt>=knownEnd ? null : latest;
}

export async function captureLiveSessionEvidence(frame,path) {
  if (typeof path!=='string' || !isAbsolute(path) || frame?.source!=='oceanengine-browser') return;
  let snapshot;
  try { snapshot=await readSnapshot(path); }
  catch { return; }
  const observation=accountObservation(snapshot,frame);
  // Object spread preserves the process-local evidence. JSON round trips omit it.
  if (observation) Object.defineProperty(frame,evidence,{value:Object.freeze(observation),enumerable:true});
}

export function verifiedLiveEvent(frame,{now=Date.now()}={}) {
  if (frame?.source!=='oceanengine-browser' || !Object.hasOwn(frame,evidence) ||
      !timestamp(frame.completedAt) || !timestamp(now) || frame.completedAt>now) return null;
  const event=frame[evidence];
  if (event.company!==frame.company || event.accountId!==frame.accountId ||
      event.platformAt>frame.completedAt || now-event.platformAt>evidenceLifetimeMs) return null;
  return event;
}
