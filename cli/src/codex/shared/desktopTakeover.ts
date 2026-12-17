import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { mkdir, open } from 'node:fs/promises';
import { getProcessStartMarker } from '@/utils/process';
import type { CodexDesktopLease } from '@hapi/protocol/codexDesktopLease';

const run = promisify(execFile);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const DESKTOP_WRITER_CONFLICT = 'CODEX_DESKTOP_WRITER_CONFLICT';
export function isDesktopWriterConflict(error: unknown): boolean {
    return error instanceof Error && /already has an active writer/i.test(error.message);
}

type Info = { pid: number; uid: number; ppid: number; command: string; marker: string };
type Dependencies = {
    platform: string; uid: number; ownPid: number;
    holders(path: string): Promise<number[]>;
    info(pid: number): Promise<Info | null>;
    signal(pid: number, signal: 'SIGTERM'): void;
    sleep(ms: number): Promise<void>;
    now(): number;
    shouldContinue(): boolean;
};
const defaults: Dependencies = {
    platform: process.platform, uid: process.getuid?.() ?? -1, ownPid: process.pid,
    async holders(path) {
        try {
            const { stdout } = await run('/usr/sbin/lsof', ['-t', '--', path], { timeout: 5_000, maxBuffer: 65536 });
            const tokens = stdout.trim().split(/\s+/).filter(Boolean);
            if (tokens.some(value => !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new Error('Invalid writer PID');
            return [...new Set(tokens.map(Number))];
        } catch (error) {
            const e = error as { code?: number; stdout?: string; stderr?: string };
            if (e.code === 1 && !e.stdout?.trim() && !e.stderr?.trim()) return [];
            throw error;
        }
    },
    async info(pid) {
        try {
            const { stdout } = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'uid=', '-o', 'ppid=', '-o', 'command='], { timeout: 5_000, maxBuffer: 65536 });
            const match = stdout.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
            const marker = getProcessStartMarker(pid);
            return match && marker ? { pid, uid: Number(match[1]), ppid: Number(match[2]), command: match[3], marker } : null;
        } catch (error) { if ((error as { code?: number }).code === 1) return null; throw error; }
    },
    signal: (pid, signal) => { process.kill(pid, signal); },
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: Date.now, shouldContinue: () => true
};
function suffix(command: string, path: string): string | null {
    if (!command.startsWith(path)) return null;
    const rest = command.slice(path.length);
    return !rest || /^\s/.test(rest) ? rest.trim() : null;
}
async function verified(pid: number, ownServerPid: number, deps: Dependencies): Promise<{ holder: Info; parent: Info }> {
    if (pid <= 1 || pid === deps.ownPid || pid === ownServerPid || deps.uid < 0) throw new Error('Refusing an unverified writer');
    const holder = await deps.info(pid);
    if (!holder || holder.uid !== deps.uid || holder.ppid <= 1 || !holder.marker) throw new Error('Writer identity unavailable');
    const roots = ['/Applications/ChatGPT.app', join(homedir(), 'Applications/ChatGPT.app')];
    for (const root of roots) {
        const paths = ['Contents/Resources/codex-cli/bin/codex', 'Contents/Resources/codex', 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'];
        const native = paths.some(path => {
            const args = suffix(holder.command, join(root, path));
            return args !== null && /(?:^|\s)app-server(?:\s|$)/.test(args)
                && !/(?:^|\s)app-server\s+(?:proxy|daemon|generate-\S+)/.test(args);
        });
        if (!native) continue;
        const parent = await deps.info(holder.ppid);
        const args = parent && suffix(parent.command, join(root, 'Contents/MacOS/ChatGPT'));
        if (parent?.uid === deps.uid && parent.marker && (args === '' || args === '--codex-browser-background-networking-disabled')) return { holder, parent };
    }
    throw new Error('Writer is not a verified desktop Codex child; no process was stopped');
}

/** Consume before even trying resume. Crash/relaunch cannot reuse a confirmation. */
export async function consumeDesktopTakeover(directory: string, grant: NonNullable<CodexDesktopLease['takeover']>, now = Date.now()): Promise<void> {
    if (!UUID.test(grant.id) || grant.expiresAt <= now || grant.expiresAt > now + 120_000) throw new Error('Desktop takeover confirmation expired');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = await open(join(directory, `${grant.id}.used`), 'wx', 0o600);
    try { await file.sync(); } finally { await file.close(); }
}

/** macOS only. Never kill the desktop App, a HAPI worker, or an unknown owner.
 * The verified desktop child may serve other desktop threads: UI must warn. */
export async function releaseDesktopWriter(threadId: string, home: string, ownServerPid: number, overrides: Partial<Dependencies> = {}): Promise<void> {
    const deps = { ...defaults, ...overrides };
    if (deps.platform !== 'darwin' || !UUID.test(threadId) || !isAbsolute(home)) throw new Error('Desktop takeover is only supported for verified macOS threads');
    if (!deps.shouldContinue()) throw new Error('Desktop takeover canceled');
    const path = join(home, 'thread-writer-locks', `${threadId}.lock`);
    const holders = await deps.holders(path);
    if (holders.length === 0) return;
    if (holders.length !== 1) throw new Error('Multiple writer holders; no process was stopped');
    const owner = await verified(holders[0], ownServerPid, deps);
    const again = await deps.holders(path);
    if (again.length === 0) return;
    if (again.length !== 1 || again[0] !== owner.holder.pid) throw new Error('Writer changed during takeover');
    const confirmed = await verified(again[0], ownServerPid, deps);
    if (JSON.stringify(owner) !== JSON.stringify(confirmed)) throw new Error('Writer process generation changed');
    if (!deps.shouldContinue()) throw new Error('Desktop takeover canceled');
    deps.signal(owner.holder.pid, 'SIGTERM');
    const deadline = deps.now() + 10_000;
    while (deps.now() < deadline) {
        const current = await deps.info(owner.holder.pid);
        if (!current || current.marker !== owner.holder.marker) return;
        await deps.sleep(100);
    }
    throw new Error('Desktop writer did not exit after SIGTERM; no forced kill was attempted');
}
