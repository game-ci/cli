import { System } from '../../model/system/system.ts';

export class GitDetector {
  private readonly projectPath: string;

  constructor(projectPath: string) {
    this.projectPath = projectPath;
  }

  /**
   * Whether the project path lies inside a git work tree. A project without
   * one (e.g. a Unity project around an embedded package's repository) is
   * valid; so is a host without git. Both answer false instead of throwing,
   * because System.run rejects on any non-zero exit.
   */
  public async isGitRepository(): Promise<boolean> {
    try {
      await System.run(`git -C '${this.projectPath}' rev-parse`, undefined, { silent: true });

      return true;
    } catch (error) {
      log.debug(`Skipping git branch detection for ${this.projectPath}:`, (error as Error).message.trim());

      return false;
    }
  }

  public async getCurrentBranch() {
    // GitHub pull request, GitHub non pull request
    let branchName = this.headRef || this.ref?.slice(11);

    // Local
    if (!branchName) {
      const { output } = await System.run('git branch --show-current', undefined, { cwd: this.projectPath });
      branchName = output;
    }

    return branchName;
  }

  /**
   * For pull requests we can reliably use GITHUB_HEAD_REF
   * @deprecated
   */
  private get headRef() {
    return process.env.GITHUB_HEAD_REF;
  }

  /**
   * For branches GITHUB_REF will have format `refs/heads/feature-branch-1`
   * @deprecated
   */
  private get ref() {
    return process.env.GITHUB_REF;
  }
}
