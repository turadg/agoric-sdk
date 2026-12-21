import test from 'ava';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const swingsetModule = /(^|\/)(vow\/vat\.js|internal\/src\/upgrade-api\.js)$/;

/** @param {string} entry */
const swingsetInputs = async entry => {
  const { metafile } = await build({
    entryPoints: [fileURLToPath(new URL(`../${entry}`, import.meta.url))],
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'silent',
  });
  return Object.keys(metafile.inputs).filter(input =>
    swingsetModule.test(input),
  );
};

test('basic.js loads no SwingSet code', async t => {
  t.deepEqual(await swingsetInputs('basic.js'), []);
});

test('vat.js and index.js load the SwingSet defaults', async t => {
  for (const entry of ['vat.js', 'index.js']) {
    // eslint-disable-next-line no-await-in-loop
    t.is((await swingsetInputs(entry)).length, 2, `${entry}`);
  }
});
