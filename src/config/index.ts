// config/index.ts: the home folder, protege.yaml and the API key
//
// Settings live in protege.yaml, never secrets. The API key comes only from PROTEGE_API_KEY or ~/.protege/.env.
// Each check gives back a problem line or none, like storage's; load only after its check found no problem.
//
// Contents:
//   1. The home folder: homeFolder()
//   2. Settings: checkConfig(), loadConfig()
//   3. The API key: checkApiKey(), loadApiKey()

// ── 1. The home folder ──

/** ~/.protege, or PROTEGE_HOME if set. No file access; api/ calls it once and passes it down */
export function homeFolder(): string { throw new Error("not built yet"); }


// ── 2. Settings ──

/** A problem line if protege.yaml can't be read or has a bad setting; none = fine (a missing file is fine) */
export async function checkConfig(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** The settings, with defaults for anything left out */
export async function loadConfig(home: string): Promise<Config> { throw new Error("not built yet"); }

/** What protege.yaml holds. A provider's own settings live in its file, not here */
export type Config = {
  knowledge: { enabled: boolean };            // default false
  tools: { search: "off" | "protege" };       // default "off"
};


// ── 3. The API key ──

/** A problem line if there's no key in PROTEGE_API_KEY or ~/.protege/.env; none = fine. Checks it's there, nothing more */
export async function checkApiKey(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** The key: PROTEGE_API_KEY first, then .env */
export async function loadApiKey(home: string): Promise<string> { throw new Error("not built yet"); }