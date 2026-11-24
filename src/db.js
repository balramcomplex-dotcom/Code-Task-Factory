const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://forge:forge_local_only@localhost:5432/forge_factory', allowExitOnIdle: true });

async function query(text, params) {
  const client = await pool.connect();
  try { return await client.query(text, params); } finally { client.release(); }
}

async function close() { await pool.end(); }

module.exports = { pool, query, close };
