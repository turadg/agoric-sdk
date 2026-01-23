/**
 * @fileoverview Validation phase.
 *
 * Validates that a package meets ts-separate requirements:
 * - tsconfig.json exists and is valid
 * - erasableSyntaxOnly: true
 * - ESM-compatible module setting
 * - declaration: true
 *
 * @module
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * ESM-compatible module settings for TypeScript.
 * @type {Set<string>}
 */
const ESM_MODULE_VALUES = new Set([
  'esnext',
  'es2015',
  'es2020',
  'es2022',
  'nodenext',
  'node16',
  'preserve',
]);

/**
 * Parse a tsconfig.json file, handling comments and trailing commas.
 *
 * @param {string} content - Raw tsconfig content
 * @returns {object} Parsed config
 * @throws {Error} If JSON is invalid
 */
function parseTsconfig(content) {
  // Strip single-line comments
  let stripped = content.replace(/\/\/.*$/gm, '');
  // Strip multi-line comments
  stripped = stripped.replace(/\/\*[\s\S]*?\*\//g, '');
  // Remove trailing commas before } or ]
  stripped = stripped.replace(/,(\s*[}\]])/g, '$1');

  return JSON.parse(stripped);
}

/**
 * Resolve the tsconfig path for a package.
 *
 * Resolution order:
 * 1. Explicit path if provided
 * 2. <packageRoot>/tsconfig.json
 *
 * @param {string} packageRoot - Absolute path to package root
 * @param {string} [explicitPath] - Optional explicit tsconfig path
 * @returns {Promise<string>} Resolved tsconfig path
 * @throws {Error} If no tsconfig is found
 */
async function resolveTsconfigPath(packageRoot, explicitPath) {
  if (explicitPath) {
    const explicitStat = await stat(explicitPath).catch(() => null);
    if (!explicitStat || !explicitStat.isFile()) {
      throw new Error(`Specified tsconfig does not exist: ${explicitPath}`);
    }
    return explicitPath;
  }

  const defaultPath = join(packageRoot, 'tsconfig.json');
  const defaultStat = await stat(defaultPath).catch(() => null);
  if (!defaultStat || !defaultStat.isFile()) {
    throw new Error(`No tsconfig.json found in ${packageRoot}. A per-package tsconfig.json is required.`);
  }

  return defaultPath;
}

/**
 * Validate tsconfig settings for ts-separate compatibility.
 *
 * @param {object} tsconfig - Parsed tsconfig
 * @param {string} tsconfigPath - Path to tsconfig (for error messages)
 * @returns {{valid: boolean, errors: string[]}}
 */
function validateTsconfigSettings(tsconfig, tsconfigPath) {
  /** @type {string[]} */
  const errors = [];
  const compilerOptions = tsconfig.compilerOptions || {};

  // Check erasableSyntaxOnly
  if (compilerOptions.erasableSyntaxOnly !== true) {
    errors.push(
      `${tsconfigPath}: compilerOptions.erasableSyntaxOnly must be true. ` +
      `This ensures all TypeScript syntax can be erased by Node's --experimental-strip-types.`
    );
  }

  // Check module setting
  const moduleValue = (compilerOptions.module || '').toLowerCase();
  if (!ESM_MODULE_VALUES.has(moduleValue)) {
    errors.push(
      `${tsconfigPath}: compilerOptions.module must be ESM-compatible ` +
      `(one of: ${[...ESM_MODULE_VALUES].join(', ')}). Got: "${compilerOptions.module || '(not set)'}"`
    );
  }

  // Check declaration
  if (compilerOptions.declaration !== true) {
    errors.push(
      `${tsconfigPath}: compilerOptions.declaration must be true to generate .d.ts files.`
    );
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Validate a package's TypeScript configuration.
 *
 * @param {string} packageRoot - Absolute path to package root
 * @param {string} [explicitTsconfigPath] - Optional explicit tsconfig path
 * @returns {Promise<import('../types.js').ValidationResult>}
 */
export async function validate(packageRoot, explicitTsconfigPath) {
  const tsconfigPath = await resolveTsconfigPath(packageRoot, explicitTsconfigPath);

  const content = await readFile(tsconfigPath, 'utf-8');
  /** @type {object} */
  let tsconfig;
  try {
    tsconfig = parseTsconfig(content);
  } catch (e) {
    return {
      tsconfigPath,
      tsconfig: {},
      valid: false,
      errors: [`${tsconfigPath}: Invalid JSON - ${/** @type {Error} */ (e).message}`],
    };
  }

  const { valid, errors } = validateTsconfigSettings(tsconfig, tsconfigPath);

  return {
    tsconfigPath,
    tsconfig,
    valid,
    errors,
  };
}
