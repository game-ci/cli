/**
 * Enforces the dependency direction in docs/architecture/plugin-interface.md:
 * apps and plugins may use packages, apps reach plugins only through their
 * public exports, and nothing reaches into another area's files by a
 * relative path.
 *
 * Usage: bun scripts/import-boundaries.ts (run by `bun run lint`)
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export type AreaKind = 'app' | 'plugin' | 'package';

/** A unit of the monorepo with its own dependency rules: the CLI app, a plugin, or a shared package. */
export type Area = {
  readonly kind: AreaKind;
  /** Repository-relative folder, e.g. `src` or `plugins/orchestrator`. */
  readonly root: string;
  readonly packageName: string;
  /** Public subpaths from package.json `exports`, e.g. `.` and `./cli-plugin`. */
  readonly exports: ReadonlyArray<string>;
};

export type SourceFile = { readonly path: string; readonly text: string };

export type Violation = {
  readonly file: string;
  readonly line: number;
  readonly specifier: string;
  readonly message: string;
};

export type BoundaryReport = { readonly violations: ReadonlyArray<Violation>; readonly importsChecked: number };

type PackageJson = { name?: string; exports?: unknown; workspaces?: string[] };

const KIND_BY_FOLDER: Readonly<Record<string, AreaKind>> = { apps: 'app', plugins: 'plugin', packages: 'package' };

const SOURCE_EXTENSIONS = /\.(c|m)?(t|j)sx?$/;
const SKIPPED_FOLDERS = new Set(['node_modules', 'dist']);

const areaOf = (areas: ReadonlyArray<Area>, filePath: string): Area | undefined =>
  areas
    .filter((area) => filePath === area.root || filePath.startsWith(`${area.root}/`))
    .sort((a, b) => b.root.length - a.root.length)[0];

const packageAreaOf = (areas: ReadonlyArray<Area>, specifier: string): Area | undefined =>
  areas.find((area) => specifier === area.packageName || specifier.startsWith(`${area.packageName}/`));

const article = (kind: AreaKind) => (kind === 'app' ? 'an app' : `a ${kind}`);

/** Why `from` may not depend on `to` at all, whatever the import path; undefined when it may. */
const forbiddenDependency = (from: Area, to: Area): string | undefined => {
  if (to.kind === 'app') return `${article(from.kind)} must not depend on ${from.kind === 'app' ? 'another app' : 'an app'}.`;
  if (from.kind === 'package' && to.kind === 'plugin') return 'a package must not depend on a plugin.';
  if (from.kind === 'plugin' && to.kind === 'plugin') {
    return 'plugins are self-contained; share code through a package instead.';
  }

  return undefined;
};

const exportPattern = (subpath: string) =>
  new RegExp(`^${subpath.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`);

const isExported = (area: Area, specifier: string) => {
  const subpath = specifier === area.packageName ? '.' : `.${specifier.slice(area.packageName.length)}`;

  return area.exports.some((exported) => exportPattern(exported).test(subpath));
};

const lineAt = (text: string, position: number) => text.slice(0, position).split('\n').length;

const checkRelative = (areas: ReadonlyArray<Area>, from: Area, file: SourceFile, specifier: string, where: string) => {
  const target = path.posix.normalize(path.posix.join(path.posix.dirname(file.path), specifier));
  const to = areaOf(areas, target);
  if (to === from) return undefined;
  if (!to) return `${where} imports '${specifier}', which leaves ${from.root} for ${target}, outside every area.`;

  const advice = forbiddenDependency(from, to) ?? `import ${to.packageName} by a public export instead.`;

  return `${where} imports '${specifier}', which leaves ${from.root} for ${to.root}; ${advice}`;
};

const checkPackage = (areas: ReadonlyArray<Area>, from: Area, specifier: string, where: string) => {
  const to = packageAreaOf(areas, specifier);
  if (!to || to === from) return undefined;

  const forbidden = forbiddenDependency(from, to);
  if (forbidden) return `${where} imports '${specifier}': ${forbidden}`;
  if (!isExported(to, specifier)) {
    return `${where} imports '${specifier}', but ${to.packageName} exports only ${to.exports.map((e) => `'${e}'`).join(', ')}.`;
  }

  return undefined;
};

export const ImportBoundaries = {
  /** Every import in `files` that crosses an area boundary the wrong way. Files outside every area are skipped. */
  check: (areas: ReadonlyArray<Area>, files: ReadonlyArray<SourceFile>): BoundaryReport => {
    const violations: Violation[] = [];
    let importsChecked = 0;

    for (const file of files) {
      const from = areaOf(areas, file.path);
      if (!from) continue;

      for (const imported of ts.preProcessFile(file.text, true, true).importedFiles) {
        importsChecked++;
        const specifier = imported.fileName;
        const line = lineAt(file.text, imported.pos);
        const where = `${file.path}:${line}`;
        const message = specifier.startsWith('.')
          ? checkRelative(areas, from, file, specifier, where)
          : checkPackage(areas, from, specifier, where);
        if (message) violations.push({ file: file.path, line, specifier, message });
      }
    }

    return { violations, importsChecked };
  },

  /** The public subpaths a package.json exposes; without a subpath `exports` map, only its root. */
  exportsOf: (packageJson: PackageJson): string[] => {
    const { exports } = packageJson;
    if (!exports || typeof exports !== 'object' || Array.isArray(exports)) return ['.'];

    const subpaths = Object.keys(exports).filter((key) => key.startsWith('.'));

    return subpaths.length > 0 ? subpaths : ['.'];
  },

  kindOf: (workspaceRoot: string): AreaKind | undefined => KIND_BY_FOLDER[workspaceRoot.split('/')[0] ?? ''],
} as const;

const readPackageJson = (file: string): PackageJson => JSON.parse(fs.readFileSync(file, 'utf8')) as PackageJson;

/** The CLI app in `src/`, plus one area per workspace whose folder names its kind. */
const loadAreas = (repoRoot: string): Area[] => {
  const rootPackage = readPackageJson(path.join(repoRoot, 'package.json'));
  const app: Area = {
    kind: 'app',
    root: 'src',
    packageName: rootPackage.name ?? '',
    exports: ImportBoundaries.exportsOf(rootPackage),
  };

  const workspaces = (rootPackage.workspaces ?? []).flatMap((pattern) =>
    [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: repoRoot })].map((manifest) => path.posix.dirname(manifest)),
  );

  return [
    app,
    ...workspaces.flatMap((root): Area[] => {
      const kind = ImportBoundaries.kindOf(root);
      if (!kind) return [];
      const manifest = readPackageJson(path.join(repoRoot, root, 'package.json'));

      return [{ kind, root, packageName: manifest.name ?? '', exports: ImportBoundaries.exportsOf(manifest) }];
    }),
  ];
};

const loadSourceFiles = (repoRoot: string, areas: ReadonlyArray<Area>): SourceFile[] =>
  areas.flatMap((area) =>
    [...new Bun.Glob(`${area.root}/**/*`).scanSync({ cwd: repoRoot })]
      .filter((file) => SOURCE_EXTENSIONS.test(file) && !file.split('/').some((part) => SKIPPED_FOLDERS.has(part)))
      .map((file) => ({ path: file, text: fs.readFileSync(path.join(repoRoot, file), 'utf8') })),
  );

if (import.meta.main) {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const areas = loadAreas(repoRoot);
  const files = loadSourceFiles(repoRoot, areas);
  const { violations, importsChecked } = ImportBoundaries.check(areas, files);

  for (const violation of violations) console.error(violation.message);
  console.log(
    `import-boundaries: ${importsChecked} imports in ${files.length} files across ${areas.length} areas, ` +
      `${violations.length} crossing a boundary.`,
  );
  if (violations.length > 0) {
    console.error('See "Dependency direction" in docs/architecture/plugin-interface.md.');
    process.exit(1);
  }
}
