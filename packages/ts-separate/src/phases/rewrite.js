/**
 * @fileoverview Import specifier rewriting phase.
 *
 * Rewrites ESM import/export specifiers in JavaScript code:
 * - import ... from "./foo.ts" → import ... from "./foo.js"
 * - export ... from "./foo.ts" → export ... from "./foo.js"
 * - import("./foo.ts") → import("./foo.js")
 *
 * Uses es-module-lexer for accurate parsing (no regex).
 *
 * Rules:
 * - Only rewrites relative specifiers (starting with ./ or ../)
 * - Only rewrites .ts → .js
 * - Does not touch bare specifiers (e.g., 'lodash')
 * - Does not infer or resolve paths
 *
 * @module
 */

import { init, parse } from 'es-module-lexer';

/** @type {boolean} */
let initialized = false;

/**
 * Initialize es-module-lexer.
 * Must be called before rewriting.
 *
 * @returns {Promise<void>}
 */
export async function initRewrite() {
  if (initialized) {
    return;
  }
  await init;
  initialized = true;
}

/**
 * Check if a specifier is a relative path.
 *
 * @param {string} specifier - Import specifier
 * @returns {boolean}
 */
function isRelativeSpecifier(specifier) {
  return specifier.startsWith('./') || specifier.startsWith('../');
}

/**
 * Rewrite a .ts extension to .js in a specifier.
 *
 * @param {string} specifier - Import specifier
 * @returns {string} Rewritten specifier (unchanged if not .ts)
 */
function rewriteExtension(specifier) {
  if (specifier.endsWith('.ts')) {
    return specifier.slice(0, -3) + '.js';
  }
  return specifier;
}

/**
 * Rewrite import specifiers in JavaScript code.
 *
 * @param {string} code - JavaScript source code (after type stripping)
 * @param {string} filePath - File path for error messages
 * @returns {Promise<string>} Code with rewritten imports
 */
export async function rewriteImports(code, filePath) {
  if (!initialized) {
    await initRewrite();
  }

  /** @type {[import('es-module-lexer').ImportSpecifier[], string[]]} */
  let parseResult;
  try {
    parseResult = parse(code);
  } catch (e) {
    const error = /** @type {Error} */ (e);
    throw new Error(
      `Failed to parse imports in ${filePath}: ${error.message}`
    );
  }

  const [imports] = parseResult;

  if (imports.length === 0) {
    return code;
  }

  // Build list of replacements, sorted by position (reverse order for safe replacement)
  /** @type {Array<{start: number, end: number, original: string, replacement: string}>} */
  const replacements = [];

  for (const imp of imports) {
    // imp.n is the specifier (null for dynamic imports without string literal)
    // imp.s is start of specifier (including quote)
    // imp.e is end of specifier (excluding quote)
    // imp.d is -1 for static imports, >= 0 for dynamic imports (position of 'import')

    const specifier = imp.n;

    // Skip if no specifier (e.g., dynamic import with variable)
    if (specifier === undefined || specifier === null) {
      continue;
    }

    // Only rewrite relative specifiers
    if (!isRelativeSpecifier(specifier)) {
      continue;
    }

    const rewritten = rewriteExtension(specifier);

    // Only add replacement if actually changed
    if (rewritten !== specifier) {
      replacements.push({
        start: imp.s,
        end: imp.e,
        original: specifier,
        replacement: rewritten,
      });
    }
  }

  if (replacements.length === 0) {
    return code;
  }

  // Sort replacements by start position in reverse order
  // This allows us to replace from end to start without invalidating positions
  replacements.sort((a, b) => b.start - a.start);

  let result = code;
  for (const { start, end, replacement } of replacements) {
    result = result.slice(0, start) + replacement + result.slice(end);
  }

  return result;
}

/**
 * Rewrite imports in a stripped file.
 *
 * @param {import('../types.js').StrippedFile} strippedFile - File after type stripping
 * @returns {Promise<import('../types.js').RewrittenFile>}
 */
export async function rewriteFile(strippedFile) {
  const content = await rewriteImports(strippedFile.content, strippedFile.sourcePath);

  return {
    outputPath: strippedFile.outputPath,
    content,
  };
}

/**
 * Rewrite imports in multiple stripped files.
 *
 * @param {import('../types.js').StrippedFile[]} strippedFiles - Files after type stripping
 * @returns {Promise<import('../types.js').RewrittenFile[]>}
 */
export async function rewriteFiles(strippedFiles) {
  await initRewrite();

  // Process sequentially for deterministic output
  /** @type {import('../types.js').RewrittenFile[]} */
  const results = [];

  for (const file of strippedFiles) {
    const result = await rewriteFile(file);
    results.push(result);
  }

  return results;
}
