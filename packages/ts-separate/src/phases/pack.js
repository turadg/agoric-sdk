/**
 * @fileoverview npm pack delegation phase.
 *
 * Invokes `npm pack` in the shadow package root to create the tarball.
 *
 * Defaults to --ignore-scripts for safety.
 * Lifecycle scripts can be enabled via explicit flag.
 *
 * @module
 */

import { spawn } from 'node:child_process';
import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Run npm pack and capture output.
 *
 * @param {string} cwd - Working directory (shadow package root)
 * @param {boolean} allowScripts - Whether to allow lifecycle scripts
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
function runNpmPack(cwd, allowScripts) {
  return new Promise((resolve) => {
    const args = ['pack'];

    if (!allowScripts) {
      args.push('--ignore-scripts');
    }

    const proc = spawn('npm', args, {
      cwd,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    /** @type {string[]} */
    const stdoutChunks = [];
    /** @type {string[]} */
    const stderrChunks = [];

    proc.stdout.on('data', (chunk) => {
      stdoutChunks.push(chunk.toString());
    });

    proc.stderr.on('data', (chunk) => {
      stderrChunks.push(chunk.toString());
    });

    proc.on('close', (code) => {
      resolve({
        code: code ?? 1,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
      });
    });

    proc.on('error', (err) => {
      resolve({
        code: 1,
        stdout: '',
        stderr: err.message,
      });
    });
  });
}

/**
 * Find the generated tarball in a directory.
 *
 * npm pack creates a tarball with a name based on the package name and version.
 *
 * @param {string} dir - Directory to search
 * @returns {Promise<string | null>} Filename of the tarball, or null if not found
 */
async function findTarball(dir) {
  const entries = await readdir(dir);

  for (const entry of entries) {
    if (entry.endsWith('.tgz')) {
      return entry;
    }
  }

  return null;
}

/**
 * Invoke npm pack in the shadow package root.
 *
 * @param {string} shadowRoot - Absolute path to shadow package root
 * @param {string} outputDir - Absolute path to output directory (where to move tarball)
 * @param {boolean} allowScripts - Whether to allow lifecycle scripts
 * @returns {Promise<import('../types.js').PackResult>}
 * @throws {Error} If npm pack fails
 */
export async function invokeNpmPack(shadowRoot, outputDir, allowScripts) {
  const result = await runNpmPack(shadowRoot, allowScripts);

  if (result.code !== 0) {
    const errorOutput = result.stderr || result.stdout || 'Unknown error';
    throw new Error(`npm pack failed with exit code ${result.code}:\n${errorOutput}`);
  }

  // Find the generated tarball
  const tarballName = await findTarball(shadowRoot);
  if (!tarballName) {
    throw new Error('npm pack succeeded but no tarball was found');
  }

  // Move tarball to output directory if different from shadow root
  const sourcePath = join(shadowRoot, tarballName);
  const destPath = join(outputDir, tarballName);

  if (sourcePath !== destPath) {
    await rename(sourcePath, destPath);
  }

  return {
    tarballPath: destPath,
    tarballName,
  };
}
