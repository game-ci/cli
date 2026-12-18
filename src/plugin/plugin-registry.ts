import type {
  GameCIPlugin,
  EngineDetectorPlugin,
  CommandPlugin,
  OptionsPlugin,
  ProviderPlugin,
} from "./plugin-interface.ts";
import type { YargsInstance } from "../dependencies.ts";
import { CommandInterface } from "../command/command-interface.ts";

const globalLogger = typeof globalThis !== "undefined" && "log" in globalThis ? (globalThis as any).log : undefined;

/**
 * A built-in plugin whose module is only imported once a CLI invocation
 * actually needs it. Hints say which commands/options trigger that import;
 * the plugin manifest itself is not inspected until then.
 */
export type DeferredPlugin = {
  name: string;
  load: () => Promise<GameCIPlugin>;
  commands?: readonly string[];
  options?: readonly string[];
};

const matches = (pattern: string, value: string): boolean =>
  pattern === "*" || pattern === value || (pattern.endsWith("*") && value.startsWith(pattern.slice(0, -1)));

/**
 * Central plugin registry.
 *
 * Plugins register themselves here. The CLI core queries the registry
 * when it needs to detect engines, create commands, configure options,
 * or instantiate remote providers.
 */
export class PluginRegistry {
  private static plugins: GameCIPlugin[] = [];
  private static engineDetectors: EngineDetectorPlugin[] = [];
  private static commandPlugins: CommandPlugin[] = [];
  private static optionsPlugins: OptionsPlugin[] = [];
  private static providerConstructors: Map<string, new (bp: any) => ProviderPlugin> = new Map();
  private static deferred = new Map<string, DeferredPlugin>();
  private static loading = new Map<string, Promise<void>>();

  /**
   * Reserve a plugin name and defer its import until a matching command or
   * options configuration needs it. Registering the same name again is a no-op.
   */
  static registerLazy(plugin: DeferredPlugin): void {
    if (PluginRegistry.hasPlugin(plugin.name) || PluginRegistry.deferred.has(plugin.name)) return;

    PluginRegistry.deferred.set(plugin.name, plugin);
  }

  static isDeferred(name: string): boolean {
    return PluginRegistry.deferred.has(name);
  }

  /**
   * Import and register a deferred plugin if it has not been registered yet.
   */
  static async ensurePlugin(name: string): Promise<void> {
    if (PluginRegistry.hasPlugin(name)) {
      PluginRegistry.deferred.delete(name);
      return;
    }

    const inFlight = PluginRegistry.loading.get(name);
    if (inFlight) return inFlight;

    const descriptor = PluginRegistry.deferred.get(name);
    if (!descriptor) return;

    const pending = (async () => {
      const plugin = await descriptor.load();
      PluginRegistry.deferred.delete(name);
      await PluginRegistry.registerOnce(plugin);
    })().finally(() => {
      PluginRegistry.loading.delete(name);
    });
    PluginRegistry.loading.set(name, pending);

    return pending;
  }

  /** Import and register every deferred plugin whose hints match `command`. */
  static async ensureForCommand(command: string): Promise<void> {
    const names = [...PluginRegistry.deferred.values()]
      .filter((plugin) => plugin.commands?.some((pattern) => matches(pattern, command)))
      .map((plugin) => plugin.name);

    await Promise.all(names.map((name) => PluginRegistry.ensurePlugin(name)));
  }

  /** Import and register every deferred plugin whose hints match `engine`. */
  static async ensureForOptions(engine: string): Promise<void> {
    const names = [...PluginRegistry.deferred.values()]
      .filter((plugin) => plugin.options?.some((pattern) => matches(pattern, engine)))
      .map((plugin) => plugin.name);

    await Promise.all(names.map((name) => PluginRegistry.ensurePlugin(name)));
  }

  /** Import and register every deferred plugin. */
  static async ensureAllDeferred(): Promise<void> {
    await Promise.all([...PluginRegistry.deferred.keys()].map((name) => PluginRegistry.ensurePlugin(name)));
  }

  /**
   * Register a plugin. Indexes its engine detectors, commands, options, and providers.
   */
  static async register(plugin: GameCIPlugin): Promise<void> {
    PluginRegistry.plugins.push(plugin);

    if (plugin.engineDetectors) {
      PluginRegistry.engineDetectors.push(...plugin.engineDetectors);
    }

    if (plugin.commands) {
      PluginRegistry.commandPlugins.push(...plugin.commands);
    }

    if (plugin.options) {
      PluginRegistry.optionsPlugins.push(...plugin.options);
    }

    if (plugin.providers) {
      for (const [name, ctor] of Object.entries(plugin.providers)) {
        PluginRegistry.providerConstructors.set(name, ctor);
      }
    }

    if (plugin.onLoad) {
      await plugin.onLoad();
    }

    globalLogger?.info?.(`Plugin registered: ${plugin.name}${plugin.version ? ` v${plugin.version}` : ""}`);
  }

  /**
   * Register a plugin only once by name.
   */
  static async registerOnce(plugin: GameCIPlugin): Promise<void> {
    if (PluginRegistry.hasPlugin(plugin.name)) {
      return;
    }

    await PluginRegistry.register(plugin);
  }

  /**
   * Check whether a plugin with the given name is already registered.
   */
  static hasPlugin(name: string): boolean {
    return PluginRegistry.plugins.some((plugin) => plugin.name === name);
  }

  /**
   * Detect engine from project path by querying all registered engine detectors.
   * Returns the first match, or { engine: 'unknown', engineVersion: 'unknown' }.
   */
  static detectEngine(projectPath: string): { engine: string; engineVersion: string } {
    for (const detector of PluginRegistry.engineDetectors) {
      const result = detector.detect(projectPath);
      if (result && result.engine !== "unknown") {
        return result;
      }
    }

    return { engine: "unknown", engineVersion: "unknown" };
  }

  /**
   * Create a command for the given engine. Queries registered command plugins
   * for the engine, returning the first match. Plugins registered with
   * engine '*' are engine-agnostic (e.g. deploy commands, which apply to a
   * pre-built output folder regardless of which engine produced it) and are
   * checked after exact-engine matches, mirroring configureOptions' existing
   * '*' handling for options plugins.
   */
  static createCommand(engine: string, command: string, subCommands: string[]): CommandInterface | null {
    for (const plugin of PluginRegistry.commandPlugins) {
      if (plugin.engine === engine) {
        const cmd = plugin.createCommand(command, subCommands);
        if (cmd) return cmd;
      }
    }

    for (const plugin of PluginRegistry.commandPlugins) {
      if (plugin.engine === "*") {
        const cmd = plugin.createCommand(command, subCommands);
        if (cmd) return cmd;
      }
    }

    return null;
  }

  /**
   * Configure options from all plugins matching the given engine.
   */
  static async configureOptions(engine: string, yargs: YargsInstance): Promise<void> {
    await PluginRegistry.ensureForOptions(engine);

    for (const plugin of PluginRegistry.optionsPlugins) {
      if (plugin.engine === engine || plugin.engine === "*") {
        await plugin.configure(yargs);
      }
    }
  }

  /**
   * Instantiate a provider by strategy name.
   */
  static createProvider(strategy: string, buildParameters: any): ProviderPlugin | null {
    const Ctor = PluginRegistry.providerConstructors.get(strategy);
    if (!Ctor) return null;
    return new Ctor(buildParameters);
  }

  /**
   * List all registered provider strategy names.
   */
  static getAvailableProviders(): string[] {
    return Array.from(PluginRegistry.providerConstructors.keys());
  }

  /**
   * List all registered engine detector names.
   */
  static getRegisteredEngines(): string[] {
    return PluginRegistry.engineDetectors.map((d) => d.name);
  }

  /**
   * List all registered plugins.
   */
  static getRegisteredPlugins(): GameCIPlugin[] {
    return [...PluginRegistry.plugins];
  }

  /**
   * Reset the registry (for testing).
   */
  static reset(): void {
    PluginRegistry.plugins = [];
    PluginRegistry.engineDetectors = [];
    PluginRegistry.commandPlugins = [];
    PluginRegistry.optionsPlugins = [];
    PluginRegistry.providerConstructors = new Map();
    PluginRegistry.deferred = new Map();
    PluginRegistry.loading = new Map();
  }
}
