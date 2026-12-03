export function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = "/" + database;
  return url.toString();
}
