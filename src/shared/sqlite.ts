export type SqlInputValue = null | number | bigint | string | Uint8Array;
export type SqlRow = Record<string, unknown>;

export interface SqlStatement {
  run(...params: readonly SqlInputValue[]): {
    readonly changes: number | bigint;
    readonly lastInsertRowid: number | bigint;
  };
  get(...params: readonly SqlInputValue[]): SqlRow | undefined;
  all(...params: readonly SqlInputValue[]): SqlRow[];
}

export interface ReadTx {
  prepare(sql: string): SqlStatement;
}

export interface WriteTx extends ReadTx {
  exec(sql: string): void;
}

export interface DbSession {
  withReadTx<T>(fn: (tx: ReadTx) => T): T;
  withWriteTx<T>(fn: (tx: WriteTx) => T): T;
  pragma<T = unknown>(statement: string): T;
  close(): void;
}
