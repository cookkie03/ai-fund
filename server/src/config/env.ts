/** Names of the environment variables the product reads, and the one function that reads them. */

/** Any dictionary of names and values: the Runtime passes one per account, a test a small one. */
export type Env = Readonly<Record<string, string | undefined>>;

export const RUNTIME_URL = "AI_FUND_RUNTIME_URL";
export const API_TOKEN = "AI_FUND_API_TOKEN";
export const API_HOST = "AI_FUND_API_HOST";
export const API_PORT = "AI_FUND_API_PORT";
export const ACCOUNT_LABEL = "AI_FUND_ACCOUNT_LABEL";
export const DATA_DIR = "AI_FUND_DATA_DIR";
export const DB = "AI_FUND_DB";
export const SECRETS_PATH = "AI_FUND_SECRETS_PATH";
export const BACKUP_DIR = "AI_FUND_BACKUP_DIR";

/** The variable `name` from `env` (the process variables if omitted), or `fallback` when it is not set. */
export function envValue(name: string, env?: Env): string | undefined;
export function envValue(name: string, env: Env | undefined, fallback: string): string;
/** The value of an environment variable, or the fallback when it is not set. */
export function envValue(name: string, env: Env = process.env, fallback?: string): string | undefined {
  return env[name] ?? fallback;
}
