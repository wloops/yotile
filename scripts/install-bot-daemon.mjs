import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const daemon = path.resolve(import.meta.dirname, "../daemon/yotile-bot-daemon.mjs");
const nodeBin = fs.realpathSync(process.execPath);
const botsDir = path.resolve(
  process.env.YOTILE_BOTS_DIR ?? path.join(os.homedir(), ".yotile/bots"),
);
const botsPort = process.env.YOTILE_BOTS_PORT ?? "28426";
const action = (process.argv[2] ?? "install").replace(/^--/, "");

if (process.platform === "linux") {
  const unitName = "yotile-bot-daemon.service";
  const folder = path.join(os.homedir(), ".config/systemd/user");
  const filename = path.join(folder, unitName);
  const ctl = (...args) => {
    const result = spawnSync("systemctl", ["--user", ...args], { stdio: "inherit" });
    if (result.status !== 0) throw new Error("systemctl --user " + args[0] + " 失败");
  };
  const active = () =>
    spawnSync("systemctl", ["--user", "is-active", "--quiet", unitName], { stdio: "ignore" })
      .status === 0;

  switch (action) {
    case "install": {
      fs.mkdirSync(folder, { recursive: true });
      const unit = [
        "[Unit]",
        "Description=Yotile Bots Local Companion Daemon",
        "After=network-online.target",
        "",
        "[Service]",
        "Type=simple",
        `ExecStart=${JSON.stringify(nodeBin)} ${JSON.stringify(daemon)}`,
        `Environment=YOTILE_BOTS_DIR=${JSON.stringify(botsDir)}`,
        `Environment=YOTILE_BOTS_PORT=${botsPort}`,
        `Environment=PATH=${JSON.stringify(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin")}`,
        "Restart=on-failure",
        "RestartSec=2",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n");
      fs.writeFileSync(filename + ".tmp", unit, { mode: 0o644 });
      fs.renameSync(filename + ".tmp", filename);
      ctl("daemon-reload");
      ctl("enable", "--now", unitName);
      ctl("restart", unitName);
      break;
    }
    case "start":
      ctl("start", unitName);
      break;
    case "stop":
      if (active()) ctl("stop", unitName);
      break;
    case "uninstall":
      if (active()) ctl("stop", unitName);
      spawnSync("systemctl", ["--user", "disable", unitName], { stdio: "ignore" });
      fs.rmSync(filename, { force: true });
      spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
      break;
    case "status":
      console.log(active() ? "running (systemd --user)" : "stopped");
      break;
    default:
      throw new Error("参数：install | start | stop | status | --uninstall");
  }
} else if (process.platform === "darwin") {
  const label = "dev.yotile.bot-daemon";
  const domain = "gui/" + process.getuid();
  const service = domain + "/" + label;
  const folder = path.join(os.homedir(), "Library/LaunchAgents");
  const filename = path.join(folder, label + ".plist");
  const log = path.join(os.homedir(), "Library/Logs/YotileBots");
  const ctl = (...args) => {
    const result = spawnSync("launchctl", args, { stdio: "inherit" });
    if (result.status !== 0) throw new Error("launchctl " + args[0] + " 失败");
  };
  const loaded = () =>
    spawnSync("launchctl", ["print", service], { stdio: "ignore" }).status === 0;
  const stop = () => {
    if (!loaded()) return;
    ctl("bootout", service);
    const deadline = Date.now() + 3000;
    while (loaded() && Date.now() < deadline)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  };
  const escape = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const entry = (s) => "<string>" + escape(s) + "</string>";

  switch (action) {
    case "install": {
      fs.mkdirSync(folder, { recursive: true });
      fs.mkdirSync(log, { recursive: true });
      const env = Object.entries({ YOTILE_BOTS_DIR: botsDir, YOTILE_BOTS_PORT: botsPort })
        .map(([k, v]) => "<key>" + k + "</key>" + entry(v))
        .join("");
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        "<key>Label</key>" + entry(label),
        "<key>ProgramArguments</key><array>" + entry(nodeBin) + entry(daemon) + "</array>",
        "<key>EnvironmentVariables</key><dict>" + env + "</dict>",
        "<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>",
        "<key>StandardOutPath</key>" + entry(path.join(log, "daemon.log")),
        "<key>StandardErrorPath</key>" + entry(path.join(log, "daemon.err")),
        "</dict></plist>",
      ].join("\n");
      fs.writeFileSync(filename + ".tmp", xml, { mode: 0o644 });
      fs.renameSync(filename + ".tmp", filename);
      stop();
      spawnSync("launchctl", ["enable", service], { stdio: "ignore" });
      ctl("bootstrap", domain, filename);
      break;
    }
    case "start":
      if (!loaded()) ctl("bootstrap", domain, filename);
      break;
    case "stop":
      stop();
      break;
    case "uninstall":
      stop();
      fs.rmSync(filename, { force: true });
      break;
    case "status":
      console.log(loaded() ? "running (launchd)" : "stopped");
      break;
    default:
      throw new Error("参数：install | start | stop | status | --uninstall");
  }
} else {
  throw new Error("仅支持 macOS (launchd) 与 Linux (systemd --user)，其他系统可直接运行 node daemon/yotile-bot-daemon.mjs");
}
