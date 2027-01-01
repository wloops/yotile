import { calendarSlot } from "../kernel/cron.mjs";

export const isSchedulerHost = (routine, deviceId) => Boolean(deviceId &&
  routine.schedulerDeviceId === deviceId && routine.schedule.type !== "manual");

// Return one slot. Old slots and elapsed intervals never form a backlog.
export function dueSlot(routine, record, at) {
  const { schedule } = routine;
  const boundary = Date.parse(routine.updatedAt);
  const last = record?.scheduledAt ?? 0;
  const now = at.getTime();
  if (schedule.type === "cron" || schedule.type === "once") return calendarSlot(schedule, last, boundary, now);
  if (schedule.type === "interval") {
    const interval = schedule.intervalMinutes * 60_000;
    const anchor = Math.max(boundary, last);
    const slot = anchor + Math.floor((now - anchor) / interval) * interval;
    return slot > anchor && now - slot < 60_000 ? slot : null;
  }
  if (schedule.type === "manual" || (schedule.type === "weekly" && at.getDay() !== schedule.weekday)) return null;
  const [hour, minute] = schedule.time.split(":").map(Number);
  if (at.getHours() !== hour || at.getMinutes() !== minute) return null;
  // Preserve the actual offset of this minute. On a repeated fall-back minute the
  // persisted local calendar date suppresses the second copy.
  const slot = now - at.getSeconds() * 1000 - at.getMilliseconds();
  if (slot < boundary || slot <= last || (last && new Date(last).toDateString() === at.toDateString())) return null;
  return slot;
}

export function createScheduler(tick, { log }) {
  let pending, queued, closed = false;
  function refresh() {
    if (closed) return;
    if (pending) {
      queued = true;
      return;
    }
    pending = Promise.resolve().then(() => closed ? undefined : tick()).catch((error) => log(error.message)).finally(() => {
      pending = undefined;
      if (queued) {
        queued = false;
        refresh();
      }
    });
  }
  const timer = setInterval(refresh, 15_000).unref();
  refresh();
  return { refresh, close() { closed = true; clearInterval(timer); } };
}
