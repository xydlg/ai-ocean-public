// Run locally with: node scripts/bench-report-directory.mjs
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createCompanyReportClients} from '../src/dashboard/classified-report-clients.mjs';
import {dashboardReports} from '../src/dashboard/report-routes.mjs';

const advertisers=Array.from({length:10_000},(_,i)=>({
  advertiserId:String(i+1),name:'测试账户',company:i%2?'orgbravo':'orgalpha',
}));
const urls=Array.from({length:500},(_,i)=>{
  const {company,advertiserId}=advertisers[(i*31)%advertisers.length];
  return new URL('http://localhost/api/reports/'+company+'/daily?advertiserId='+advertiserId+
    '&startDate=2026-11-25&endDate=2026-11-25');
});

async function measure(indexed) {
  let catalogReads=0,reportReads=0;
  const clients=createCompanyReportClients({
    async listClassifiedReportAccounts(){catalogReads++;return {advertisers,unclassifiedAdvertiserIds:[]};},
    async readReportRange(advertiserId){reportReads++;return {advertiserId};},
  },()=>0);
  const {accounts,close}=clients.directory;
  const reports=dashboardReports(clients,indexed?clients.directory:{accounts,close});
  const req={method:'GET'},res=new EventEmitter(),times=[];
  try {
    for (let round=0;round<=7;round++) {
      const start=performance.now();
      for (const url of urls) {
        const result=await reports.read(req,res,url);
        assert.equal(result.advertiserId,url.searchParams.get('advertiserId'));
      }
      if (round) times.push(performance.now()-start);
    }
  } finally { reports.close(); }
  assert.equal(catalogReads,1);
  assert.equal(reportReads,urls.length*8);
  return times.sort((a,b)=>a-b)[3];
}

const scanMs=await measure(false),indexedMs=await measure(true);
console.log(JSON.stringify({accounts:advertisers.length,queriesPerRound:urls.length,
  measuredRounds:7,medianScanMs:scanMs,medianIndexedMs:indexedMs,speedup:scanMs/indexedMs},null,2));
