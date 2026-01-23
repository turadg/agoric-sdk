/**
 * @fileoverview Main pack orchestrator.
 *
 * Coordinates all phases to produce a publishable package:
 * 1. Scan - discover source files and assets
 * 2. Validate - check tsconfig requirements
 * 3. Strip - remove TypeScript types
 * 4. Rewrite - fix import specifiers
 * 5. Tsc - generate .d.ts files
 * 6. Pack - create tarball via npm
 *
 * @module
 */

import { mkdir, writeFile, copyFile, rm } from 'node:fs/promises';
import { join, dirname, relative, resolve } from 'node:path';

import { scan } from './phases/scan.js';
import { validate } from './phases/validate.js';
import { stripFiles, initStrip } from './phases/strip.js';
import { rewriteFiles, initRewrite } from './phases/rewrite.js';
import { invokeTsc } from './phases/tsc.js';
import { invokeNpmPack } from './phases/pack.js';

/**
 * Ensure a directory exists, creating it if necessary.
 *
 * @param {string} dir - Directory path
 * @returns {Promise<void>}
 */
async function ensureDir(dir) {
  await mkdir(dir, { recursive: true });
}

/**
 * Transform package.json for the output package.
 *
 * Updates:
 * - Remove "types" or "typings" field if they point to .ts
 * - Update main/exports if they reference .ts files
 *
 * @param {object} packageJson - Original package.json
 * @returns {object} Transformed package.json
 */
function transformPackageJson(packageJson) {
  const result = { ...packageJson };

  // Helper to transform .ts paths to .js
  const transformPath = (/** @type {string | undefined} */ p) => {
    if (typeof p === 'string' && p.endsWith('.ts')) {
      return p.slice(0, -3) + '.js';
    }
    return p;
  };

  // Transform main entry
  if (result.main) {
    result.main = transformPath(result.main);
  }

  // Transform module entry
  if (result.module) {
    result.module = transformPath(result.module);
  }

  // Transform types/typings to point to .d.ts
  if (result.types && result.types.endsWith('.ts')) {
    result.types = result.types.slice(0, -3) + '.d.ts';
  }
  if (result.typings && result.typings.endsWith('.ts')) {
    result.typings = result.typings.slice(0, -3) + '.d.ts';
  }

  // Transform exports if present
  if (result.exports && typeof result.exports === 'object') {
    result.exports = transformExports(result.exports);
  }

  // Transform bin entries
  if (result.bin) {
    if (typeof result.bin === 'string') {
      result.bin = transformPath(result.bin);
    } else if (typeof result.bin === 'object') {
      result.bin = { ...result.bin };
      for (const [key, value] of Object.entries(result.bin)) {
        result.bin[key] = transformPath(/** @type {string} */ (value));
      }
    }
  }

  return result;
}

/**
 * Recursively transform exports object.
 *
 * @param {object} exports - Exports object
 * @returns {object} Transformed exports
 */
function transformExports(exports) {
  if (typeof exports === 'string') {
    if (exports.endsWith('.ts')) {
      return exports.slice(0, -3) + '.js';
    }
    return exports;
  }

  if (Array.isArray(exports)) {
    return exports.map(e => transformExports(e));
  }

  if (typeof exports === 'object' && exports !== null) {
    /** @type {Record<string, unknown>} */
    const result = {};
    for (const [key, value] of Object.entries(exports)) {
      if (key === 'types' && typeof value === 'string' && value.endsWith('.ts')) {
        result[key] = value.slice(0, -3) + '.d.ts';
      } else {
        result[key] = transformExports(/** @type {object} */ (value));
      }
    }
    return result;
  }

  return exports;
}

/**
 * Execute the pack operation.
 *
 * @param {import('./types.js').PackOptions} options - Pack options
 * @returns {Promise<import('./types.js').PackResult>}
 * @throws {Error} If any phase fails
 */
export async function pack(options) {
  const { packageRoot, outputDir, tsconfigPath, allowScripts } = options;

  const absolutePackageRoot = resolve(packageRoot);
  const absoluteOutputDir = resolve(outputDir);
  const shadowRoot = join(absoluteOutputDir, '.shadow');

  // Clean output directory
  await rm(absoluteOutputDir, { recursive: true, force: true });
  await ensureDir(absoluteOutputDir);
  await ensureDir(shadowRoot);

  // Phase 1: Scan
  const scanResult = await scan(absolutePackageRoot);

  if (scanResult.tsFiles.length === 0) {
    throw new Error(`No TypeScript files found in ${absolutePackageRoot}`);
  }

  // Phase 2: Validate
  const validationResult = await validate(absolutePackageRoot, tsconfigPath);

  if (!validationResult.valid) {
    throw new Error(
      `Validation failed:\n${validationResult.errors.join('\n')}`
    );
  }

  // Phase 3: Strip types
  await initStrip();
  const strippedFiles = await stripFiles(scanResult.tsFiles, absolutePackageRoot);

  // Phase 4: Rewrite imports
  await initRewrite();
  const rewrittenFiles = await rewriteFiles(strippedFiles);

  // Write .js files to shadow root
  for (const file of rewrittenFiles) {
    const outputPath = join(shadowRoot, file.outputPath);
    await ensureDir(dirname(outputPath));
    await writeFile(outputPath, file.content, 'utf-8');
  }

  // Copy asset files to shadow root
  for (const assetPath of scanResult.assetFiles) {
    const relativePath = relative(absolutePackageRoot, assetPath);
    const destPath = join(shadowRoot, relativePath);

    // Special handling for package.json
    if (relativePath === 'package.json') {
      const transformedPkg = transformPackageJson(scanResult.packageJson);
      await writeFile(destPath, JSON.stringify(transformedPkg, null, 2) + '\n', 'utf-8');
    } else {
      await ensureDir(dirname(destPath));
      await copyFile(assetPath, destPath);
    }
  }

  // Phase 5: Generate .d.ts files
  const tscResult = await invokeTsc(
    absolutePackageRoot,
    validationResult.tsconfigPath,
    shadowRoot
  );

  if (!tscResult.success) {
    throw new Error(`TypeScript compilation failed:\n${tscResult.error}`);
  }

  // Phase 6: npm pack
  const packResult = await invokeNpmPack(shadowRoot, absoluteOutputDir, allowScripts);

  // Clean up shadow root after successful pack
  await rm(shadowRoot, { recursive: true, force: true });

  return packResult;
}
