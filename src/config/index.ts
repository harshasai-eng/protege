/** ~/.protege, or PROTEGE_HOME if set. No file access; api/ calls it once and passes it down */
export function homeFolder(): string { throw new Error("not built yet"); }

/** A problem line if protege.yaml can't be read or has a bad setting; none = fine (a missing file is fine) */
export async function checkConfig(home: string): Promise<string | null> { throw new Error("not built yet"); }

export async function loadConfig(home: string): Promise<Config> { throw new Error("not built yet"); }

export type Config = {
  knowledge: { enabled: boolean };
  tools: { search: "off" | "protege" };
};

/** A problem line if there's no key in PROTEGE_API_KEY or ~/.protege/.env; none = fine. Checks it's there, nothing more */
export async function checkApiKey(home: string): Promise<string | null> { throw new Error("not built yet"); }

/** The key: PROTEGE_API_KEY first, then .env */
export async function loadApiKey(home: string): Promise<string> { throw new Error("not built yet"); }
