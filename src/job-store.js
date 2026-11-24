const crypto = require('node:crypto');
const { pool, query } = require('./db');

async function enqueueStageJobs(runId, stages) {
  for (const stage of stages) {
    const jobId = `job-${crypto.randomUUID().slice(0, 12)}`;
    await query('INSERT INTO jobs(job_id, run_id, job_type, idempotency_key, deadline_at) VALUES($1,$2,$3,$4,NOW() + INTERVAL \'10 minutes\') ON CONFLICT (idempotency_key) DO NOTHING', [jobId, runId, stage, `${runId}:${stage}`]);
  }
}

async function claimNextJob(workerId, runId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query("SELECT job_id, run_id, job_type, attempt_count FROM jobs WHERE run_id = $1 AND available_at <= NOW() AND (lease_expires_at IS NULL OR lease_expires_at < NOW()) AND result_artifact_id IS NULL ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1", [runId]);
    if (!result.rows[0]) { await client.query('COMMIT'); return null; }
    const job = result.rows[0];
    await client.query("UPDATE jobs SET lease_expires_at = NOW() + INTERVAL '2 minutes', attempt_count = attempt_count + 1 WHERE job_id = $1", [job.job_id]);
    await client.query('COMMIT');
    return { ...job, workerId };
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}

async function completeJob(jobId, resultArtifactId) { await query('UPDATE jobs SET result_artifact_id = $2, lease_expires_at = NULL WHERE job_id = $1', [jobId, resultArtifactId]); }

module.exports = { enqueueStageJobs, claimNextJob, completeJob };
