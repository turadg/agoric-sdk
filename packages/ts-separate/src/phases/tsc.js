/**
 * @fileoverview TypeScript compiler invocation phase.
 *
 * Invokes tsc to generate .d.ts declaration files.
 *
 * tsc is invoked with:
 * - emitDeclarationOnly (no JS output)
 * - outDir pointing to shadow root
 * - no project orchestration (--build is not used)
 *
 * @module
 */

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { readdir, stat } from 'node:fs/promises';

/**
 * Find the tsc binary to use.
 *
 * Resolution order:
 * 1. Local node_modules/.bin/tsc (relative to package root)
 * 2. Global tsc via PATH
 *
 * @param {string} packageRoot - Absolute path to package root
 * @returns {Promise<string>} Path to tsc binary
 * @throws {Error} If tsc is not found
 */
async function findTsc(packageRoot) {
  // Try local node_modules first
  const localTsc = join(packageRoot, 'node_modules', '.bin', 'tsc');
  const localStat = await stat(localTsc).catch(() => null);
  if (localStat) {
    return localTsc;
  }

  // Try parent directories (for monorepo setups)
  let currentDir = dirname(packageRoot);
  while (currentDir !== dirname(currentDir)) {
    const parentTsc = join(currentDir, 'node_modules', '.bin', 'tsc');
    const parentStat = await stat(parentTsc).catch(() => null);
    if (parentStat) {
      return parentTsc;
    }
    currentDir = dirname(currentDir);
  }

  // Fall back to global tsc (will use PATH)
  return 'tsc';
}

/**
 * Run tsc and capture output.
 *
 * @param {string} tscPath - Path to tsc binary
 * @param {string[]} args - Command line arguments
 * @param {string} cwd - Working directory
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
function runTsc(tscPath, args, cwd) {
  return new Promise((resolve) => {
    const proc = spawn(tscPath, args, {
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
 * Recursively find all .d.ts files in a directory.
 *
 * @param {string} dir - Directory to search
 * @returns {Promise<string[]>} Absolute paths to .d.ts files
 */
async function findDtsFiles(dir) {
  /** @type {string[]} */
  const results = [];

  const dirStat = await stat(dir).catch(() => null);
  if (!dirStat || !dirStat.isDirectory()) {
    return results;
  }

  const entries = await readdir(dir, { withFileTypes: true });

  // Sort for deterministic ordering
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await findDtsFiles(fullPath);
      results.push(...nested);
    } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
      results.push(fullPath);
    }
  }

  return results;
}

/**
 * Invoke tsc to generate .d.ts files.
 *
 * @param {string} packageRoot - Absolute path to source package root
 * @param {string} tsconfigPath - Absolute path to tsconfig.json
 * @param {string} outputDir - Absolute path to output directory
 * @returns {Promise<import('../types.js').TscResult>}
 */
export async function invokeTsc(packageRoot, tsconfigPath, outputDir) {
  const tscPath = await findTsc(packageRoot);

  // Build tsc arguments
  // We use CLI flags to override tsconfig settings for our specific needs
  const args = [
    '--project', tsconfigPath,
    '--outDir', outputDir,
    '--emitDeclarationOnly',
    '--declaration',
    // Disable incremental to ensure clean output
    '--incremental', 'false',
    // Don't generate source maps for declarations
    '--declarationMap', 'false',
  ];

  const result = await runTsc(tscPath, args, packageRoot);

  if (result.code !== 0) {
    const errorOutput = result.stderr || result.stdout || 'Unknown error';
    return {
      success: false,
      dtsFiles: [],
      error: `tsc failed with exit code ${result.code}:\n${errorOutput}`,
    };
  }

  // Find generated .d.ts files
  const dtsFiles = await findDtsFiles(outputDir);

  return {
    success: true,
    dtsFiles,
  };
}
