import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allModuleResources } from '../../../generator/modules.js';
import { FileSystemModuleResourcesReader } from '../infrastructure/secondary/FileSystemModuleResourcesReader.js';
import { FileSystemModulesHistory } from '../infrastructure/secondary/FileSystemModulesHistory.js';
import { FileSystemNodePackagesVersionsReader } from '../infrastructure/secondary/FileSystemNodePackagesVersionsReader.js';
import { FileSystemProjectFiles } from '../infrastructure/secondary/FileSystemProjectFiles.js';
import { MustacheTemplateRenderer } from '../infrastructure/secondary/MustacheTemplateRenderer.js';
import { OverlayProjectSimulator } from '../infrastructure/secondary/OverlayProjectSimulator.js';
import { NodePathNormalizer } from '../infrastructure/secondary/NodePathNormalizer.js';
import { resourcesRoot } from '../infrastructure/secondary/resourcesRoot.js';
import { SemverVersionComparator } from '../infrastructure/secondary/SemverVersionComparator.js';
import { ModulesApplicationService } from './ModulesApplicationService.js';
import { createModulesApplicationService } from '../../../composition.js';
import { databaseModuleResources } from '../../test/databaseModuleResources.js';
import { tmpDirForTest } from '../../test/ModuleAssertions.js';
import { from, moduleBuilder } from '../domain/CraftModule.js';
import { moduleResource, type ModuleResource } from '../domain/ModuleResource.js';
import { ModulePropertiesDefinition } from '../domain/ModuleProperties.js';
import {
  DuplicateDestinationError,
  InvalidDestinationError,
  InvalidProjectFileError,
  InvalidPropertyError,
  MissingModuleDependenciesError,
  MissingPropertyError,
  ModuleConflictError,
  NeedleError,
  UnknownModuleError,
} from '../domain/errors.js';

const readJson = (folder: string, path: string) => JSON.parse(readFileSync(join(folder, path), 'utf8'));

// The version the generated projects get from the catalog, read from the catalog itself so that
// a Renovate bump of TypeScript does not break this test.
const catalogTypescriptVersion = (): string =>
  readJson(resourcesRoot(), 'generator/dependencies/common/package.json').devDependencies.typescript;

describe('ModulesApplicationService', () => {
  const clock = () => new Date('2026-10-20T10:00:00Z');

  it('refuses a module whose dependencies are not applied', () => {
    const service = createModulesApplicationService({ clock });

    expect(() => service.apply('typescript', { projectFolder: tmpDirForTest() })).toThrow(
      MissingModuleDependenciesError,
    );
  });

  it('refuses an unknown module or a missing mandatory property', () => {
    const service = createModulesApplicationService({ clock });

    expect(() => service.apply('nope', { projectFolder: tmpDirForTest() })).toThrow(UnknownModuleError);
    expect(() => service.apply('init', {})).toThrow(MissingPropertyError);
  });

  it('records the history and merges package.json without losing existing content', () => {
    const service = createModulesApplicationService({ clock });
    const projectFolder = tmpDirForTest();

    service.apply('init', { projectFolder, projectName: 'shop' });
    service.apply('typescript', { projectFolder });
    service.apply('vitest', { projectFolder });

    const packageJson = readJson(projectFolder, 'package.json');
    expect(packageJson.name).toBe('shop');
    expect(Object.keys(packageJson.devDependencies)).toEqual(['@types/node', 'typescript', 'vitest']);
    expect(Object.keys(packageJson.scripts)).toEqual(['typecheck', 'test', 'test:watch']);

    const history = readJson(projectFolder, '.crafttype/modules/history.json');
    expect(history.modules.map(({ slug }: { slug: string }) => slug)).toEqual(['init', 'typescript', 'vitest']);
    expect(history.modules[0].appliedAt).toBe('2026-10-20T10:00:00.000Z');
  });

  it('is idempotent: applying a module again duplicates neither history nor dependencies', () => {
    const service = createModulesApplicationService({ clock });
    const projectFolder = tmpDirForTest();

    service.apply('init', { projectFolder });
    service.apply('init', { projectFolder });

    expect(readJson(projectFolder, '.crafttype/modules/history.json').modules).toHaveLength(1);
  });

  it('applies an identical module again without touching the files', () => {
    const service = createModulesApplicationService({ clock });
    const projectFolder = tmpDirForTest();
    service.apply('init', { projectFolder });
    const readme = join(projectFolder, 'README.md');
    utimesSync(readme, 1_000, 1_000);

    service.apply('init', { projectFolder });

    expect(statSync(readme).mtimeMs).toBe(1_000_000);
  });

  describe('properties shared between modules', () => {
    it('reuses the server port for the Vue application proxy', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder });
      service.apply('typescript', { projectFolder });
      service.apply('vitest', { projectFolder });

      service.apply('fastify-server', { projectFolder, serverPort: 4000 });
      service.apply('vue-app', { projectFolder });

      expect(readFileSync(join(projectFolder, 'vite.config.ts'), 'utf8')).toContain('http://127.0.0.1:4000');
    });

    it('reuses the project name set by init', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder, projectName: 'shop' });
      service.apply('typescript', { projectFolder });

      service.apply('vue-app', { projectFolder });

      expect(readFileSync(join(projectFolder, 'src/webapp/index.html'), 'utf8')).toContain('<title>shop</title>');
    });

    it('records in the history only the properties the module declares', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder, projectName: 'shop' });
      service.apply('typescript', { projectFolder });

      const { modules } = readJson(projectFolder, '.crafttype/modules/history.json');

      expect(modules[0].properties).toEqual({ projectName: 'shop' });
      expect(modules[1].properties).toEqual({});
    });

    it('refuses a property that is invalid or that the module does not support', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder });
      service.apply('typescript', { projectFolder });
      service.apply('vitest', { projectFolder });

      expect(() => service.apply('fastify-server', { projectFolder, serverPort: 'abc' })).toThrow(InvalidPropertyError);
      expect(() => service.apply('typescript', { projectFolder, serverPort: 4000 })).toThrow(InvalidPropertyError);
      expect(() => service.apply('init', { projectFolder: tmpDirForTest(), projectName: 'My App' })).toThrow(
        InvalidPropertyError,
      );
    });
  });

  describe('existing files', () => {
    const initialized = () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder, projectName: 'shop' });
      return { service, projectFolder };
    };

    it('refuses to overwrite a modified file and writes nothing', () => {
      const { service, projectFolder } = initialized();
      writeFileSync(join(projectFolder, 'README.md'), 'my readme');
      writeFileSync(join(projectFolder, '.gitignore'), 'custom');

      expect(() => service.apply('init', { projectFolder })).toThrow(ModuleConflictError);

      expect(readFileSync(join(projectFolder, 'README.md'), 'utf8')).toBe('my readme');
      expect(readFileSync(join(projectFolder, '.gitignore'), 'utf8')).toBe('custom');
      expect(existsSync(join(projectFolder, '.editorconfig'))).toBe(true);
    });

    it('lists all conflicting items, files as well as package.json entries', () => {
      const { service, projectFolder } = initialized();
      writeFileSync(join(projectFolder, 'README.md'), 'my readme');

      const error = (() => {
        try {
          service.apply('init', { projectFolder, projectName: 'other' });
        } catch (caught) {
          return caught as ModuleConflictError;
        }
        throw new Error('an error was expected');
      })();

      expect(error.conflicts).toEqual(
        expect.arrayContaining([
          'README.md',
          expect.stringContaining('package.json: name (existing: "shop", module: "other")'),
        ]),
      );
    });

    it('refuses to change a script or a version already present in package.json', () => {
      const { service, projectFolder } = initialized();
      service.apply('typescript', { projectFolder });
      const packageJson = readJson(projectFolder, 'package.json');
      packageJson.scripts.typecheck = 'tsc -b';
      packageJson.devDependencies.typescript = '^6.0.0';
      writeFileSync(join(projectFolder, 'package.json'), JSON.stringify(packageJson));

      expect(() => service.apply('typescript', { projectFolder })).toThrow(
        /scripts\.typecheck.*devDependencies\.typescript/s,
      );
      expect(readJson(projectFolder, 'package.json').devDependencies.typescript).toBe('^6.0.0');
    });

    it('does not record the module in the history when it is refused', () => {
      const { service, projectFolder } = initialized();
      writeFileSync(join(projectFolder, 'tsconfig.json'), '{}');

      expect(() => service.apply('typescript', { projectFolder })).toThrow(ModuleConflictError);

      expect(
        readJson(projectFolder, '.crafttype/modules/history.json').modules.map(({ slug }: { slug: string }) => slug),
      ).toEqual(['init']);
    });

    it('replaces the conflicting items with force', () => {
      const { service, projectFolder } = initialized();
      writeFileSync(join(projectFolder, 'README.md'), 'my readme');

      service.apply('init', { projectFolder, projectName: 'other' }, { onConflict: 'overwrite' });

      expect(readFileSync(join(projectFolder, 'README.md'), 'utf8')).toContain('# other');
      expect(readJson(projectFolder, 'package.json').name).toBe('other');
    });

    it('refuses first to overwrite a file that existed before the first module', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      writeFileSync(join(projectFolder, 'README.md'), 'existing');

      expect(() => service.apply('init', { projectFolder })).toThrow(ModuleConflictError);
      expect(existsSync(join(projectFolder, 'package.json'))).toBe(false);
    });
  });

  describe('conflict policy', () => {
    const initialized = () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder, projectName: 'shop' });
      service.apply('typescript', { projectFolder });
      return { service, projectFolder };
    };
    const edit = (projectFolder: string) => {
      writeFileSync(join(projectFolder, 'tsconfig.json'), '{ "custom": true }');
      const packageJson = readJson(projectFolder, 'package.json');
      packageJson.scripts.typecheck = 'tsc -b';
      delete packageJson.devDependencies['@types/node'];
      writeFileSync(join(projectFolder, 'package.json'), JSON.stringify(packageJson));
    };

    it('counts what is created when the project is new, then everything unchanged when applying again', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();

      const first = service.apply('init', { projectFolder, projectName: 'shop' });
      const second = service.apply('init', { projectFolder, projectName: 'shop' });

      expect(first.report).toMatchObject({ replaced: 0, unchanged: 0, skipped: 0, conflicts: 0 });
      expect(first.report.created).toBeGreaterThan(0);
      expect(second.report).toEqual({
        created: 0,
        edited: 0,
        replaced: 0,
        unchanged: first.report.created,
        kept: 0,
        skipped: 0,
        conflicts: 0,
      });
    });

    it('keeps the existing items and applies the rest with skip', () => {
      const { service, projectFolder } = initialized();
      edit(projectFolder);

      const { report, changes } = service.apply('typescript', { projectFolder }, { onConflict: 'skip' });

      expect(readFileSync(join(projectFolder, 'tsconfig.json'), 'utf8')).toBe('{ "custom": true }');
      const packageJson = readJson(projectFolder, 'package.json');
      expect(packageJson.scripts.typecheck).toBe('tsc -b');
      expect(packageJson.devDependencies['@types/node']).toBeDefined();
      expect(report).toMatchObject({ created: 1, skipped: 2, replaced: 0, conflicts: 0 });
      expect(changes.filter(({ decision }) => decision === 'skip').map(({ target }) => target)).toEqual([
        'tsconfig.json',
        'typecheck',
      ]);
    });

    it('records the module in the history with skip', () => {
      const { service, projectFolder } = initialized();
      edit(projectFolder);

      service.apply('typescript', { projectFolder }, { onConflict: 'skip' });

      expect(
        readJson(projectFolder, '.crafttype/modules/history.json').modules.map(({ slug }: { slug: string }) => slug),
      ).toEqual(['init', 'typescript']);
    });

    it('replaces and counts the replacements with overwrite', () => {
      const { service, projectFolder } = initialized();
      edit(projectFolder);

      const { report } = service.apply('typescript', { projectFolder }, { onConflict: 'overwrite' });

      expect(report).toMatchObject({ created: 1, replaced: 2, skipped: 0 });
      expect(readJson(projectFolder, 'package.json').scripts.typecheck).toBe('tsc --noEmit');
    });

    it('simulates without writing or recording anything, even when there are conflicts', () => {
      const { service, projectFolder } = initialized();
      edit(projectFolder);
      const before = readFileSync(join(projectFolder, 'package.json'), 'utf8');
      const historyBefore = readFileSync(join(projectFolder, '.crafttype/modules/history.json'), 'utf8');

      const { dryRun, report, changes } = service.apply('typescript', { projectFolder }, { dryRun: true });

      expect(dryRun).toBe(true);
      expect(report).toMatchObject({ created: 1, conflicts: 2 });
      expect(changes.find(({ target }) => target === 'tsconfig.json')?.decision).toBe('conflict');
      expect(readFileSync(join(projectFolder, 'package.json'), 'utf8')).toBe(before);
      expect(readFileSync(join(projectFolder, 'tsconfig.json'), 'utf8')).toBe('{ "custom": true }');
      expect(readFileSync(join(projectFolder, '.crafttype/modules/history.json'), 'utf8')).toBe(historyBefore);
    });

    describe('dependency versions', () => {
      const setTypescriptVersion = (projectFolder: string, version: string) => {
        const packageJson = readJson(projectFolder, 'package.json');
        packageJson.devDependencies.typescript = version;
        writeFileSync(join(projectFolder, 'package.json'), JSON.stringify(packageJson));
      };

      it('keeps a version newer than the catalog without seeing a conflict', () => {
        const { service, projectFolder } = initialized();
        setTypescriptVersion(projectFolder, '99.0.0');

        const { report } = service.apply('typescript', { projectFolder });

        expect(report).toMatchObject({ kept: 1, conflicts: 0 });
        expect(readJson(projectFolder, 'package.json').devDependencies.typescript).toBe('99.0.0');
      });

      it('never moves a version backwards, even with overwrite', () => {
        const { service, projectFolder } = initialized();
        setTypescriptVersion(projectFolder, '99.0.0');

        const { report } = service.apply('typescript', { projectFolder }, { onConflict: 'overwrite' });

        expect(report).toMatchObject({ kept: 1, replaced: 0 });
        expect(readJson(projectFolder, 'package.json').devDependencies.typescript).toBe('99.0.0');
      });

      it('keeps a range that accepts the catalog version', () => {
        const { service, projectFolder } = initialized();
        setTypescriptVersion(projectFolder, '>=5');

        expect(service.apply('typescript', { projectFolder }).report.kept).toBe(1);
      });

      it('refuses a version older than the catalog, and replaces it with overwrite', () => {
        const { service, projectFolder } = initialized();
        setTypescriptVersion(projectFolder, '4.0.0');

        expect(() => service.apply('typescript', { projectFolder })).toThrow(/devDependencies\.typescript/);

        service.apply('typescript', { projectFolder }, { onConflict: 'overwrite' });
        expect(readJson(projectFolder, 'package.json').devDependencies.typescript).toBe(catalogTypescriptVersion());
      });

      it('applies the rest of the module when only a newer version differs', () => {
        const { service, projectFolder } = initialized();
        setTypescriptVersion(projectFolder, '99.0.0');
        const packageJson = readJson(projectFolder, 'package.json');
        delete packageJson.devDependencies['@types/node'];
        writeFileSync(join(projectFolder, 'package.json'), JSON.stringify(packageJson));

        const { report } = service.apply('typescript', { projectFolder });

        expect(report).toMatchObject({ created: 1, kept: 1 });
        expect(readJson(projectFolder, 'package.json').devDependencies['@types/node']).toBeDefined();
        expect(readJson(projectFolder, 'package.json').devDependencies.typescript).toBe('99.0.0');
      });
    });

    it('simulates what each policy would do', () => {
      const { service, projectFolder } = initialized();
      edit(projectFolder);

      const decisions = (onConflict: 'fail' | 'overwrite' | 'skip') =>
        service
          .apply('typescript', { projectFolder }, { dryRun: true, onConflict })
          .changes.map(({ decision }) => decision);

      expect(decisions('fail')).toContain('conflict');
      expect(decisions('overwrite')).toContain('overwrite');
      expect(decisions('skip')).toContain('skip');
    });

    it('simulates on a folder that does not exist yet without creating it', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = join(tmpDirForTest(), 'new');

      const { report } = service.apply('init', { projectFolder }, { dryRun: true });

      expect(report.created).toBeGreaterThan(0);
      expect(existsSync(projectFolder)).toBe(false);
    });

    it('always refuses by default and without writing anything', () => {
      const { service, projectFolder } = initialized();
      edit(projectFolder);

      expect(() => service.apply('typescript', { projectFolder })).toThrow(ModuleConflictError);
    });
  });

  describe('unreadable project files', () => {
    const withTypescriptPrerequisite = () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder });
      service.apply('typescript', { projectFolder });
      return { service, projectFolder };
    };

    it('reports an invalid package.json as a business error', () => {
      const { service, projectFolder } = withTypescriptPrerequisite();
      writeFileSync(join(projectFolder, 'package.json'), '{ oops');

      expect(() => service.apply('vitest', { projectFolder })).toThrow(InvalidProjectFileError);
      expect(() => service.apply('vitest', { projectFolder })).toThrow(/package\.json/);
    });

    it('refuses a package.json that is not an object', () => {
      const { service, projectFolder } = withTypescriptPrerequisite();
      writeFileSync(join(projectFolder, 'package.json'), '[]');

      expect(() => service.apply('vitest', { projectFolder })).toThrow(InvalidProjectFileError);
    });

    it.each([
      ['invalid JSON', '{ oops'],
      ['no module list', '{}'],
      ['malformed modules', '{"modules":[{"slug":1}]}'],
    ])('reports a history with %s as a business error', (_name, content) => {
      const { service, projectFolder } = withTypescriptPrerequisite();
      writeFileSync(join(projectFolder, '.crafttype/modules/history.json'), content);

      expect(() => service.apply('vitest', { projectFolder })).toThrow(InvalidProjectFileError);
    });
  });
  describe('properties specific to a module', () => {
    const database = () => createModulesApplicationService({ clock, extraResources: databaseModuleResources });

    it('passes the typed values to the module factory', () => {
      const service = database();
      const projectFolder = tmpDirForTest();

      service.apply('database', { projectFolder, databaseName: 'shop', poolSize: '25', migrations: false });

      const { scripts } = readJson(projectFolder, 'package.json');
      expect(scripts).toEqual({ 'db:info': 'echo shop:25' });
    });

    it('records these values in the history and gives them back to the following modules', () => {
      const service = database();
      const projectFolder = tmpDirForTest();
      service.apply('database', { projectFolder, databaseName: 'shop' });

      service.apply('database-seed', { projectFolder });

      const { modules } = readJson(projectFolder, '.crafttype/modules/history.json');
      expect(modules[0].properties).toEqual({ databaseName: 'shop', poolSize: 10, migrations: true });
      expect(modules[1].properties).toEqual({ databaseName: 'shop' });
      expect(readJson(projectFolder, 'package.json').scripts['db:seed']).toBe('echo seed shop');
    });

    it('lets an explicit value win over the one from the history', () => {
      const service = database();
      const projectFolder = tmpDirForTest();
      service.apply('database', { projectFolder, databaseName: 'shop' });

      service.apply('database-seed', { projectFolder, databaseName: 'other' }, { onConflict: 'overwrite' });

      expect(readJson(projectFolder, 'package.json').scripts['db:seed']).toBe('echo seed other');
    });

    it('refuses a mandatory property that is missing, invalid, or not declared by the module', () => {
      const service = database();
      const projectFolder = tmpDirForTest();

      expect(() => service.apply('database', { projectFolder })).toThrow(MissingPropertyError);
      expect(() => service.apply('database', { projectFolder, databaseName: 'shop', poolSize: 0 })).toThrow(
        InvalidPropertyError,
      );
      expect(() => service.apply('database', { projectFolder, databaseName: 'shop', serverPort: 4000 })).toThrow(
        InvalidPropertyError,
      );
      expect(existsSync(join(projectFolder, 'package.json'))).toBe(false);
    });
  });
  describe('modification of existing files', () => {
    const MAIN = 'src/webapp/main.ts';
    const withVueApp = () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      for (const module of ['init', 'typescript', 'vue-app']) {
        service.apply(module, { projectFolder });
      }
      return { service, projectFolder };
    };
    const lines = (folder: string) => readFileSync(join(folder, MAIN), 'utf8').split('\n');

    it('inserts the code before the needles and keeps what the team added', () => {
      const { service, projectFolder } = withVueApp();
      writeFileSync(
        join(projectFolder, MAIN),
        `${readFileSync(join(projectFolder, MAIN), 'utf8')}console.info('custom');\n`,
      );

      const { report } = service.apply('pinia', { projectFolder });

      expect(report).toMatchObject({ created: 1, edited: 1, conflicts: 0 });
      expect(lines(projectFolder)).toEqual([
        "import { createApp } from 'vue';",
        "import App from './App.vue';",
        "import { createPinia } from 'pinia';",
        '// crafttype-needle-main-imports',
        '',
        'const app = createApp(App);',
        'app.use(createPinia());',
        '// crafttype-needle-main-plugins',
        "app.mount('#app');",
        "console.info('custom');",
        '',
      ]);
      expect(readJson(projectFolder, 'package.json').dependencies).toHaveProperty('pinia');
    });

    it('changes nothing more when applying the module again', () => {
      const { service, projectFolder } = withVueApp();
      service.apply('pinia', { projectFolder });
      const before = readFileSync(join(projectFolder, MAIN), 'utf8');

      const { report } = service.apply('pinia', { projectFolder });

      expect(report).toMatchObject({ created: 0, edited: 0, unchanged: 2 });
      expect(readFileSync(join(projectFolder, MAIN), 'utf8')).toBe(before);
    });

    it('applies the modification whatever the conflict policy', () => {
      for (const onConflict of ['fail', 'skip', 'overwrite'] as const) {
        const { service, projectFolder } = withVueApp();

        expect(service.apply('pinia', { projectFolder }, { onConflict }).report.edited).toBe(1);
        expect(readFileSync(join(projectFolder, MAIN), 'utf8')).toContain('app.use(createPinia());');
      }
    });

    it('shows the modification in a dry run without touching the file or the history', () => {
      const { service, projectFolder } = withVueApp();
      const before = readFileSync(join(projectFolder, MAIN), 'utf8');

      const { changes } = service.apply('pinia', { projectFolder }, { dryRun: true });

      expect(changes.find(({ target }) => target === MAIN)).toMatchObject({ kind: 'edit', decision: 'edit' });
      expect(readFileSync(join(projectFolder, MAIN), 'utf8')).toBe(before);
      expect(
        readJson(projectFolder, '.crafttype/modules/history.json').modules.map(({ slug }: { slug: string }) => slug),
      ).not.toContain('pinia');
    });

    it('writes nothing when a needle has been removed', () => {
      const { service, projectFolder } = withVueApp();
      const withoutNeedle = readFileSync(join(projectFolder, MAIN), 'utf8').replace(
        '// crafttype-needle-main-plugins\n',
        '',
      );
      writeFileSync(join(projectFolder, MAIN), withoutNeedle);
      const packageJson = readFileSync(join(projectFolder, 'package.json'), 'utf8');

      expect(() => service.apply('pinia', { projectFolder })).toThrow(NeedleError);
      expect(() => service.apply('pinia', { projectFolder }, { dryRun: true })).toThrow(NeedleError);

      expect(readFileSync(join(projectFolder, MAIN), 'utf8')).toBe(withoutNeedle);
      expect(readFileSync(join(projectFolder, 'package.json'), 'utf8')).toBe(packageJson);
      expect(
        readJson(projectFolder, '.crafttype/modules/history.json').modules.map(({ slug }: { slug: string }) => slug),
      ).not.toContain('pinia');
    });

    it.each([
      ['pinia then vue-router', ['pinia', 'vue-router']],
      ['vue-router then pinia', ['vue-router', 'pinia']],
    ])('combines two modules on the same file: %s', (_, modules) => {
      const { service, projectFolder } = withVueApp();

      for (const module of modules) service.apply(module, { projectFolder });
      for (const module of modules) service.apply(module, { projectFolder });

      const main = lines(projectFolder);
      for (const line of [
        "import { createPinia } from 'pinia';",
        "import { router } from './router.js';",
        'app.use(createPinia());',
        'app.use(router);',
      ]) {
        expect(
          main.filter((candidate) => candidate === line),
          line,
        ).toHaveLength(1);
      }
      expect(main.indexOf('// crafttype-needle-main-imports')).toBeGreaterThan(
        main.indexOf("import { router } from './router.js';"),
      );
      expect(main.indexOf('// crafttype-needle-main-plugins')).toBeGreaterThan(main.indexOf('app.use(router);'));
      expect(readFileSync(join(projectFolder, 'src/webapp/App.vue'), 'utf8')).toContain(
        '    <RouterView />\n    <!-- crafttype-needle-app-template -->',
      );
    });

    describe('server modules', () => {
      const withServer = (serverPort?: number) => {
        const service = createModulesApplicationService({ clock });
        const projectFolder = tmpDirForTest();
        for (const module of ['init', 'typescript', 'vitest']) service.apply(module, { projectFolder });
        service.apply('fastify-server', serverPort === undefined ? { projectFolder } : { projectFolder, serverPort });
        return { service, projectFolder };
      };
      const read = (folder: string, path: string) => readFileSync(join(folder, path), 'utf8');

      it.each([
        ['config then logs', ['config', 'logs']],
        ['logs then config', ['logs', 'config']],
      ])('config and logs each modify their file: %s', (_, modules) => {
        const { service, projectFolder } = withServer();

        for (const module of modules) service.apply(module, { projectFolder });
        for (const module of modules)
          expect(service.apply(module, { projectFolder }).report).toMatchObject({
            created: 0,
            edited: 0,
            conflicts: 0,
          });

        expect(read(projectFolder, 'src/server/main.ts')).toContain(
          '  loadConfig,\n  // crafttype-needle-main-settings-steps',
        );
        expect(read(projectFolder, 'src/server/app.ts')).toContain(
          '    { genReqId },\n    // crafttype-needle-app-server-options-parts',
        );
      });

      it('config has no port of its own: it completes the one from fastify-server', () => {
        const { service, projectFolder } = withServer(4321);

        service.apply('config', { projectFolder });

        expect(read(projectFolder, 'src/server/main.ts')).toContain('port: 4321');
        expect(read(projectFolder, 'src/server/config.ts')).not.toContain('4321');
        expect(() => service.apply('config', { projectFolder, serverPort: 5000 })).toThrow(InvalidPropertyError);
        expect(readJson(projectFolder, '.crafttype/modules/history.json').modules.at(-1).properties).toEqual({});
      });

      it('logs records no property and adds no dependency', () => {
        const { service, projectFolder } = withServer();
        const before = readJson(projectFolder, 'package.json');

        service.apply('logs', { projectFolder });

        expect(readJson(projectFolder, 'package.json')).toEqual(before);
        expect(readJson(projectFolder, '.crafttype/modules/history.json').modules.at(-1).properties).toEqual({});
      });

      it('require fastify-server', () => {
        const service = createModulesApplicationService({ clock });
        const projectFolder = tmpDirForTest();
        service.apply('init', { projectFolder });

        expect(() => service.apply('config', { projectFolder })).toThrow(MissingModuleDependenciesError);
        expect(() => service.apply('logs', { projectFolder })).toThrow(MissingModuleDependenciesError);
      });
    });

    it('explains that the file to modify cannot be found', () => {
      const { service, projectFolder } = withVueApp();
      rmSync(join(projectFolder, MAIN));

      expect(() => service.apply('pinia', { projectFolder })).toThrow(/src\/webapp\/main\.ts: file not found/);
    });
  });

  describe('destinations of a module', () => {
    it.each(['../outside.txt', 'src/../../outside.txt'])(
      'refuses %j, which leaves the project folder, and writes nothing',
      (path) => {
        const parent = tmpDirForTest();
        const projectFolder = join(parent, 'app');
        const module = moduleBuilder(ModulePropertiesDefinition.builder().build().resolve({ projectFolder }))
          .addFile(from('init').template('editorconfig'), path)
          .build();

        expect(() => createModulesApplicationService().applyModule(module)).toThrow(InvalidDestinationError);
        expect(existsSync(join(parent, 'outside.txt'))).toBe(false);
      },
    );

    it('refuses a module that declares the same file under two spellings, and writes nothing', () => {
      const projectFolder = tmpDirForTest();
      const module = moduleBuilder(ModulePropertiesDefinition.builder().build().resolve({ projectFolder }))
        .addFile(from('init').template('editorconfig'), 'src/a.txt')
        .addFile(from('init').template('editorconfig'), 'src/x/../a.txt')
        .build();

      expect(() => createModulesApplicationService().applyModule(module)).toThrow(DuplicateDestinationError);
      expect(existsSync(join(projectFolder, 'src'))).toBe(false);
    });
  });

  describe('replacing a file that other modules completed', () => {
    const completedServer = () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      for (const slug of ['init', 'typescript', 'vitest', 'fastify-server', 'config', 'logs']) {
        service.apply(slug, slug === 'init' ? { projectFolder, projectName: 'shop' } : { projectFolder });
      }
      return { service, projectFolder };
    };

    it('warns, naming the file and the modules whose insertions are lost', () => {
      const { service, projectFolder } = completedServer();

      const { warnings, report } = service.apply('fastify-server', { projectFolder }, { onConflict: 'overwrite' });

      expect(report.replaced).toBeGreaterThan(0);
      expect(warnings).toEqual([
        'src/server/app.ts is replaced, and logs had inserted code in it: apply logs again to restore it',
        'src/server/main.ts is replaced, and config had inserted code in it: apply config again to restore it',
      ]);
    });

    it('shows the same warnings in a dry run', () => {
      const { service, projectFolder } = completedServer();

      const { warnings } = service.apply(
        'fastify-server',
        { projectFolder },
        { onConflict: 'overwrite', dryRun: true },
      );

      expect(warnings).toHaveLength(2);
    });

    it('ignores a history entry whose module no longer exists, and still warns about the others', () => {
      const { service, projectFolder } = completedServer();
      const path = join(projectFolder, '.crafttype/modules/history.json');
      const history = JSON.parse(readFileSync(path, 'utf8'));
      history.modules.push({ slug: 'removed-module', properties: {}, appliedAt: '2026-10-20T10:00:00.000Z' });
      writeFileSync(path, JSON.stringify(history));

      const { warnings } = service.apply('fastify-server', { projectFolder }, { onConflict: 'overwrite' });

      expect(warnings).toHaveLength(2);
    });

    it('does not hide an unexpected error raised while rebuilding a history entry', () => {
      const exploding = moduleResource()
        .slug('exploding')
        .propertiesDefinition(ModulePropertiesDefinition.builder().build())
        .apiDoc('Test', 'Fails with a bug that is not an error of the tool')
        .standalone()
        .tags('test')
        .factory(() => {
          throw new TypeError('bug in a module');
        });
      const service = createModulesApplicationService({ clock, extraResources: [exploding] });
      const projectFolder = tmpDirForTest();
      for (const slug of ['init', 'typescript', 'vitest', 'fastify-server']) {
        service.apply(slug, slug === 'init' ? { projectFolder, projectName: 'shop' } : { projectFolder });
      }
      const path = join(projectFolder, '.crafttype/modules/history.json');
      const history = JSON.parse(readFileSync(path, 'utf8'));
      history.modules.push({ slug: 'exploding', properties: {}, appliedAt: '2026-10-20T10:00:00.000Z' });
      writeFileSync(path, JSON.stringify(history));
      // A file the module would have to replace: without one, there is nothing to check and no entry is rebuilt.
      writeFileSync(join(projectFolder, 'src/server/main.ts'), '// edited by hand\n');

      expect(() => service.apply('fastify-server', { projectFolder }, { onConflict: 'overwrite' })).toThrow(
        'bug in a module',
      );
    });

    it('says nothing when no other module completed the replaced file, or when nothing is replaced', () => {
      const { service, projectFolder } = completedServer();

      expect(service.apply('init', { projectFolder }, { onConflict: 'overwrite' }).warnings).toEqual([]);
      expect(service.apply('fastify-server', { projectFolder }, { onConflict: 'skip' }).warnings).toEqual([]);
    });
  });

  describe('state of a project', () => {
    const project = (slug: string, properties: Record<string, string | number>) => ({
      slug,
      properties,
      appliedAt: '2026-10-20T10:00:00.000Z',
    });
    const custom = (slug: string, definition: ModulePropertiesDefinition) =>
      moduleResource()
        .slug(slug)
        .propertiesDefinition(definition)
        .apiDoc('Test', `Module ${slug}`)
        .standalone()
        .tags('test')
        .factory((properties) => moduleBuilder(properties).build());

    it('has nothing applied in an empty folder, and proposes the default values', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = join(tmpDirForTest(), 'My Shop');

      const state = service.projectState(projectFolder);

      expect(state.projectFolder).toBe(projectFolder);
      expect(state.applied).toEqual([]);
      expect(state.presets['init']).toEqual({ projectName: 'my-shop' });
      expect(state.presets['fastify-server']).toEqual({ serverPort: 3000 });
      expect(state.presets['typescript']).toEqual({});
    });

    it('lists the applied modules in the order of application', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder, projectName: 'shop' });
      service.apply('typescript', { projectFolder });

      const { applied } = service.projectState(projectFolder);

      expect(applied).toEqual([
        { slug: 'init', properties: { projectName: 'shop' }, appliedAt: '2026-10-20T10:00:00.000Z' },
        { slug: 'typescript', properties: {}, appliedAt: '2026-10-20T10:00:00.000Z' },
      ]);
    });

    it('proposes the values already chosen in the project rather than the defaults', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      service.apply('init', { projectFolder, projectName: 'shop' });
      for (const slug of ['typescript', 'vitest']) service.apply(slug, { projectFolder });
      service.apply('fastify-server', { projectFolder, serverPort: 4100 });

      const { presets } = service.projectState(projectFolder);

      expect(presets['init']).toEqual({ projectName: 'shop' });
      expect(presets['fastify-server']).toEqual({ serverPort: 4100 });
      expect(presets['vue-app']).toEqual({ projectName: 'shop', serverPort: 4100 });
    });

    it('reads the history once, so that what is applied and what is proposed come from the same state', () => {
      const root = resourcesRoot();
      const files = new FileSystemProjectFiles();
      const history = new FileSystemModulesHistory(files);
      const reads: string[] = [];
      const service = new ModulesApplicationService({
        resources: allModuleResources(new FileSystemNodePackagesVersionsReader(root)),
        files,
        resourcesReader: new FileSystemModuleResourcesReader(root),
        renderer: new MustacheTemplateRenderer(),
        history: {
          list: (folder) => {
            reads.push(folder);
            return history.list(folder);
          },
          record: (folder, applied) => history.record(folder, applied),
        },
        versions: new SemverVersionComparator(),
        paths: new NodePathNormalizer(),
        simulator: new OverlayProjectSimulator(files),
        clock,
      });
      const projectFolder = tmpDirForTest();

      service.projectState(projectFolder);

      expect(reads).toEqual([projectFolder]);
    });

    it('reports an invalid history instead of ignoring it', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      mkdirSync(join(projectFolder, '.crafttype/modules'), { recursive: true });
      writeFileSync(join(projectFolder, '.crafttype/modules/history.json'), '{"modules": 3}');

      expect(() => service.projectState(projectFolder)).toThrow(InvalidProjectFileError);
    });

    it('proposes no value for a mandatory property without default, and the values of the other properties', () => {
      const withMandatory = custom(
        'with-mandatory',
        ModulePropertiesDefinition.builder()
          .addString('owner', { description: 'Owner', mandatory: true })
          .addString('flavor', { description: 'Flavor', defaultValue: 'vanilla' })
          .build(),
      );
      const onlyMandatory = custom(
        'only-mandatory',
        ModulePropertiesDefinition.builder().addString('owner', { description: 'Owner', mandatory: true }).build(),
      );
      const service = createModulesApplicationService({ clock, extraResources: [withMandatory, onlyMandatory] });

      const { presets } = service.projectState(tmpDirForTest());

      expect(presets['with-mandatory']).toEqual({ flavor: 'vanilla' });
      expect(presets['only-mandatory']).toEqual({});
      expect(presets['init']).toEqual({ projectName: expect.any(String) });
    });

    it('proposes no value for a recorded value that is no longer valid, and the values of the other properties', () => {
      const service = createModulesApplicationService({ clock });
      const projectFolder = tmpDirForTest();
      mkdirSync(join(projectFolder, '.crafttype/modules'), { recursive: true });
      writeFileSync(
        join(projectFolder, '.crafttype/modules/history.json'),
        JSON.stringify({
          modules: [project('init', { projectName: 'shop' }), project('fastify-server', { serverPort: 70000 })],
        }),
      );

      const { presets } = service.projectState(projectFolder);

      expect(presets['fastify-server']).toEqual({});
      expect(presets['vue-app']).toEqual({ projectName: 'shop' });
      expect(presets['init']).toEqual({ projectName: 'shop' });
    });

    it('does not hide an unexpected error raised while computing the default values', () => {
      const exploding = custom(
        'exploding-default',
        ModulePropertiesDefinition.builder()
          .addString('flavor', {
            description: 'Flavor',
            defaultValue: () => {
              throw new TypeError('bug in a default value');
            },
          })
          .build(),
      );
      const service = createModulesApplicationService({ clock, extraResources: [exploding] });

      expect(() => service.projectState(tmpDirForTest())).toThrow('bug in a default value');
    });
  });

  describe('history of an unchanged module', () => {
    const later = () => new Date('2026-10-21T09:00:00Z');
    const historyOf = (folder: string) => readFileSync(join(folder, '.crafttype/modules/history.json'), 'utf8');

    it('is left as it is when the module is applied again with nothing to change', () => {
      const projectFolder = tmpDirForTest();
      const first = createModulesApplicationService({ clock });
      first.apply('init', { projectFolder, projectName: 'shop' });
      first.apply('typescript', { projectFolder });
      const before = historyOf(projectFolder);

      const { report } = createModulesApplicationService({ clock: later }).apply('init', { projectFolder });

      expect(report).toMatchObject({ created: 0, replaced: 0, edited: 0 });
      expect(historyOf(projectFolder)).toBe(before);
    });

    it('is left as it is when the existing newer dependency versions are kept', () => {
      const projectFolder = tmpDirForTest();
      const first = createModulesApplicationService({ clock });
      first.apply('init', { projectFolder });
      first.apply('typescript', { projectFolder });
      const packageJson = readJson(projectFolder, 'package.json');
      packageJson.devDependencies.typescript = '^99.0.0';
      writeFileSync(join(projectFolder, 'package.json'), JSON.stringify(packageJson));
      const before = historyOf(projectFolder);

      const { report } = createModulesApplicationService({ clock: later }).apply('typescript', { projectFolder });

      expect(report.kept).toBe(1);
      expect(historyOf(projectFolder)).toBe(before);
    });

    it('is recorded again when something was written', () => {
      const projectFolder = tmpDirForTest();
      createModulesApplicationService({ clock }).apply('init', { projectFolder });
      rmSync(join(projectFolder, '.editorconfig'));

      createModulesApplicationService({ clock: later }).apply('init', { projectFolder });

      expect(readJson(projectFolder, '.crafttype/modules/history.json').modules[0].appliedAt).toBe(
        '2026-10-21T09:00:00.000Z',
      );
    });

    it('is recorded again when the properties differ, even if nothing was written', () => {
      const projectFolder = tmpDirForTest();
      createModulesApplicationService({ clock }).apply('init', { projectFolder, projectName: 'shop' });

      createModulesApplicationService({ clock: later }).apply(
        'init',
        { projectFolder, projectName: 'other' },
        { onConflict: 'skip' },
      );

      expect(readJson(projectFolder, '.crafttype/modules/history.json').modules[0]).toMatchObject({
        properties: { projectName: 'other' },
        appliedAt: '2026-10-21T09:00:00.000Z',
      });
    });
  });

  // A permission cannot be taken away from root, nor from a Windows file.
  describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('after an I/O failure', () => {
    const FILES_BEFORE_VUE_APP = ['init', 'typescript', 'vitest', 'prettier', 'fastify-server'] as const;

    const applyAll = (projectFolder: string, modules: readonly string[]) => {
      const service = createModulesApplicationService({ clock });
      for (const slug of modules) {
        service.apply(slug, slug === 'init' ? { projectFolder, projectName: 'shop' } : { projectFolder });
      }
    };

    const tree = (folder: string, prefix = ''): Record<string, string> =>
      Object.assign(
        {},
        ...readdirSync(join(folder, prefix), { withFileTypes: true }).map((entry) => {
          const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
          return entry.isDirectory() ? tree(folder, path) : { [path]: readFileSync(join(folder, path), 'utf8') };
        }),
      );

    const setWritable = (folder: string, writable: boolean) => {
      chmodSync(folder, writable ? 0o755 : 0o555);
    };

    it('may leave the project partly written, and applying the module again completes it', () => {
      const projectFolder = tmpDirForTest();
      applyAll(projectFolder, FILES_BEFORE_VUE_APP);
      setWritable(join(projectFolder, 'src'), false);

      try {
        expect(() => applyAll(projectFolder, ['vue-app'])).toThrow(/EACCES/);
      } finally {
        setWritable(join(projectFolder, 'src'), true);
      }
      // Partly written: a file of the module is there, the history entry is not.
      expect(existsSync(join(projectFolder, 'vite.config.ts'))).toBe(true);
      expect(
        readJson(projectFolder, '.crafttype/modules/history.json').modules.map(({ slug }: { slug: string }) => slug),
      ).not.toContain('vue-app');

      applyAll(projectFolder, ['vue-app']);

      const reference = tmpDirForTest();
      applyAll(reference, [...FILES_BEFORE_VUE_APP, 'vue-app']);
      expect(tree(projectFolder)).toEqual(tree(reference));
    });
  });

  describe('immutability', () => {
    const serviceOver = (resources: ModuleResource[]) => {
      const root = resourcesRoot();
      const files = new FileSystemProjectFiles();
      return new ModulesApplicationService({
        resources,
        files,
        resourcesReader: new FileSystemModuleResourcesReader(root),
        renderer: new MustacheTemplateRenderer(),
        history: new FileSystemModulesHistory(files),
        versions: new SemverVersionComparator(),
        paths: new NodePathNormalizer(),
        simulator: new OverlayProjectSimulator(files),
        clock,
      });
    };
    const catalog = () => [...allModuleResources(new FileSystemNodePackagesVersionsReader(resourcesRoot()))];

    it('is not affected by a later change to the catalog array it was built from', () => {
      const resources = catalog();
      const service = serviceOver(resources);
      const size = resources.length;

      resources.length = 0;

      expect(service.list()).toHaveLength(size);
      expect(service.find('init').slug).toBe('init');
    });

    it('lists the modules without letting the caller modify them', () => {
      const service = serviceOver(catalog());

      expect(() => (service.list() as ModuleResource[]).pop()).toThrow(TypeError);
    });
  });
});
