/**
 * @fileoverview Filesystem scanning phase.
 *
 * Scans a package root to discover:
 * - TypeScript source files (.ts, excluding .d.ts)
 * - Asset files to copy (package.json, README, LICENSE, etc.)
 *
 * @module
 */

import { readdir, stat, readFile } from 'node:fs/promises';
import { join, extname, basename } from 'node:path';

/**
 * Files that should always be copied if present.
 * @type {Set<string>}
 */
const ASSET_BASENAMES = new Set([
  'package.json',
  'README.md',
  'README',
  'LICENSE',
  'LICENSE.md',
  'CHANGELOG.md',
  'CHANGELOG',
]);

/**
 * Extensions for files that should be copied as assets.
 * @type {Set<string>}
 */
const ASSET_EXTENSIONS = new Set(['.json', '.md', '.txt']);

/**
 * Directories to skip during scanning.
 * @type {Set<string>}
 */
const SKIP_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
]);

/**
 * Recursively scan a directory for files.
 *
 * @param {string} dir - Directory to scan
 * @param {string} baseDir - Base directory for relative paths
 * @returns {Promise<{tsFiles: string[], assetFiles: string[]}>}
 */
async function scanDirectory(dir, baseDir) {
  /** @type {string[]} */
  const tsFiles = [];
  /** @type {string[]} */
  const assetFiles = [];

  const entries = await readdir(dir, { withFileTypes: true });

  // Sort entries for deterministic ordering
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (SKIP_DIRECTORIES.has(entry.name)) {
        continue;
      }
      const nested = await scanDirectory(fullPath, baseDir);
      tsFiles.push(...nested.tsFiles);
      assetFiles.push(...nested.assetFiles);
    } else if (entry.isFile()) {
      const ext = extname(entry.name);
      const base = basename(entry.name);

      if (ext === '.ts' && !entry.name.endsWith('.d.ts')) {
        tsFiles.push(fullPath);
      } else if (ASSET_BASENAMES.has(base)) {
        assetFiles.push(fullPath);
      } else if (ASSET_EXTENSIONS.has(ext) && !entry.name.endsWith('.d.ts')) {
        // Include other json/md/txt files as potential assets
        assetFiles.push(fullPath);
      }
    }
  }

  return { tsFiles, assetFiles };
}

/**
 * Scan a package root for TypeScript sources and assets.
 *
 * @param {string} packageRoot - Absolute path to package root
 * @returns {Promise<import('../types.js').ScanResult>}
 * @throws {Error} If package.json is missing or invalid
 */
export async function scan(packageRoot) {
  // Verify package root exists
  const rootStat = await stat(packageRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Package root does not exist or is not a directory: ${packageRoot}`);
  }

  // Read and parse package.json
  const packageJsonPath = join(packageRoot, 'package.json');
  const packageJsonStat = await stat(packageJsonPath).catch(() => null);
  if (!packageJsonStat || !packageJsonStat.isFile()) {
    throw new Error(`Missing package.json in ${packageRoot}`);
  }

  const packageJsonContent = await readFile(packageJsonPath, 'utf-8');
  /** @type {object} */
  let packageJson;
  try {
    packageJson = JSON.parse(packageJsonContent);
  } catch {
    throw new Error(`Invalid JSON in ${packageJsonPath}`);
  }

  // Scan for files
  const { tsFiles, assetFiles } = await scanDirectory(packageRoot, packageRoot);

  // Ensure package.json is in asset files (it should be, but be explicit)
  if (!assetFiles.includes(packageJsonPath)) {
    assetFiles.unshift(packageJsonPath);
  }

  return {
    tsFiles,
    assetFiles,
    packageJsonPath,
    packageJson,
  };
}
