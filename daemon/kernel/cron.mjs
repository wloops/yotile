import { storageError } from '../storage/errors.mjs';

const invalid = () => storageError(400, '排程无效');
const limits = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
const minute = 60_000;

export function parseCron(expression) {
  if (typeof expression !== 'string' || expression.length > 160) throw invalid();
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw invalid();
  const sets = fields.map((field, index) => {
    const [min, max] = limits[index];
    const values = new Set();
    for (const term of field.split(',')) {
      const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(term);
      if (!match) throw invalid();
      const [, span, increment] = match;
      const step = Number(increment ?? 1);
      const [from, end] = span === '*' ? [min, max] : span.split('-').map(Number);
      const to = end ?? (increment ? max : from);
      if (from < min || to > max || from > to || step < 1 || step > max - min + 1) throw invalid();
      for (let value = from; value <= to; value += step) values.add(index === 4 && value === 7 ? 0 : value);
    }
    return values;
  });
  return { sets, anyDay: fields[2].startsWith('*'), anyWeekday: fields[4].startsWith('*') };
}

function formatter(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone || /^[+-]/.test(timeZone)) throw invalid();
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  } catch { throw invalid(); }
}

function wallTime(format, time) {
  const parts = Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
  const { year, month, day, hour, minute: m } = parts;
  return { month, day, hour, minute: m, weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    key: [year, month, day, hour, m].join(':') };
}

export function validateSchedule(schedule) {
  if (schedule?.type === 'cron') {
    parseCron(schedule.expression);
    formatter(schedule.timeZone);
    return { type: 'cron', expression: schedule.expression.trim(), timeZone: schedule.timeZone };
  }
  if (schedule?.type === 'once' && typeof schedule.at === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.test(schedule.at) &&
      Number.isFinite(Date.parse(schedule.at))) return { type: 'once', at: new Date(schedule.at).toISOString() };
  throw invalid();
}

export function calendarSlot(schedule, last, boundary, now) {
  if (schedule.type === 'once') {
    const slot = Date.parse(schedule.at);
    return !last && now >= slot ? slot : null;
  }
  const slot = Math.floor(now / minute) * minute;
  if (slot < boundary || slot <= last) return null;
  const { sets: [minutes, hours, days, months, weekdays], anyDay, anyWeekday } = parseCron(schedule.expression);
  const format = formatter(schedule.timeZone);
  const time = wallTime(format, slot);
  const day = days.has(time.day), weekday = weekdays.has(time.weekday);
  if (!minutes.has(time.minute) || !hours.has(time.hour) || !months.has(time.month) ||
      (anyDay || anyWeekday ? !(day && weekday) : !(day || weekday))) return null;
  // A repeated local minute at the end of daylight saving time is one slot.
  if (last) {
    const lastTime = wallTime(format, last);
    if (lastTime.key === time.key) return null;
  }
  return slot;
}
