import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { consumeDesktopTakeover, isDesktopWriterConflict, releaseDesktopWriter } from './desktopTakeover';

const thread = '11111111-1111-7111-8111-111111111111';
const child = { pid: 123, uid: 501, ppid: 120, command: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex app-server', marker: 'child-generation' };
const parent = { pid: 120, uid: 501, ppid: 1, command: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT', marker: 'parent-generation' };
function fixture() {
    let signaled = false;
    const signal = vi.fn(() => { signaled = true; });
    return { platform: 'darwin', uid: 501, ownPid: 999,
        holders: vi.fn(async () => [123]),
        info: vi.fn(async (pid: number) => pid === 120 ? parent : signaled ? null : child),
        signal, sleep: vi.fn(async () => {}), now: () => 100, shouldContinue: () => true };
}
describe('desktop writer takeover', () => {
    it('only classifies the actual native writer rejection', () => {
        expect(isDesktopWriterConflict(new Error('thread x already has an active writer'))).toBe(true);
        for (const value of [new Error('busy'), new Error('RPC timeout'), new Error('another HAPI execution'), null]) expect(isDesktopWriterConflict(value)).toBe(false);
    });
    it('checks holder and parent generations twice, then sends SIGTERM only', async () => {
        const deps = fixture();
        await releaseDesktopWriter(thread, '/tmp/home', 998, deps);
        expect(deps.holders).toHaveBeenCalledTimes(2);
        expect(deps.signal).toHaveBeenCalledExactlyOnceWith(123, 'SIGTERM');
    });
    it('does nothing if the writer already released', async () => {
        const deps = fixture(); deps.holders.mockResolvedValue([]);
        await releaseDesktopWriter(thread, '/tmp/home', 998, deps);
        expect(deps.signal).not.toHaveBeenCalled();
    });
    it.each(['linux', 'win32'])('refuses unsupported platform %s', async platform => {
        const deps = { ...fixture(), platform };
        await expect(releaseDesktopWriter(thread, '/tmp/home', 998, deps)).rejects.toThrow('macOS');
        expect(deps.signal).not.toHaveBeenCalled();
    });
    it.each([['invalid', '/tmp/home'], [thread, 'relative']])('rejects invalid scope %s', async (id, home) => {
        const deps = fixture();
        await expect(releaseDesktopWriter(id, home, 998, deps)).rejects.toThrow(); expect(deps.signal).not.toHaveBeenCalled();
    });
    it('refuses multiple holders and the private HAPI engine', async () => {
        const deps = fixture(); deps.holders.mockResolvedValue([123, 124]);
        await expect(releaseDesktopWriter(thread, '/tmp/home', 998, deps)).rejects.toThrow('Multiple');
        deps.holders.mockResolvedValue([123]);
        await expect(releaseDesktopWriter(thread, '/tmp/home', 123, deps)).rejects.toThrow('unverified');
        expect(deps.signal).not.toHaveBeenCalled();
    });
    it.each([
        { ...child, uid: 502 }, { ...child, marker: '' },
        { ...child, command: '/tmp/codex app-server' },
        { ...child, command: child.command.replace(' app-server', '-copy app-server') },
        { ...child, command: `${child.command} proxy` }
    ])('rejects foreign or unverified writers', async candidate => {
        const deps = fixture(); deps.info.mockImplementation(async pid => pid === 120 ? parent : candidate);
        await expect(releaseDesktopWriter(thread, '/tmp/home', 998, deps)).rejects.toThrow(); expect(deps.signal).not.toHaveBeenCalled();
    });
    it('never accepts an unverified desktop parent', async () => {
        const deps = fixture(); deps.info.mockImplementation(async pid => pid === 120 ? { ...parent, command: '/tmp/ChatGPT' } : child);
        await expect(releaseDesktopWriter(thread, '/tmp/home', 998, deps)).rejects.toThrow('verified desktop'); expect(deps.signal).not.toHaveBeenCalled();
    });
    it('rejects an owner change just before signaling', async () => {
        const deps = fixture(); deps.holders.mockResolvedValueOnce([123]).mockResolvedValueOnce([124]);
        await expect(releaseDesktopWriter(thread, '/tmp/home', 998, deps)).rejects.toThrow('changed'); expect(deps.signal).not.toHaveBeenCalled();
    });
    it('rejects PID reuse and cancellation just before signaling', async () => {
        const deps = fixture(); let reads = 0;
        deps.info.mockImplementation(async pid => pid === 120 ? parent : { ...child, marker: ++reads === 1 ? child.marker : 'replacement' });
        await expect(releaseDesktopWriter(thread, '/tmp/home', 998, deps)).rejects.toThrow('generation'); expect(deps.signal).not.toHaveBeenCalled();
        const canceled = fixture(); let calls = 0;
        await expect(releaseDesktopWriter(thread, '/tmp/home', 998, { ...canceled, shouldContinue: () => ++calls === 1 })).rejects.toThrow('canceled');
        expect(canceled.signal).not.toHaveBeenCalled();
    });
    it('does not escalate to SIGKILL on timeout', async () => {
        const deps = fixture(); let time = 0;
        deps.info.mockImplementation(async pid => pid === 120 ? parent : child);
        await expect(releaseDesktopWriter(thread, '/tmp/home', 998, { ...deps, now: () => time, sleep: async ms => { time += ms; } })).rejects.toThrow('no forced kill');
        expect(deps.signal).toHaveBeenCalledExactlyOnceWith(123, 'SIGTERM');
    });
    it('persists consumption across processes/relaunches and rejects stale or future grants', async () => {
        const directory = await mkdtemp('/tmp/hapi-takeover-test-');
        const grant = { id: thread, expiresAt: 1100 };
        try {
            await consumeDesktopTakeover(directory, grant, 1000);
            await expect(consumeDesktopTakeover(directory, grant, 1000)).rejects.toThrow();
            await expect(consumeDesktopTakeover(directory, grant, 1100)).rejects.toThrow('expired');
            await expect(consumeDesktopTakeover(directory, { ...grant, expiresAt: 200000 }, 1000)).rejects.toThrow('expired');
        } finally { await rm(directory, { recursive: true, force: true }); }
    });
});
