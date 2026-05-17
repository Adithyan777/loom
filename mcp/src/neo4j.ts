import neo4j, { Driver } from 'neo4j-driver';

let driver: Driver | null = null;

export function getDriver(): Driver {
  if (driver) return driver;
  const uri = process.env.NEO4J_URI ?? 'bolt://localhost:7687';
  const user = process.env.NEO4J_USER ?? 'neo4j';
  const password = process.env.NEO4J_PASSWORD ?? 'loomdevpassword';
  driver = neo4j.driver(uri, neo4j.auth.basic(user, password));
  return driver;
}

export type Neo4jPing =
  | { ok: true; version: string; returned: number }
  | { ok: false; error: string };

export async function pingNeo4j(): Promise<Neo4jPing> {
  try {
    const d = getDriver();
    const session = d.session();
    try {
      const compRes = await session.run(
        'CALL dbms.components() YIELD name, versions RETURN name, versions[0] AS version LIMIT 1'
      );
      const r0 = compRes.records[0];
      const version = r0 ? `${r0.get('name')} ${r0.get('version')}` : 'unknown';
      const ret = await session.run('RETURN 1 AS n');
      const n = ret.records[0].get('n');
      const returned = typeof n === 'number' ? n : n.toNumber();
      return { ok: true, version, returned };
    } finally {
      await session.close();
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    return { ok: false, error };
  }
}

export async function closeDriver(): Promise<void> {
  if (driver) {
    await driver.close();
    driver = null;
  }
}
