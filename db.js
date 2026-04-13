const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id        SERIAL PRIMARY KEY,
      text      TEXT        NOT NULL,
      status    TEXT        NOT NULL DEFAULT 'todo',
      priority  INTEGER     NOT NULL DEFAULT 5,
      created   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  console.log('Base de datos lista.');
}

async function getTasks(status) {
  const where = status ? `WHERE status = $1` : '';
  const params = status ? [status] : [];
  const { rows } = await pool.query(
    `SELECT * FROM tasks ${where} ORDER BY
       CASE WHEN status = 'done' THEN 1 ELSE 0 END,
       priority DESC, created DESC`,
    params
  );
  return rows;
}

async function addTask(text, priority = 5, status = 'todo') {
  const { rows } = await pool.query(
    `INSERT INTO tasks (text, priority, status) VALUES ($1, $2, $3) RETURNING *`,
    [text, priority, status]
  );
  return rows[0];
}

async function updateTask(id, fields) {
  const allowed = ['text', 'status', 'priority'];
  const updates = [];
  const values  = [];
  let i = 1;

  for (const [key, val] of Object.entries(fields)) {
    if (allowed.includes(key)) {
      updates.push(`${key} = $${i++}`);
      values.push(val);
    }
  }
  if (!updates.length) throw new Error('Nada que actualizar');
  updates.push(`updated = NOW()`);
  values.push(id);

  const { rows } = await pool.query(
    `UPDATE tasks SET ${updates.join(', ')} WHERE id = $${i} RETURNING *`,
    values
  );
  return rows[0] || null;
}

async function deleteTask(id) {
  const { rowCount } = await pool.query(`DELETE FROM tasks WHERE id = $1`, [id]);
  return rowCount > 0;
}

async function findTask(query) {
  const { rows } = await pool.query(
    `SELECT * FROM tasks WHERE text ILIKE $1 ORDER BY created DESC LIMIT 5`,
    [`%${query}%`]
  );
  return rows;
}

module.exports = { initDB, getTasks, addTask, updateTask, deleteTask, findTask };
