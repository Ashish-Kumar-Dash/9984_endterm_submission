/** The part of the library we use. Its package.json `exports` hides its own index.d.ts from `nodenext` resolution. */
declare module 'better-sqlite3-multiple-ciphers' {
  export interface Statement {
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number };
    iterate(...params: unknown[]): IterableIterator<unknown>;
    all(...params: unknown[]): unknown[];
  }
  export interface Db {
    pragma(source: string): unknown;
    exec(source: string): void;
    prepare(source: string): Statement;
    transaction<T>(fn: () => T): () => T;
    close(): void;
  }
  const Database: new (path: string) => Db;
  export default Database;
}
