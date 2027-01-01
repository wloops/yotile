import fs from 'node:fs';
import path from 'node:path';
import { runCommand } from '../pipelines/t3.mjs';
import { storageError } from '../storage/errors.mjs';

const unavailable = () => storageError(503, '本机 T3 控制接口不可用');

export function createLocalT3Rpc({ home, filename, env = process.env, exec = runCommand, Socket = WebSocket }) {
  const dataDir = path.dirname(filename), base = path.dirname(dataDir);
  const executable = env.YOTILE_ROUTINES_T3_EXECUTABLE ??
    [path.join(home, '.local/bin/t3'), path.join(home, '.t3/bin/t3')].find(fs.existsSync) ?? 't3';
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/^YOTILE_BOTS_(?:HUB_TOKEN|PROJECT_TOKENS)$/.test(name)));
  const cli = (args, options) => exec(executable, [...args, '--base-dir', base], { ...options, env: childEnv });
  function localUrl() {
    const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'server-runtime.json'), 'utf8'));
    if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535) throw unavailable();
    return 'ws://127.0.0.1:' + state.port + '/ws?orchestrationProtocol=2';
  }
  async function call(tag, payload, beforeSend = (send) => send()) {
    let session;
    try {
      const url = localUrl();
      const extraScope = tag === 'scheduledTasks.setEnabled' ? ['--scope', 'settings:write'] :
        tag === 'assets.persistChatAttachments' ? ['--scope', 'filesystem:write'] : [];
      session = JSON.parse(await cli(['auth', 'session', 'issue', '--scope', 'orchestration:operate', '--scope', 'orchestration:read',
        ...extraScope, '--ttl', '2m', '--label', 'Yotile daemon', '--json'], { cwd: home }));
      if (typeof session.token !== 'string' || !session.token) throw unavailable();
      return await new Promise((resolve, reject) => {
        const id = '0';
        const socket = new Socket(url, { protocols: [], headers: { Authorization: 'Bearer ' + session.token } });
        let done = false;
        const timer = setTimeout(() => finish(reject, unavailable()), 20_000).unref();
        function finish(settle, value) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          socket.close();
          settle(value);
        }
        socket.addEventListener('open', async () => {
          try {
            await beforeSend(() => {
              if (done || socket.readyState !== 1) throw unavailable();
              socket.send(JSON.stringify({ _tag: 'Request', id, tag, payload, headers: [] }));
            });
          } catch (error) { finish(reject, error); }
        }, { once: true });
        socket.addEventListener('message', ({ data }) => {
          let response;
          try { response = JSON.parse(data); } catch { finish(reject, unavailable()); return; }
          for (const item of Array.isArray(response) ? response : [response]) {
            if (item._tag === 'Exit' && String(item.requestId) === id) {
              if (item.exit?._tag === 'Success') finish(resolve, item.exit.value);
              else finish(reject, storageError(502, 'T3 拒绝控制请求'));
            } else if (item._tag === 'Defect') finish(reject, unavailable());
          }
        });
        socket.addEventListener('close', () => finish(reject, unavailable()), { once: true });
        socket.addEventListener('error', () => finish(reject, unavailable()), { once: true });
      });
    } catch (error) { throw error.status ? error : unavailable(); }
    finally {
      if (typeof session?.sessionId === 'string') void cli(['auth', 'session', 'revoke', session.sessionId], { cwd: home }).catch(() => {});
    }
  }
  return { call, cli, environmentId: () => fs.readFileSync(path.join(dataDir, 'environment-id'), 'utf8').trim() };
}
