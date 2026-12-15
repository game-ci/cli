import { fsSync, path } from '../../../dependencies.ts';

class UnityProject {
  static get libraryFolder() {
    return 'Library';
  }

  static getLibraryFolder(projectPath: string) {
    return `${projectPath}/${UnityProject.libraryFolder}`;
  }

  static getAssetsFolder(projectPath: string) {
    return path.join(projectPath, 'Assets');
  }

  /**
   * Unity refuses to open a project without an Assets directory, and reports
   * it as a confusing "Couldn't set project path to: ..." error rather than
   * naming the missing folder. Git does not track empty directories, so a
   * project whose Assets folder is empty (e.g. a package-only repo with an
   * embedded package under Packages/) ships without it and fails only once
   * Unity starts inside the container.
   */
  static assertAssetsDirectory(projectPath: string) {
    const assetsPath = UnityProject.getAssetsFolder(projectPath);
    let isDirectory = false;
    try {
      isDirectory = fsSync.statSync(assetsPath).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (isDirectory) return;

    throw new Error(String.dedent`
      No Assets directory found at ${path.resolve(assetsPath)}.

      Unity requires a project to have an Assets directory, even when it is empty. Git does not track empty directories, so an empty Assets folder can be silently missing from a fresh checkout. Create it and commit a placeholder file to keep it:

        mkdir -p Assets
        touch Assets/.gitkeep
    `);
  }
}

export { UnityProject };
