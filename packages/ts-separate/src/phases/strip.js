/**
 * @fileoverview Type stripping phase.
 *
 * Strips TypeScript types from source files using Node's built-in
 * type stripping (available via --experimental-strip-types).
 *
 * This phase ONLY strips types - it does not rewrite imports.
 * Import rewriting is handled separately by the rewrite phase.
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import { relative, dirname, basename } from 'node:path';

// Node 22+ includes built-in type stripping via module.stripTypeScriptTypes
// We use dynamic import to handle availability

/** @type {((code: string, options?: object) => string) | null} */
let stripTypeScriptTypes = null;

/**
 * Initialize the type stripper.
 * Must be called before stripFile.
 *
 * @returns {Promise<void>}
 * @throws {Error} If type stripping is not available
 */
export async function initStrip() {
  if (stripTypeScriptTypes) {
    return;
  }

  try {
    // Node 22.6+ provides this in 'node:module'
    const nodeModule = await import('node:module');
    if (typeof nodeModule.stripTypeScriptTypes === 'function') {
      stripTypeScriptTypes = nodeModule.stripTypeScriptTypes;
      return;
    }
  } catch {
    // Fall through to error
  }

  throw new Error(
    'Node.js type stripping is not available. ' +
    'ts-separate requires Node.js 22.6+ with --experimental-strip-types support.'
  );
}

/**
 * Compute the output path for a TypeScript file.
 *
 * @param {string} sourcePath - Absolute path to .ts file
 * @param {string} packageRoot - Absolute path to package root
 * @returns {string} Relative output path with .js extension
 */
export function computeOutputPath(sourcePath, packageRoot) {
  const relativePath = relative(packageRoot, sourcePath);
  const dir = dirname(relativePath);
  const base = basename(relativePath, '.ts');
  const outputFile = `${base}.js`;

  if (dir === '.') {
    return outputFile;
  }
  return `${dir}/${outputFile}`;
}

/**
 * Strip types from a single TypeScript file.
 *
 * @param {string} sourcePath - Absolute path to .ts file
 * @param {string} packageRoot - Absolute path to package root
 * @returns {Promise<import('../types.js').StrippedFile>}
 * @throws {Error} If the file contains non-erasable syntax
 */
export async function stripFile(sourcePath, packageRoot) {
  if (!stripTypeScriptTypes) {
    throw new Error('Type stripper not initialized. Call initStrip() first.');
  }

  const sourceCode = await readFile(sourcePath, 'utf-8');
  const outputPath = computeOutputPath(sourcePath, packageRoot);

  try {
    const stripped = stripTypeScriptTypes(sourceCode, {
      mode: 'strip',
      sourceUrl: sourcePath,
    });

    return {
      sourcePath,
      outputPath,
      content: stripped,
    };
  } catch (e) {
    const error = /** @type {Error} */ (e);
    throw new Error(
      `Failed to strip types from ${sourcePath}: ${error.message}\n` +
      `This file may contain TypeScript syntax that cannot be erased. ` +
      `Ensure all syntax is compatible with Node's --experimental-strip-types.`
    );
  }
}

/**
 * Strip types from multiple TypeScript files.
 *
 * @param {string[]} sourcePaths - Absolute paths to .ts files
 * @param {string} packageRoot - Absolute path to package root
 * @returns {Promise<import('../types.js').StrippedFile[]>}
 */
export async function stripFiles(sourcePaths, packageRoot) {
  await initStrip();

  // Process files sequentially for deterministic error reporting
  // (parallel would be faster but order of errors would be non-deterministic)
  /** @type {import('../types.js').StrippedFile[]} */
  const results = [];

  for (const sourcePath of sourcePaths) {
    const result = await stripFile(sourcePath, packageRoot);
    results.push(result);
  }

  return results;
}
