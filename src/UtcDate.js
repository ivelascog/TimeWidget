// Calendar arithmetic is always UTC, regardless of the browser's time zone.
// Duration objects keep the date-fns shape; numeric steps are milliseconds.
export function addUtc(date, duration, direction = 1) {
  if (typeof duration === "number") {
    return new Date(+date + direction * duration);
  }
  const result = new Date(+date);
  const months =
    direction *
    (Math.trunc(duration.years || 0) * 12 + Math.trunc(duration.months || 0));
  if (months) {
    const day = result.getUTCDate();
    result.setUTCDate(1);
    result.setUTCMonth(result.getUTCMonth() + months);
    const lastDay = new Date(+result);
    lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
    result.setUTCDate(Math.min(day, lastDay.getUTCDate()));
  }
  const days =
    Math.trunc(duration.weeks || 0) * 7 + Math.trunc(duration.days || 0);
  const seconds =
    Math.trunc(duration.hours || 0) * 3600 +
    Math.trunc(duration.minutes || 0) * 60 +
    Math.trunc(duration.seconds || 0);
  return new Date(+result + direction * (days * 86400000 + seconds * 1000));
}

// An estimate within one calendar unit is sufficient for the snap search.
export function differenceUtc(value, origin, unit) {
  if (unit === "years") return value.getUTCFullYear() - origin.getUTCFullYear();
  if (unit === "months") {
    return (
      (value.getUTCFullYear() - origin.getUTCFullYear()) * 12 +
      value.getUTCMonth() -
      origin.getUTCMonth()
    );
  }
  const milliseconds = {
    weeks: 604800000,
    days: 86400000,
    hours: 3600000,
    minutes: 60000,
    seconds: 1000,
  };
  return Math.trunc((+value - +origin) / milliseconds[unit]);
}
