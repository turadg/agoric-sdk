#!/usr/bin/env node
/**
 * @fileoverview CLI entrypoint for ts-separate.
 *
 * Usage:
 *   ts-separate pack <package-root>
 *
 * Options:
 *   --out <dir>        Output directory (default: ./dist)
 *   --tsconfig <path>  Path to tsconfig.json
 *   --allow-scripts    Allow npm lifecycle scripts
 *
 * @module
 */

import { resolve } from 'node:path';
import { Command } from 'commander';
import { pack } from './pack.js';

const program = new Command();

program
  .name('ts-separate')
  .description('Prepare publishable Node ESM packages from TypeScript source')
  .version('0.1.0');

program
  .command('pack')
  .description('Create a publishable npm tarball from TypeScript source')
  .argument('<package-root>', 'Path to the package root directory')
  .option('-o, --out <dir>', 'Output directory', './dist')
  .option('-t, --tsconfig <path>', 'Path to tsconfig.json')
  .option('--allow-scripts', 'Allow npm lifecycle scripts during pack', false)
  .action(async (packageRoot, options) => {
    try {
      const resolvedRoot = resolve(packageRoot);
      const resolvedOut = resolve(options.out);
      const resolvedTsconfig = options.tsconfig ? resolve(options.tsconfig) : undefined;

      const result = await pack({
        packageRoot: resolvedRoot,
        outputDir: resolvedOut,
        tsconfigPath: resolvedTsconfig,
        allowScripts: options.allowScripts,
      });

      console.log(`Created ${result.tarballName}`);
      console.log(`Output: ${result.tarballPath}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${message}`);
      process.exit(1);
    }
  });

program.parse();
