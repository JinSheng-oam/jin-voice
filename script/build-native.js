const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'dist_native');
const version = process.env.GITHUB_SHA || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
if (!/^[a-f0-9]{40}$/.test(version)) throw new Error('Invalid build revision');
fs.mkdirSync(output, { recursive: true });
const stage = fs.mkdtempSync(path.join(output, 'build-'));
try {
    const env = { ...process.env, VITE_GO_BACKEND: '1', VITE_SERVER_URL: '', CGO_ENABLED: '0' };
    execFileSync(process.platform === 'win32' ? 'cmd.exe' : 'pnpm',
        [...(process.platform === 'win32' ? ['/d','/c','pnpm'] : []), '--prefix', 'client', 'run', 'build'],
        { cwd: root, env, stdio: 'inherit' });
    const src = path.join(root, 'server-go');
    for (const file of fs.readdirSync(src)) {
        if (/^(go\.(mod|sum)|[\w-]+\.go)$/.test(file)) fs.copyFileSync(path.join(src, file), path.join(stage, file));
    }
    fs.cpSync(path.join(root, 'client/dist'), path.join(stage, 'public'), { recursive: true });
    fs.cpSync(path.join(root, 'server/prisma/migrations'), path.join(stage, 'migrations'), { recursive: true });
    const binary = (env.GOOS || process.platform).startsWith('win') ? 'jinvoice.exe' : 'jinvoice';
    execFileSync('go', ['build', '-tags=bundled', '-trimpath', '-ldflags', '-s -w -X main.version=' + version,
        '-o', path.join(output, binary), '.'], { cwd: stage, env, stdio: 'inherit' });
} finally {
    fs.rmSync(stage, { recursive: true });
}
