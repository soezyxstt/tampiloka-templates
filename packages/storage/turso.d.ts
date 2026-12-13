import type { Client } from '@libsql/client';
import type { Database } from './index.d.ts';

export interface TursoBindings {
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
}

export function tursoClient(bindings: TursoBindings): Client;
export function databaseFromClient(client: Client): Database;
export function createTursoDatabase(bindings: TursoBindings): Database;
