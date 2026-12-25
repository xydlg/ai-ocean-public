// captureApiSample preserves the report client's Retry-After in each dimension's error.
export function reportRetryDelayMs(frame) {
  let delay=0;
  for (const edition of Object.values(frame.editionReports ?? {})) {
    for (const message of Object.values(edition?.errors ?? {})) {
      const match=typeof message==='string' && /^巨量报表请求过于频繁，请在 (\d{1,5}) 秒后重试$/u.exec(message);
      if (match) delay=Math.max(delay,Number(match[1])*1000);
    }
  }
  return delay;
}
