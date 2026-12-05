// Dump and restore through the MariaDB container of docker-compose.yml, with the client tools that ship
// in the same image as the server (mariadb-dump / mariadb 13.0.2), so nothing has to be installed on the host.
//
//   dumpDatabase()    mariadb-dump [--dump-history] --single-transaction --skip-dump-date --hex-blob <db>
//   restoreDatabase() mariadb <db> < file
//
// Gzip is done here, in Node, so the same file works with or without Docker (`gunzip -c f | mariadb db`).
// Credentials go through MYSQL_PWD in the exec environment, never on a command line.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { config, ROOT_DIR } from '../config/index.js';

const IDENT = /^[A-Za-z0-9_]{1,64}$/;

function checkName(what, value) {
  if (!IDENT.test(value)) throw new Error(`${what} must match [A-Za-z0-9_]{1,64}: ${JSON.stringify(value)}`);
  return value;
}

/** argv for `docker compose exec` running `tool` in the db service as the application user. */
export function composeExecArgs(tool, toolArgs, { user = config.db.user } = {}) {
  return ['compose', 'exec', '-T', '-e', 'MYSQL_PWD', 'db', tool, '-u', checkName('user', user), ...toolArgs];
}

function run(tool, toolArgs, { stdin, stdout, user, password = config.db.password }) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', composeExecArgs(tool, toolArgs, { user }), {
      cwd: ROOT_DIR, env: { ...process.env, MYSQL_PWD: password }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    const done = new Promise((res) => child.on('close', res));
    const io = [];
    if (stdin) io.push(pipeline(stdin, child.stdin)); else child.stdin.end();
    if (stdout) io.push(pipeline(child.stdout, stdout)); else child.stdout.resume();
    Promise.all([done, ...io]).then(([code]) => {
      if (code === 0) resolve({ stderr });
      else reject(Object.assign(new Error(`${tool} exited with code ${code}: ${stderr.trim()}`), { code, stderr }));
    }, reject);
  });
}

/**
 * Writes a gzip-compressed dump of `database` to `file`. With `history` (the default) the dump carries
 * every historical row version of the system-versioned tables, with its original row_start/row_end.
 */
export async function dumpDatabase({ database = config.db.database, file, history = true, user, password } = {}) {
  const args = [...(history ? ['--dump-history'] : []), '--single-transaction', '--skip-dump-date', '--hex-blob',
    '--default-character-set=utf8mb4', checkName('database', database)];
  const tmp = `${file}.tmp`;
  // Node writes a gzip header with mtime 0, so an identical dump gives a byte-identical file.
  const gzip = zlib.createGzip({ level: 9 });
  const out = fs.createWriteStream(tmp);
  const writing = pipeline(gzip, out);
  try {
    await run('mariadb-dump', args, { stdout: gzip, user, password });
    await writing;
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return { file, bytes: fs.statSync(file).size };
}

/** Restores a dump written by dumpDatabase() (gzip or plain SQL) into `database`. */
export async function restoreDatabase({ database = config.db.database, file, user, password } = {}) {
  const raw = fs.createReadStream(file);
  const input = file.endsWith('.gz') ? raw.pipe(zlib.createGunzip()) : raw;
  await run('mariadb', ['--default-character-set=utf8mb4', checkName('database', database)], { stdin: input, user, password });
}
