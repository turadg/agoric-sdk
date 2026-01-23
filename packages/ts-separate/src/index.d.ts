/**
 * Options for the pack operation.
 */
export interface PackOptions {
  /** Absolute path to package root */
  packageRoot: string;
  /** Absolute path to output directory */
  outputDir: string;
  /** Optional explicit tsconfig path */
  tsconfigPath?: string;
  /** Whether to allow lifecycle scripts */
  allowScripts: boolean;
}

/**
 * Result of a successful pack operation.
 */
export interface PackResult {
  /** Absolute path to generated tarball */
  tarballPath: string;
  /** Filename of the tarball */
  tarballName: string;
}

/**
 * Execute the pack operation.
 *
 * Creates a publishable npm tarball from TypeScript source:
 * 1. Scans the package for TypeScript files and assets
 * 2. Validates tsconfig requirements (erasableSyntaxOnly, ESM, declaration)
 * 3. Strips TypeScript types from source files
 * 4. Rewrites import specifiers (.ts → .js)
 * 5. Generates .d.ts declaration files via tsc
 * 6. Creates tarball via npm pack
 *
 * @param options - Pack options
 * @returns Pack result with tarball path
 * @throws If any phase fails
 */
export function pack(options: PackOptions): Promise<PackResult>;
