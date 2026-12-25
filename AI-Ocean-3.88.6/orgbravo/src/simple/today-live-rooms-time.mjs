const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});

export const todayLiveRoomsTtlMs = 15 * 60_000;
export const beijingDay = at => calendar.format(at);
export const beijingMidnight = day => Date.parse(`${day}T00:00:00+08:00`);
