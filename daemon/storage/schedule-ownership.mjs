import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../pipelines/config.mjs";
import { deviceId, readRoutines } from "../routines/store.mjs";
import { UUID } from "./repository.mjs";

export function readScheduleDevice(file) {
  if (!fs.existsSync(file)) return null;
  const value = JSON.parse(fs.readFileSync(file, "utf8")).deviceId;
  return deviceId(value) ? value : null;
}

export async function scanScheduleOwnership({ repo, home, pipelineFile, hubDeviceId, replicaDeviceId, legacyBotsDir }) {
  const tasks = new Map();
  const errors = [];
  const setRoutine = (botId, routine) => {
    if (!UUID.test(routine.id ?? "")) return;
    const key = "routine:" + botId + "/" + routine.id;
    if (routine.enabled === true && routine.schedule?.type !== "manual" && deviceId(routine.schedulerDeviceId))
      tasks.set(key, { kind: "routine", botId, id: routine.id, schedulerDeviceId: routine.schedulerDeviceId });
    else tasks.delete(key);
  };
  if (legacyBotsDir && fs.existsSync(legacyBotsDir)) {
    try {
      if (!fs.lstatSync(legacyBotsDir).isDirectory()) throw new Error();
      for (const entry of fs.readdirSync(legacyBotsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
        const dir = path.join(legacyBotsDir, entry.name);
        if (!fs.lstatSync(path.join(dir, "routines.json"), { throwIfNoEntry: false })) continue;
        try {
          const bot = JSON.parse(fs.readFileSync(path.join(dir, "bot.json"), { encoding: "utf8", flag: fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY }));
          if (bot.status !== "archived") for (const routine of readRoutines(dir)) setRoutine(entry.name, routine);
        } catch { errors.push("LEGACY_ROUTINES_UNVERIFIED"); }
      }
    } catch { errors.push("LEGACY_ROUTINES_UNVERIFIED"); }
  }
  const { bots, jobs } = repo.scheduleDefinitions();
  const active = new Map(bots.map(({ id, status }) => [id, status]));
  for (const job of jobs) {
    const routine = JSON.parse(job.data);
    if (active.get(job.bot_id) === "active") setRoutine(job.bot_id, routine);
    else tasks.delete("routine:" + job.bot_id + "/" + routine.id);
  }
  try {
    const config = await loadConfig(pipelineFile, home, { includeDisabled: true });
    if (config?.enabled && deviceId(config.schedulerDeviceId)) {
      for (const pipeline of config.pipelines) {
        if (pipeline.enabled !== false) tasks.set("pipeline:" + pipeline.id, {
          kind: "pipeline", id: pipeline.id, botId: pipeline.botId, schedulerDeviceId: config.schedulerDeviceId,
        });
      }
    }
  } catch { errors.push("PIPELINE_SCHEDULES_UNVERIFIED"); }
  const hub = deviceId(hubDeviceId) ? hubDeviceId : null;
  const replica = deviceId(replicaDeviceId) ? replicaDeviceId : null;
  const schedules = [...tasks.values()];
  const blockedSchedules = schedules.filter((task) => task.schedulerDeviceId === replica);
  const orphanedSchedules = schedules.filter((task) => task.schedulerDeviceId === replica || task.schedulerDeviceId !== hub)
    .map((task) => ({ ...task, reason: task.schedulerDeviceId === replica || hub ? "NON_HUB_DEVICE" : "HUB_DEVICE_UNKNOWN" }));
  return { hubDeviceId: hub, orphanedSchedules, blockedSchedules,
    ...(errors.length ? { scheduleScanErrors: [...new Set(errors)] } : {}) };
}
