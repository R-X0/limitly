/**
 * Ambient types for embedded-postgres (its bundled .d.ts uses "exports",
 * which this project's classic Node module resolution cannot read).
 */
declare module "embedded-postgres" {
  export interface EmbeddedPostgresOptions {
    databaseDir: string;
    user: string;
    password: string;
    port: number;
    persistent?: boolean;
    onLog?: (msg: string) => void;
  }
  export default class EmbeddedPostgres {
    constructor(options: EmbeddedPostgresOptions);
    initialise(): Promise<void>;
    start(): Promise<void>;
    stop(): Promise<void>;
    createDatabase(name: string): Promise<void>;
    dropDatabase(name: string): Promise<void>;
  }
}
