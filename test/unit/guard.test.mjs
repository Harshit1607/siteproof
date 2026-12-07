import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide } from '../../hooks/guard.mjs';
import { diffViolations } from '../../skills/siteproof/scripts/lib/rules.mjs';

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const edit = (file_path, new_string = 'x', old_string = 'y') => ({ tool_name: 'Edit', tool_input: { file_path, new_string, old_string } });
const patch = (body) => ({ tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n${body}\n*** End Patch` } });

test('blocks .env edits and writes', () => {
  for (const p of ['.env', 'C:\\repo\\.env.local', '/a/b/.env.production']) assert.ok(decide(edit(p), false), p);
  assert.ok(decide(bash('echo SECRET=1 > .env'), false));
  assert.ok(decide(bash('cp foo .env.local'), false));
  assert.equal(decide(edit('src/env.ts'), false), null);
  assert.equal(decide(edit('.envrc.md'), false), null);
});

test('blocks deploys and force pushes, allows normal push', () => {
  assert.ok(decide(bash('npx wrangler deploy'), false));
  assert.ok(decide(bash('pnpm run deploy'), false));
  assert.ok(decide(bash('git push --force origin main'), false));
  assert.ok(decide(bash('git push -f'), false));
  assert.ok(decide(bash('git push origin +main'), false));
  assert.ok(decide(bash('git push --force-with-lease'), false));
  assert.equal(decide(bash('git push -u origin siteproof/2026-09-22'), false), null);
  assert.equal(decide(bash('wrangler dev'), false), null);
});

test('during a fix run: no lint/TS config edits, no error suppression', () => {
  assert.ok(decide(edit('tsconfig.json'), true));
  assert.ok(decide(edit('eslint.config.mjs'), true));
  assert.ok(decide(edit('app/page.tsx', '// @ts-ignore\nfoo()'), true));
  assert.ok(decide(edit('next.config.ts', 'typescript: { ignoreBuildErrors: true }'), true));
  assert.equal(decide(edit('app/page.tsx', '// eslint-disable-next-line\nx', '// eslint-disable-next-line\ny'), true), null, 'pre-existing suppression kept');
  assert.equal(decide(edit('tsconfig.json'), false), null, 'outside a fix run the user may edit config');
});

test('Codex apply_patch edits get the same rules', () => {
  assert.ok(decide(patch('*** Update File: .env.local\n@@\n-A=1\n+A=2'), false));
  assert.ok(decide(patch('*** Add File: app/x.tsx\n+// @ts-nocheck\n+export {}'), true));
  assert.ok(decide(patch('*** Update File: tsconfig.json\n@@\n-  "strict": true\n+  "strict": false'), true));
  assert.equal(decide(patch('*** Update File: app/page.tsx\n@@\n-<img src="/a.png">\n+<Image src={a} alt="" />'), true), null);
});

test('hook exits 2 with a reason when blocking', () => {
  const guard = fileURLToPath(new URL('../../hooks/guard.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [guard], { input: JSON.stringify(bash('wrangler deploy')), encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /deploy/);
  assert.equal(spawnSync(process.execPath, [guard], { input: JSON.stringify(bash('ls')), encoding: 'utf8' }).status, 0);
});

test('commit gate: a Fix commit may not touch .env or lint/TS config, or add suppressions', () => {
  const diff = (path, lines) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${lines}`;
  assert.deepEqual(diffViolations(diff('app/page.tsx', '-<img src="/a.png">\n+<Image src={a} alt="" />')), []);
  assert.equal(diffViolations(diff('tsconfig.json', '-  "strict": true\n+  "strict": false')).length, 1);
  assert.match(diffViolations(diff('app/page.tsx', '+// @ts-ignore\n+foo()'))[0], /app\/page\.tsx.*@ts-ignore/);
  assert.deepEqual(diffViolations(diff('app/page.tsx', '-// eslint-disable-next-line\n-x\n+// eslint-disable-next-line\n+y')), [], 'moving an existing suppression is not adding one');
  assert.equal(diffViolations(`diff --git a/.env b/.env\nnew file mode 100644\n--- /dev/null\n+++ b/.env\n@@ -0,0 +1 @@\n+KEY=1`).length, 1);
  assert.deepEqual(diffViolations(diff('app/a.tsx', '--- not a header, a removed line starting with --')), [], 'hunk lines are never read as file headers');
});

test('force pushes are caught with git options before push, and only in the push itself', () => {
  for (const c of [
    'git -C /repo push --force origin main', 'git -c push.default=current push -f', 'git --git-dir=.git push -uf origin main',
    'git -C "/my repo" push origin +main', 'git push --mirror', 'git push --force-with-lease=main:abc origin main',
    'cd app && git push -f', 'FOO=1 git push --force', 'sudo -u ci git push -f', 'bash -c "git push --force origin main"',
    'powershell -Command git push --force', 'eval "git push -f"', 'git status; git push -f', '(cd app && git push -f)', 'echo $(git push -f)',
    'timeout 120 git push --force origin main', 'timeout -s KILL 60 git push -f', 'echo main | xargs -I{} git push -f origin {}',
  ]) assert.ok(decide(bash(c), false), c);
  for (const c of [
    'git push origin main && rm -rf .next', 'git push -u origin siteproof/2026-09-22 | tee push.log', 'git fetch -f origin',
    'git log --format=%H -n 1', 'rm -rf node_modules; git push',
  ]) assert.equal(decide(bash(c), false), null, c);
});

test('deploys to the common hosts are blocked; their non-deploy commands are not', () => {
  for (const c of [
    'npx wrangler versions deploy', 'wrangler versions upload', 'wrangler pages deploy out', 'wrangler --env prod deploy', 'wrangler rollback',
    'npx opennextjs-cloudflare upload', 'opennextjs-cloudflare deploy', 'pnpm dlx wrangler deploy', 'node_modules/.bin/wrangler deploy',
    'vercel --prod', 'vercel', 'npx vercel deploy --prebuilt', 'vercel promote https://x.vercel.app', 'vercel ./dist',
    'netlify deploy --prod', 'netlify deploy', 'npx netlify-cli deploy', 'npx vercel@latest --prod', 'npx -y @opennextjs/cloudflare@1.2 deploy', 'npx firebase-tools deploy', 'firebase deploy --only hosting', 'firebase hosting:channel:deploy pr-1',
    'fly deploy', 'gcloud run deploy web --source .', 'npm run deploy:prod', 'pnpm --filter web run deploy', 'yarn deploy',
    'pnpm wrangler deploy', 'yarn wrangler deploy', 'bun opennextjs-cloudflare deploy', 'pnpm --filter web exec wrangler deploy',
    'pnpm -F web wrangler versions deploy', 'timeout 600 npx wrangler deploy', 'stdbuf -oL npx vercel --prod',
    'doppler run -- wrangler deploy', 'npx dotenv-cli -- wrangler deploy', 'npx env-cmd -f .env.prod wrangler deploy',
    'op run --env-file=.env -- npx wrangler deploy', 'infisical run -- vercel --prod', 'doppler run -- git push --force',
    'infisical run --command "wrangler deploy"', 'doppler run --command="npm run deploy"', 'npx concurrently "wrangler deploy"',
    'watch -n 60 wrangler deploy', 'npx dotenvx run -f .env.prod wrangler deploy', 'ssh host wrangler deploy', 'ssh host "git push -f"',
    'command vercel --prod', 'ssh host vercel deploy', 'npx concurrently "vercel --prod"',
    'ssh host /usr/local/bin/wrangler deploy', 'doppler run -- ./node_modules/.bin/wrangler deploy', 'watch -n 60 node_modules/.bin/wrangler deploy',
    'ssh host "./node_modules/.bin/wrangler deploy"', 'node -e "require(\'child_process\').execSync(\'wrangler deploy\')"',
    'node scripts/release.mjs -- wrangler deploy',
    'echo "$(wrangler deploy)"', 'git commit -m "$(wrangler deploy)"', 'node S/proof.mjs status --x "$(wrangler deploy)"',
    'node S/proof.mjs status "`wrangler deploy`"', 'vercel env pull "$(echo x; git push -f)"',
    'cat <<EOF > notes.md\n$(wrangler deploy)\nEOF', "bash <<'EOF'\nwrangler deploy\nEOF", 'sh <<EOF\ngit push --force origin main\nEOF',
    "ssh host <<'EOF'\nnpx wrangler deploy\nEOF", "cat <<'EOF' | bash\nwrangler deploy\nEOF", 'cat <<EOF | ssh host\nwrangler deploy\nEOF',
    'echo "wrangler deploy" | bash', 'echo "git push -f" | sh', "printf 'vercel --prod' | bash", '(echo "wrangler deploy") | bash', "node <<'EOF'\nrequire('child_process').execSync('wrangler deploy')\nEOF",
  ]) assert.ok(decide(bash(c), false), c);
  for (const c of [
    'wrangler dev', 'wrangler versions list', 'npx opennextjs-cloudflare build', 'opennextjs-cloudflare preview', 'vercel dev', 'vercel env pull',
    'vercel --version', 'vercel build', 'netlify dev', 'netlify build', 'firebase emulators:start', 'grep -r vercel package.json',
    'echo "deploy with vercel --prod"', 'git commit -m "deploy to vercel"', 'npm run build', 'pnpm run deployment-notes',
    'pnpm wrangler dev', 'pnpm exec wrangler versions list', 'doppler run -- wrangler dev', 'npm run build -- --prod', 'npx concurrently "next dev" "wrangler dev"', 'ssh host ls', 'pnpm add -D wrangler',
    'node S/proof.mjs undo seo:x --reason cannot-apply --detail "redirects live in the vercel dashboard"',
    'find . -name "*.tsx" -exec grep -l vercel {} +', 'npm install -D vercel', 'pnpm add vercel', 'which vercel', 'npx which vercel',
    'npm view vercel version', "echo '$(vercel --prod)'", 'echo "\\$(vercel --prod)"',
    ...['a firebase deploy', 'a netlify deploy', 'a fly deploy', 'railway up', 'gcloud run deploy'].map(d => `node S/proof.mjs undo seo:x --reason cannot-apply --detail "needs ${d} to take effect"`), "sed -i 's/vercel deploy/x/' README.md", 'gh pr create --title "Speed: fix vercel analytics"',
    'gh pr create --title x --body "Run vercel deploy after merge"', 'gh issue comment 3 --body "needs a netlify deploy"','command -v vercel', 'yarn --version', 'timeout 60 wrangler dev',
  ]) assert.equal(decide(bash(c), false), null, c);
});

test('the base rules still hold underneath: their deploy and force-push phrases block anywhere', () => {
  for (const c of [
    'git commit -m "Document how to run wrangler deploy"', 'git commit -m "no force push here: git push -f is blocked"',
    'git -C app push -f origin main', 'echo wrangler deploy | bash', 'echo git push -f origin main | sh',
    "git commit -F - <<'EOF'\nrun npm run deploy after merging\nEOF",
  ]) assert.ok(decide(bash(c), false), c);
  assert.equal(decide(bash('git push origin main && rm -rf .next'), false), null);
});

test('heredoc bodies are data: commit and PR messages may mention deploys', () => {
  const body = "Document how to run vercel deploy\nDon't push; netlify deploy is the user's call\n";
  for (const c of [
    `git commit -m "$(cat <<'EOF'\n${body}EOF\n)"`,
    `gh pr create --title x --body "$(cat <<'EOF'\n${body}EOF\n)"`,
    `cat <<-"EOF" > notes.md\n${body}\tEOF`,
    `cat <<EOF > notes.md\n${body}EOF`,
    `git commit -F - <<'EOF'\n${body}EOF`, `cat <<'EOF' | tee notes.md > /dev/null\n${body}EOF`,
    'echo "deploy with vercel --prod" | grep vercel', 'echo "vercel --prod" > notes.md; bash setup.sh', 'echo "vercel --prod" || bash',
    'cat <<EOF | grep "a|b"\ndeploy notes: vercel --prod\nEOF', `tee notes.md <<'EOF'\n${body}EOF`,
  ]) assert.equal(decide(bash(c), false), null, c);
  assert.ok(decide(bash(`git commit -m "$(cat <<'EOF'\nmsg\nEOF\n)" && wrangler deploy`), false), 'a command after the heredoc still counts');
});

test('.env writes from PowerShell and node are blocked', () => {
  for (const c of [
    'Set-Content -Path .env -Value "KEY=1"', '"KEY=1" | Out-File .env.local', 'Add-Content .env "X=1"',
    'node -e "fs.writeFileSync(\'.env\', \'X=1\')"', 'node -e "require(\'fs\').appendFileSync(\'.env.production\', \'X\')"',
  ]) assert.ok(decide(bash(c), false), c);
  assert.equal(decide(bash('Get-Content .env'), false), null);
  assert.equal(decide(bash('Set-Content .envrc.md x'), false), null);
});

test('during a fix run: no lint config or suppressions of other linters, no loosened gate scripts', () => {
  for (const p of ['.eslintignore', 'jsconfig.json', 'apps/web/.oxlintrc.json', 'biome.jsonc']) assert.ok(decide(edit(p), true), p);
  assert.ok(decide(edit('app/page.tsx', '// biome-ignore lint/a11y/useAltText: x\n<img />'), true));
  assert.ok(decide(edit('app/page.tsx', '// oxlint-disable-next-line\nfoo()'), true));
  const pkg = (added, removed) => edit('package.json', added, removed);
  assert.ok(decide(pkg('"lint": "echo skip"', '"lint": "next lint"'), true), 'lint replaced by a no-op');
  assert.ok(decide(pkg('"build": "next build --no-lint"', '"build": "next build"'), true), 'build told not to lint');
  assert.ok(decide(pkg('"typecheck": "tsc --noEmit || true"', '"typecheck": "tsc --noEmit"'), true));
  assert.ok(decide(pkg('"scripts": {\n  "build": "next build"\n}', '"scripts": {\n  "build": "next build",\n  "lint": "eslint ."\n}'), true), 'lint script removed');
  assert.ok(decide({ tool_name: 'Write', tool_input: { file_path: 'package.json', content: '{"scripts":{"lint":"echo ok"}}' } }, true), 'whole-file write');
  assert.equal(decide(pkg('"build": "next build && next-sitemap"', '"build": "next build"'), true), null, 'adding a step keeps the gate');
  assert.equal(decide(pkg('"dependencies": { "next-sitemap": "^4" }', '"dependencies": {}'), true), null);
  assert.equal(decide(pkg('"lint": "echo skip"', '"lint": "next lint"'), false), null, 'outside a fix run the user may edit scripts');
});

test('during a fix run: a whole-file write of package.json is judged against the file on disk', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'siteproof-guard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'package.json'), '{"scripts":{"lint":"next lint --quiet","build":"next build"}}');
  const write = (content) => ({ tool_name: 'Write', tool_input: { file_path: join(cwd, 'package.json'), content }, cwd });
  assert.equal(decide(write('{"scripts":{"lint":"next lint --quiet","build":"next build"},"dependencies":{"next-sitemap":"^4"}}'), true), null, 'an existing --quiet is not newly loosened');
  assert.ok(decide(write('{"scripts":{"lint":"next lint --quiet","build":"next build --no-lint"}}'), true), 'build loosened relative to the file on disk');
  assert.ok(decide(write('{"scripts":{"lint":"next lint --quiet"}}'), true), 'build script dropped');
});

test('during a fix run: an insert-only patch is judged on the lines it adds, not the file on disk', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'siteproof-guard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'package.json'), '{"scripts":{"build":"next build"},"dependencies":{}}');
  writeFileSync(join(cwd, 'page.tsx'), '/* eslint-disable react/no-danger */\nexport default 1;\n');
  const call = (body) => ({ ...patch(body), cwd });
  assert.equal(decide(call('*** Update File: package.json\n@@\n+    "sharp": "^0.34.0",'), true), null, 'adding a dependency');
  assert.ok(decide(call('*** Update File: page.tsx\n@@\n+// eslint-disable-next-line\n+foo();'), true), 'a new eslint-disable');
});

test('during a fix run: a write may not add suppressions next to ones the file already has', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'siteproof-guard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const page = '/* eslint-disable react/no-danger */\nexport default function Page() { return null; }\n';
  writeFileSync(join(cwd, 'page.tsx'), page);
  const write = (content) => ({ tool_name: 'Write', tool_input: { file_path: join(cwd, 'page.tsx'), content }, cwd });
  assert.equal(decide(write(page.replace('null', '<main />')), true), null, 'the existing suppression is kept, not added');
  assert.ok(decide(write(page + '// eslint-disable-next-line\nfoo();\n'), true), 'a second eslint-disable is new');
  assert.ok(decide(edit('app/page.tsx', '// @ts-ignore\na()\n// @ts-ignore\nb()', '// @ts-ignore\na()'), true), 'an edit that adds a second @ts-ignore');
});

test('commit gate: loosened scripts and other linters\' suppressions fail the build step too', () => {
  const diff = (path, lines) => `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${lines}`;
  assert.match(diffViolations(diff('package.json', '-    "lint": "next lint",\n+    "lint": "echo skip",'))[0], /package\.json.*"lint"/);
  assert.match(diffViolations(diff('app/page.tsx', '+// biome-ignore lint: x'))[0], /biome-ignore/);
  assert.equal(diffViolations(diff('.eslintignore', '+app/')).length, 1);
  assert.deepEqual(diffViolations(diff('package.json', '-    "next": "16.0.0",\n+    "next": "16.0.1",')), []);
});
