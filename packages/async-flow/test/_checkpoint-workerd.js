/**
 * @file Run a checkpoint scenario as a sequence of fresh workerd processes.
 *
 * The same phases as `_checkpoint-worker.js` run in a Cloudflare workerd
 * isolate. Each phase starts a new `workerd serve` process, posts the state
 * to it, and kills it once it responds.
 *
 * workerd lets code be evaluated from strings only while the worker starts
 * (module top level), not while it handles a request. So the worker
 * evaluates each guest in a fresh SES Compartment at startup, as the Node
 * host does per world, and each phase uses those guests.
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

/** Guest sources by tag, from every scenario. */
const guestModuleSource = () => {
  /** @type {Map<string, string>} */
  const byTag = new Map();
  for (const { tag, guestSource, activations } of Object.values(scenarios)) {
    for (const spec of activations ?? [{ tag, guestSource }]) {
      byTag.set(spec.tag, spec.guestSource);
    }
  }
  return `export const guestSources = ${JSON.stringify(
    Object.fromEntries(byTag),
    null,
    2,
  )};\n`;
};

const entrySource = `
import '@endo/init/debug.js';
import { runPhase } from './_checkpoint-phase.js';
import { guestSources } from 'checkpoint-guests';

// Startup is the only time workerd allows evaluating strings.
const guestFuncs = Object.fromEntries(
  Object.entries(guestSources).map(([tag, source]) => [
    tag,
    new Compartment().evaluate(source),
  ]),
);
const tryEval = thunk => {
  try {
    return thunk();
  } catch (err) {
    return \`\${err.name}: \${err.message}\`;
  }
};
const atStartup = {
  guestSeesFetch: new Compartment().evaluate('typeof fetch'),
  compartmentEvaluate: tryEval(() => new Compartment().evaluate('1 + 1')),
};

let isolateId;
export default {
  async fetch(request) {
    // Random values are not allowed at module scope in workerd.
    isolateId ||= 'workerd:' + crypto.randomUUID();
    const url = new URL(request.url);
    if (url.searchParams.has('probe')) {
      const atRequest = {
        compartmentEvaluate: tryEval(() => new Compartment().evaluate('1 + 1')),
      };
      return new Response(JSON.stringify({ atStartup, atRequest }));
    }
    const scenarioName = url.searchParams.get('scenario');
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
 * Start `workerd serve`, post one request, and kill the process.
 *
 * @param {string} workerd path to the workerd binary
 * @param {string} dir
 * @param {string} query
 * @param {any} body
 */
const requestOnce = async (workerd, dir, query, body) => {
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
      `http://127.0.0.1:${port}/?${query}`,
      { method: 'POST', body: JSON.stringify(body) },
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
      state = await requestOnce(workerd, dir, `scenario=${scenario}`, {
        state,
        opts,
      });
      if (state.done) return state;
    }
    throw Error(`${scenario} did not finish`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Where workerd allows a Compartment to evaluate: at startup and while
 * handling a request.
 *
 * @param {string} workerd path to the workerd binary
 */
export const probeWorkerdEvaluation = async workerd => {
  const dir = await mkdtemp(join(tmpdir(), 'async-flow-workerd-'));
  try {
    await buildWorker(dir);
    return await requestOnce(workerd, dir, 'probe', {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
