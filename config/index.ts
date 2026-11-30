// config/: settings, the API key, paths, the home folder, the error log, the version
export { type Config, configSchema } from "./settings.ts";
export { API_KEY_ENV, ConfigError, loadApiKey, loadConfig } from "./load.ts";
export { type ProtegePaths, protegeHome, protegePaths } from "./paths.ts";
export { prepareHome } from "./home.ts";
export { logError, pruneLogs } from "./errorLog.ts";
export { HARNESS_VERSION } from "./version.ts";
