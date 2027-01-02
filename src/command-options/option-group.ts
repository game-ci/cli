import type { YargsInstance } from '../dependencies.ts';

const ungroupedOptions = (yargs: YargsInstance): string[] => {
  const { key: names, alias } = (yargs as any).getOptions();
  const grouped = Object.values((yargs as any).getGroups()).flat();
  const aliases = Object.values(alias).flat();

  return Object.keys(names).filter((name) => !grouped.includes(name) && !aliases.includes(name));
};

/** Puts the options that `configure` adds under their own title in `--help`, except those it gave a title itself. */
export const configureOptionGroup = async (
  title: string,
  yargs: YargsInstance,
  configure: (yargs: YargsInstance) => Promise<unknown> | unknown,
): Promise<void> => {
  const before = ungroupedOptions(yargs);
  await configure(yargs);
  const added = ungroupedOptions(yargs).filter((name) => !before.includes(name));

  if (added.length > 0) yargs.group(added, title);
};
