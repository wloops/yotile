import { getYotileLocale, pickLocale, type YotileLocale } from "./i18n";

export type RoutineSchedule =
  | { type: "manual" }
  | { type: "interval"; intervalMinutes: number }
  | { type: "daily"; time: string }
  | { type: "weekly"; weekday: number; time: string }
  | { type: "cron"; expression: string; timeZone: string }
  | { type: "once"; at: string };

export type RoutineScope =
  | { type?: "single_project"; yotileProjectId: string; resourceId: string | null }
  | { type: "project_set"; projectIds: string[] }
  | { type: "space_read"; spaceId: string };

export interface RoutineInput {
  name: string;
  enabled: boolean;
  schedule: RoutineSchedule;
  schedulerDeviceId: string | null;
  projectScope: RoutineScope | null;
  prompt: string;
  execution: {
    provider: string;
    model: string;
    reasoningEffort: string | null;
    freshSession: boolean;
    silentWhenNoChange: boolean;
  };
  precheck: { module: string } | null;
}

export interface RoutineRun {
  id: string;
  startedAt: string;
  finishedAt: string;
  trigger: "scheduled" | "manual";
  status: "succeeded" | "skipped" | "failed";
  summary: string | null;
  threadId: string | null;
  error: string | null;
}

interface RoutineStatus {
  projectName: string | null;
  running: boolean;
  lastRun: RoutineRun | null;
  activeThreadId?: string | null;
  stateError?: string;
}

export interface Routine extends RoutineInput, RoutineStatus {
  id: string;
  recentRuns: RoutineRun[];
}

export interface RoutineOverview
  extends Pick<RoutineInput, "name" | "enabled" | "schedule" | "schedulerDeviceId">, RoutineStatus {
  botId: string;
  botName: string;
  id: string;
  isSchedulerHost: boolean;
  hasPrecheck: boolean;
}

export interface RoutineList {
  deviceId: string | null;
  routines: Routine[];
  projects: Array<{ id: string; name: string; resources: Array<{ id: string; name: string }> }>;
  precheckModules: string[];
  space?: { id: string; name: string } | null;
}

export function routineWeekdays(locale: YotileLocale = getYotileLocale()) {
  return [
    pickLocale("Sunday", "周日", locale),
    pickLocale("Monday", "周一", locale),
    pickLocale("Tuesday", "周二", locale),
    pickLocale("Wednesday", "周三", locale),
    pickLocale("Thursday", "周四", locale),
    pickLocale("Friday", "周五", locale),
    pickLocale("Saturday", "周六", locale),
  ];
}

export function routineScheduleLabel(
  schedule: RoutineSchedule,
  locale: YotileLocale = getYotileLocale(),
) {
  switch (schedule.type) {
    case "manual":
      return pickLocale("Manual", "手动", locale);
    case "interval":
      return (
        pickLocale("Every ", "每 ", locale) +
        schedule.intervalMinutes +
        pickLocale(" minutes", " 分钟", locale)
      );
    case "daily":
      return pickLocale("Daily at ", "每天 ", locale) + schedule.time;
    case "cron":
      return schedule.expression + " · " + schedule.timeZone;
    case "once":
      return (
        pickLocale("Once · ", "一次 · ", locale) + new Date(schedule.at).toLocaleString(locale)
      );
    case "weekly":
      return (
        pickLocale("Every ", "每", locale) +
        routineWeekdays(locale)[schedule.weekday] +
        " " +
        schedule.time
      );
  }
}
