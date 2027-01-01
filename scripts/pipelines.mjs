import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { T3ReceiptObserver, t3DatabasePath } from '../daemon/kernel/t3-receipt-observer.mjs';
import { createLocalT3Rpc } from '../daemon/kernel/t3-rpc.mjs';
import { configPath, loadConfig, validateRunOptions } from '../daemon/pipelines/config.mjs';
import { expandPath, fingerprint, PipelineError } from '../daemon/pipelines/core.mjs';
import { runPipelines } from '../daemon/pipelines/engine.mjs';
import { createLocalPipelineHandoff, summarizeRun } from '../daemon/pipelines/service.mjs';
import { createWorkspaceReader } from '../daemon/pipelines/workspace.mjs';
import { createProjectsStore } from '../daemon/projects-store.mjs';
import { createSpacesStore } from '../daemon/spaces-store.mjs';

const help = 'node scripts/pipelines.mjs [--once] [--dry-run] [--lookback-hours N] [--config PATH] [--pipeline ID]';

export async function main(args, dependencies = {}) {
  const { home = homedir(), env = process.env, output = console.log, configOverride, handoffRpc, ...runDependencies } = dependencies;
  let values;
  try {
    ({ values } = parseArgs({ args, options: { once: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      'lookback-hours': { type: 'string' }, config: { type: 'string' }, pipeline: { type: 'string' },
      help: { type: 'boolean', short: 'h' } } }));
  } catch { throw new PipelineError('CLI 参数无效，请使用 --help'); }
  if (values.help) { output(help); return; }
  const options = validateRunOptions({ dryRun: values['dry-run'],
    lookbackHours: values['lookback-hours'] === undefined ? undefined : Number(values['lookback-hours']) });
  const file = values.config === undefined ? configPath(home, env) : expandPath(values.config, home);
  const config = await loadConfig(file, home, { required: values.config !== undefined || env.YOTILE_BOTS_PIPELINES_CONFIG !== undefined, override: configOverride });
  if (!config) { output(JSON.stringify({ enabled: false })); return; }
  const root = resolve(env.YOTILE_BOTS_DIR ?? join(home, '.yotile/bots'));
  const localFile = resolve(env.YOTILE_BOTS_LOCAL_STATE ?? join(dirname(root), 'local.json'));
  const hostId = 'host:' + fingerprint(localFile);
  const getLocal = () => {
    const local = existsSync(localFile) ? JSON.parse(readFileSync(localFile, 'utf8')) : {};
    return { ...local, ...repo?.readRuntime('host_bindings', hostId) };
  };
  const projectStore = createProjectsStore({ root, spaceStore: createSpacesStore(root), getLocal, getSyncStatus: () => ({}) });
  const workspace = createWorkspaceReader({ root, home, getLocal, projectStore, checkAccess() {
    if (getLocal().memoryV1?.paused) throw new PipelineError('迁移期间已暂停流水线');
  } });
  const filename = env.YOTILE_BOTS_STORAGE === 'sqlite' ? t3DatabasePath(home, env) : join(home, '.t3/userdata/statev2.sqlite');
  const notify = createLocalPipelineHandoff({ publicRoot: root, projectStore, observer: new T3ReceiptObserver(filename),
    rpc: handoffRpc ?? createLocalT3Rpc({ home, filename, env }), botBinding: (id) => getLocal().bots?.[id],
    projectSessions: (id) => repo?.projectSessions(id, hostId) });
  let repo;
  if (env.YOTILE_BOTS_STORAGE === 'sqlite') {
    const { sqlitePath, sqliteMode } = await import('../daemon/storage/runtime.mjs');
    const { Repository } = await import('../daemon/storage/repository.mjs');
    const { SQLiteAdapter } = await import('../daemon/storage/sqlite-adapter.mjs');
    repo = new Repository(new SQLiteAdapter(sqlitePath(sqliteMode(env), env), { readOnly: true }));
  }
  let report;
  try {
    report = await runPipelines(config, { ...options, pipelineId: values.pipeline }, { home, env, root, workspace, notify, ...runDependencies });
  } finally {
    repo?.close();
  }
  const summary = summarizeRun(report);
  output(JSON.stringify(summary, null, 2));
  return summary;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await main(process.argv.slice(2));
    if (result?.results.some((item) => item.error || item.truncated)) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof PipelineError ? error.message : '流水线执行失败');
    process.exitCode = 1;
  }
}
