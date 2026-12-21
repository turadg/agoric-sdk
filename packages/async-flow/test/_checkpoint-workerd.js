/**
 * @file Run a checkpoint scenario as a sequence of fresh workerd processes.
 *
 * The same phases as `_checkpoint-worker.js` run in a Cloudflare workerd
 * isolate. Each phase starts a new `workerd serve` process, posts the state
 * to it, and kills it once it responds. workerd forbids evaluating strings,
 * so guests are bundled as module functions instead of being evaluated in a
 * Compartment.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { scenarios } from './_checkpoint-scenarios.js';

const testDir = fileURLToPath(new URL('.', import.meta.url));

/** Bundled guests by tag, from every scenario's guest sources. */
const guestModuleSource = () => {
  /** @type {Map<string, string>} */
  const byTag = new Map();
  for (const { tag, guestSource, activations } of Object.values(scenarios)) {
    for (const spec of activations ?? [{ tag, guestSource }]) {
      byTag.set(spec.tag, spec.guestSource);
    }
  }
  const entries = [...byTag].map(
    ([tag, source]) => `  ${JSON.stringify(tag)}: ${source},`,
  );
  return `export const guestFuncs = {\n${entries.join('\n')}\n};\n`;
};

const entrySource = `
import '@endo/init/debug.js';
import { runPhase } from './_checkpoint-phase.js';
import { guestFuncs } from 'checkpoint-guests';

let isolateId;
export default {
  async fetch(request) {
    // Random values are not allowed at module scope in workerd.
    isolateId ||= 'workerd:' + crypto.randomUUID();
    const scenarioName = new URL(request.url).searchParams.get('scenario');
    const { state, opts } = await request.json();
    return new Promise(resolve => {
      void runPhase({
        scenarioName,
        state,
        opts,
        processId: isolateId,
        guestFuncs,
        endProcess: (s, code) =>
          resolve(new Response(JSON.stringify(s), { status: code ? 500 : 200 })),
      });
    });
  },
};
`;

const configSource = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .w) ],
  sockets = [ (name = "http", address = "127.0.0.1:0", http = (), service = "main") ],
);
const w :Workerd.Worker = (
  modules = [ (name = "worker.js", esModule = embed "worker.js") ],
  compatibilityDate = "2026-12-01",
);
`;

/** @param {string} dir */
const buildWorker = async dir => {
  await build({
    stdin: { contents: entrySource, resolveDir: testDir, loader: 'js' },
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    outfile: join(dir, 'worker.js'),
    logLevel: 'error',
    plugins: [
      {
        name: 'checkpoint-guests',
        setup(b) {
          b.onResolve({ filter: /^checkpoint-guests$/ }, () => ({
            path: 'checkpoint-guests',
            namespace: 'checkpoint-guests',
          }));
          b.onLoad({ filter: /.*/, namespace: 'checkpoint-guests' }, () => ({
            contents: guestModuleSource(),
            loader: 'js',
          }));
        },
      },
    ],
  });
  await writeFile(join(dir, 'config.capnp'), configSource);
};

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = /** @type {import('node:net').AddressInfo} */ (
        server.address()
      );
      server.close(() => resolve(port));
    });
  });

/**
 * Start `workerd serve`, post one phase, and kill the process.
 *
 * @param {string} workerd path to the workerd binary
 * @param {string} dir
 * @param {string} scenario
 * @param {any} state
 * @param {any} opts
 */
const runOnePhase = async (workerd, dir, scenario, state, opts) => {
  const port = await freePort();
  const child = spawn(
    workerd,
    ['serve', 'config.capnp', '--socket-addr', `http=127.0.0.1:${port}`],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const exited = new Promise(resolve => child.on('exit', resolve));
  try {
    let output = '';
    await new Promise((resolve, reject) => {
      const onData = chunk => {
        output += chunk;
        if (output.includes('Listening on')) resolve(undefined);
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('exit', code =>
        reject(Error(`workerd exited ${code} before listening:\n${output}`)),
      );
    });
    const response = await fetch(
      `http://127.0.0.1:${port}/?scenario=${scenario}`,
      { method: 'POST', body: JSON.stringify({ state, opts }) },
    );
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw Error(`workerd ${response.status}: ${text}\n${output}`);
    }
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
};

/**
 * @param {string} workerd path to the workerd binary
 * @param {string} scenario
 * @param {object} [opts] as for `runScenario`
 */
export const runScenarioInWorkerd = async (workerd, scenario, opts = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'async-flow-workerd-'));
  try {
    await buildWorker(dir);
    /** @type {any} */
    let state = {
      phase: 0,
      checkpoint: null,
      records: {
        invocations: {},
        ops: {},
        nextOp: 1,
        nextSettledSeq: 1,
        effects: {},
      },
      processes: [],
      done: false,
    };
    for (let i = 0; i < 10; i += 1) {
      state = await runOnePhase(workerd, dir, scenario, state, opts);
      if (state.done) return state;
    }
    throw Error(`${scenario} did not finish`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
