/**
 * TypeScript program construction for the codemod: the core tsconfig on disk,
 * optionally with extra root files (tests, propagation roots) and in-memory
 * overlays (selftest fixtures, round two after an apply).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const realpaths = new Map();

/**
 * Canonical absolute path. macOS reports `/tmp` as `/private/tmp` once a path
 * goes through the compiler, so every comparison normalises both sides.
 */
export function canonPath(file) {
  const cached = realpaths.get(file);
  if (cached !== undefined) return cached;
  let resolved = path.resolve(file);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Virtual files (selftest) do not exist on disk; the resolved path is canonical enough.
  }
  realpaths.set(file, resolved);
  return resolved;
}

/** Absolute path with forward slashes, for comparisons that must work on Windows. */
export function posixPath(file) {
  return canonPath(file).split(path.sep).join('/');
}

function isJsonError(diagnostic) {
  return diagnostic !== undefined && diagnostic.category === ts.DiagnosticCategory.Error;
}

/** Reads a tsconfig the way `tsc -p` does, relative to the repository root. */
export function readTsconfig(configPath, existingOptions = {}) {
  const absolute = canonPath(configPath);
  const configDir = path.dirname(absolute);
  const loaded = ts.readConfigFile(absolute, () => fs.readFileSync(absolute, 'utf8'));
  const errors = [...(loaded.error ? [loaded.error] : [])];
  const parsed = ts.parseJsonConfigFileContent(
    loaded.config,
    { ...ts.sys, useCaseSensitiveFileNames: true },
    configDir,
    { ...existingOptions, noEmit: true },
    absolute,
  );
  const jsonErrors = [...errors, ...parsed.errors].filter(isJsonError);
  if (jsonErrors.length > 0) {
    throw new Error(
      `Cannot read ${configPath}: ${jsonErrors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')).join('; ')}`,
    );
  }
  return { fileNames: parsed.fileNames.map(canonPath), options: parsed.options, configDir };
}

/**
 * Compiler host that serves `overlays` from memory and everything else from
 * disk. `resolveModuleNames` is a delegating wrapper because `createCompilerHost`
 * does not provide one and the default resolution must keep working.
 */
function createOverlayCompilerHost(options, overlays, moduleAliases) {
  const host = ts.createCompilerHost(options, true);
  const overlayMap = new Map();
  for (const [file, text] of Object.entries(overlays)) overlayMap.set(canonPath(file), text);
  const disk = {
    fileExists: host.fileExists.bind(host),
    readFile: host.readFile.bind(host),
    getSourceFile: host.getSourceFile.bind(host),
    directoryExists: host.directoryExists.bind(host),
  };
  // The resolver checks that a directory exists before looking into it.
  const virtualDirs = new Set();
  for (const file of overlayMap.keys()) {
    for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir))
      virtualDirs.add(canonPath(dir));
  }
  if (host.directoryExists !== undefined) {
    host.directoryExists = (dir) => virtualDirs.has(canonPath(dir)) || disk.directoryExists(dir);
  }
  host.fileExists = (file) => overlayMap.has(canonPath(file)) || disk.fileExists(file);
  host.readFile = (file) => overlayMap.get(canonPath(file)) ?? disk.readFile(file);
  host.getSourceFile = (file, languageVersionOrOptions, onError, shouldCreate) => {
    const text = overlayMap.get(canonPath(file));
    if (text === undefined)
      return disk.getSourceFile(file, languageVersionOrOptions, onError, shouldCreate);
    return ts.createSourceFile(file, text, languageVersionOrOptions, true);
  };
  if (Object.keys(moduleAliases).length > 0) {
    const aliases = moduleAliases;
    host.resolveModuleNames = (moduleNames, containingFile) =>
      moduleNames.map((name) => {
        const target = aliases[name];
        if (target === undefined)
          return ts.resolveModuleName(name, containingFile, options, host).resolvedModule;
        return {
          resolvedFileName: canonPath(target),
          extension: ts.Extension.Ts,
          isExternalLibraryImport: false,
        };
      });
  }
  return host;
}

/**
 * Builds a program.
 *
 * @param options
 * @param options.configPath tsconfig to start from.
 * @param options.extraFiles additional root files (tests, propagation roots).
 * @param options.overlays in-memory sources keyed by absolute path.
 * @param options.moduleAliases bare module specifier -> source file.
 * @param options.compilerOptions overrides merged over the tsconfig options.
 */
export function buildProgram({
  configPath,
  extraFiles = [],
  overlays = {},
  moduleAliases = {},
  compilerOptions = {},
  rootNames,
  useHost = true,
}) {
  const loaded =
    configPath === undefined
      ? { fileNames: [], options: {} }
      : readTsconfig(configPath, compilerOptions);
  const options = { ...loaded.options, ...compilerOptions };
  if (options.noEmit !== true) options.noEmit = true;
  const allRoots = [...(rootNames ?? loaded.fileNames), ...extraFiles.map(canonPath)];
  const host = useHost ? createOverlayCompilerHost(options, overlays, moduleAliases) : undefined;
  const program = ts.createProgram({ rootNames: allRoots, options, host });
  return { program, checker: program.getTypeChecker(), options, tsconfig: loaded };
}

/** All diagnostics `tsc -p <config> --noEmit` would print, including syntactic ones. */
export function collectDiagnostics(program) {
  return ts.getPreEmitDiagnostics(program);
}

export function formatDiagnostic(diagnostic, cwd) {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
  if (diagnostic.file === undefined)
    return { file: '', line: 0, column: 0, code: diagnostic.code, message };
  const position =
    diagnostic.start === undefined
      ? { line: 0, character: 0 }
      : diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
  return {
    file: path.relative(cwd, diagnostic.file.fileName).split(path.sep).join('/'),
    line: position.line + 1,
    column: position.character + 1,
    code: diagnostic.code,
    message,
  };
}
