const maxId = '9223372036854775807';

export const isMarketingNumericId = value => typeof value === 'string' && /^[1-9]\d{0,18}$/u.test(value) &&
  (value.length < maxId.length || value <= maxId);

export const isMarketingReference = value => typeof value === 'string' && value.length > 0 && value.length <= 160 &&
  value === value.trim() && !/[\u0000-\u001f]/u.test(value);
