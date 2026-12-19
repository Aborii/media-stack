// Runs the docker CLI. Everything the page does to Docker goes through here,
// so the tests swap in a fake and nothing real is touched.
import { execFile } from 'node:child_process';

export type RunResult = { code: number; stdout: string; stderr: string };
export type Run = (args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<RunResult>;

// compose reads the process environment for ${VAR} in compose files, so it
// gets only what it needs: a variable set on this container must never leak
// into another stack's settings.
const CLEAN_ENV: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: '/tmp' };

export const runDocker: Run = (args, opts = {}) =>
  new Promise((resolve) => {
    execFile(
      'docker',
      args,
      { cwd: opts.cwd, env: CLEAN_ENV, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err && code !== 0 ? err.message : '') });
      },
    );
  });

export async function must(run: Run, args: string[], opts?: { cwd?: string; timeoutMs?: number }): Promise<string> {
  const r = await run(args, opts);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(' ')}: ${(r.stderr || r.stdout).trim().slice(-400)}`);
  return r.stdout;
}
