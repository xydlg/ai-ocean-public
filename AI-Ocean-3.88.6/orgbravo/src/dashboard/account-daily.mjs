import {readReportRange} from './report-client.mjs';

export async function fetchDaily(accountId,date,options) {
  const {days,totals} = await readReportRange(accountId,date,date,options);
  return days.length ? totals : null;
}
