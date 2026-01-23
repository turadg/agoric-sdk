/**
 * @fileoverview Type definitions for ts-separate phases.
 * These types define the explicit inputs and outputs for each phase.
 */

// Type-only file for JSDoc definitions.
// No runtime exports.

/**
 * @typedef {object} PackOptions
 * @property {string} packageRoot - Absolute path to package root
 * @property {string} outputDir - Absolute path to output directory
 * @property {string} [tsconfigPath] - Optional explicit tsconfig path
 * @property {boolean} allowScripts - Whether to allow lifecycle scripts
 */

/**
 * @typedef {object} ScanResult
 * @property {string[]} tsFiles - Absolute paths to .ts source files
 * @property {string[]} assetFiles - Absolute paths to non-ts files to copy
 * @property {string} packageJsonPath - Absolute path to package.json
 * @property {object} packageJson - Parsed package.json contents
 */

/**
 * @typedef {object} ValidationResult
 * @property {string} tsconfigPath - Resolved tsconfig path
 * @property {object} tsconfig - Parsed tsconfig contents
 * @property {boolean} valid - Whether validation passed
 * @property {string[]} errors - Validation error messages
 */

/**
 * @typedef {object} StrippedFile
 * @property {string} sourcePath - Original .ts file path
 * @property {string} outputPath - Target .js file path (relative to output)
 * @property {string} content - Stripped JavaScript content
 */

/**
 * @typedef {object} RewrittenFile
 * @property {string} outputPath - Target .js file path (relative to output)
 * @property {string} content - JavaScript with rewritten imports
 */

/**
 * @typedef {object} TscResult
 * @property {boolean} success - Whether tsc succeeded
 * @property {string[]} dtsFiles - Paths to generated .d.ts files
 * @property {string} [error] - Error message if failed
 */

/**
 * @typedef {object} PackResult
 * @property {string} tarballPath - Absolute path to generated tarball
 * @property {string} tarballName - Filename of the tarball
 */

export {};
