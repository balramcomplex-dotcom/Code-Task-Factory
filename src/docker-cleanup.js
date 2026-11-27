const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);

function imageNames(runId) {
  if (!/^run-[a-z0-9]+$/i.test(String(runId))) throw new Error('Invalid run ID');
  return [`forge-base-val:${runId}`, `forge-py-val:${runId}`, `forge-oracle:${runId}`];
}

async function cleanupDockerForRun(runId) {
  const images = imageNames(runId);
  const removed = [];
  const missing = [];
  const failures = [];
  for (const image of images) {
    try {
      await exec('docker', ['image', 'inspect', image], { maxBuffer: 1024 * 1024 });
    } catch (error) {
      if (error.code === 1) { missing.push(image); continue; }
      failures.push({ image, error: error.stderr || error.message });
      continue;
    }
    try {
      await exec('docker', ['image', 'rm', '--force', image], { maxBuffer: 1024 * 1024 });
      removed.push(image);
    } catch (error) {
      failures.push({ image, error: error.stderr || error.message });
    }
  }
  if (failures.length) {
    const error = new Error(`Docker cleanup failed for ${failures.map(item => item.image).join(', ')}`);
    error.details = { removed, missing, failures };
    throw error;
  }
  return { removed, missing, failures: [] };
}

module.exports = { cleanupDockerForRun, imageNames };
