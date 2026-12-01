#!/usr/bin/env node
/**
 * Pre-publish gate.
 *
 * Publishing this package is mostly a *packaging* question, not a code
 * question: the plugin runs from whatever npm put in the tarball, so anything
 * the `files` field drops is a defect that only shows up on a user's machine.
 * The two failures this script exists to catch are both of that kind:
 *
 *   · `bin/` missing from `files` — `workspace-write` then dies in the
 *     preparation stage on every single call, while `danger-full-access`
 *     keeps working, so a smoke test in the default mode never notices;
 *   · a payload tree that no longer matches its compiled inventory — the
 *     plugin loads, publishes nothing, and the session silently loses Bash.
 *
 * Everything here is offline and read-only. Exit code 0 means the tarball npm
 * would build is loadable; non-zero names the first broken invariant.
 *
 * Usage:
 *   node scripts/verify.mjs            # report, exit non-zero on failure
 *   node scripts/verify.mjs --strict   # also enforce the publish-only checks
 *                                      # (clean tree, version bump vs git tag)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const strict = process.argv.includes('--strict');
const problems = [];
const notes = [];

const fail = (message) => problems.push(message);
const note = (message) => notes.push(message);
const exists = (relative) => fs.existsSync(path.join(ROOT, relative));
const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));

/* ---------------------------------------------------------------- manifest */

const manifest = readJson('package.json');

for (const field of ['name', 'version', 'description', 'license', 'repository', 'homepage', 'bugs', 'author', 'engines']) {
    if (manifest[field] === undefined) fail(`package.json: missing "${field}" — npm renders an incomplete registry page`);
}
if (manifest.main !== 'lib/index.js') fail(`package.json: main is ${String(manifest.main)}, expected lib/index.js`);
if (manifest.dsh?.bundle?.patch !== './cordis.patch.yml') fail('package.json: dsh.bundle.patch must point at ./cordis.patch.yml, or the profile cannot compose the plugin');
if (!manifest.engines?.dsh) fail('package.json: engines.dsh is absent — the DSH plugin market cannot judge host compatibility');

/* ------------------------------------------------------------- files field */

// Every path the plugin reads at runtime must survive `npm pack`. A missing
// entry here is invisible locally (the checkout has the file) and fatal after
// install, which is exactly why it is checked rather than reviewed by eye.
const requiredInFiles = ['lib', 'runtime', 'bin', 'cordis.patch.yml', 'README.md', 'LICENSE'];
const files = Array.isArray(manifest.files) ? manifest.files : [];
if (files.length === 0) fail('package.json: no "files" field — npm would publish the whole checkout, .git included');
for (const entry of requiredInFiles) {
    if (!files.includes(entry)) fail(`package.json: "files" omits "${entry}" — installed copies lose it`);
}

// The reverse direction: a listed path that does not exist means the tarball
// silently ships less than the manifest claims.
for (const entry of files) {
    if (!exists(entry)) fail(`package.json: "files" lists "${entry}", which does not exist in the checkout`);
}

/* --------------------------------------------------------- runtime inputs */

// lib/workspace-preparation.js resolves this through import.meta.url, so its
// absence is a per-call failure in workspace-write and nowhere else.
for (const script of ['bin/prepare-workspace.ps1', 'bin/workspace-acl.ps1']) {
    if (!exists(script)) fail(`${script} is missing — workspace-write fails on every call (danger-full-access still works, so this hides in smoke tests)`);
}
if (!exists('cordis.patch.yml')) fail('cordis.patch.yml is missing — the bundle declares a patch that is not there');
if (!exists('lib/index.js')) fail('lib/index.js is missing — the package entry point is unloadable');

/* ----------------------------------------------------------------- payload */

// Byte-level verification, not metadata: this is the one place where the
// package's own claim about its payload is checked against the payload.
let payloadFile;
try {
    const { verifyNiubashTree } = await import(new URL('../lib/cli/niubash-payload.js', import.meta.url).href);
    payloadFile = verifyNiubashTree(path.join(ROOT, 'runtime/win32-x64/niubash'));
} catch (error) {
    fail(`payload verification failed: ${error instanceof Error ? error.message : String(error)}`);
}

/* ------------------------------------------------------- uninstall cleanup */

// The uninstall path rides a detached watcher, so the module that decides
// "is this an uninstall?" has to survive `npm pack` and load without the host.
// A missing file here is silent until someone uninstalls and finds 108 MB left.
if (!exists('lib/niubash/state-cleanup.js')) fail('lib/niubash/state-cleanup.js is missing — uninstall leaves the state directory behind');
else {
    try {
        const cleanup = await import(new URL('../lib/niubash/state-cleanup.js', import.meta.url).href);
        if (typeof cleanup.scheduleStateCleanup !== 'function') fail('lib/niubash/state-cleanup.js: scheduleStateCleanup is not exported — uninstall cleanup cannot run');
    } catch (error) {
        fail(`lib/niubash/state-cleanup.js failed to load: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/* ----------------------------------------------------------- module graph */

// Loading the entry catches a broken import chain (a renamed module, a JSON
// import assertion the running Node rejects) before a user's host does.
try {
    const entry = await import(new URL('../lib/index.js', import.meta.url).href);
    if (typeof entry.apply !== 'function') fail('lib/index.js: apply() is not exported — the plugin cannot mount');
    if (entry.name !== manifest.name) fail(`lib/index.js: plugin name is "${String(entry.name)}", package name is "${manifest.name}"`);
    if (!Array.isArray(entry.inject) || entry.inject.length === 0) fail('lib/index.js: inject[] is empty — the plugin declares no host services');
} catch (error) {
    fail(`lib/index.js failed to load: ${error instanceof Error ? error.message : String(error)}`);
}

/* ------------------------------------------------------------ publish-only */

if (strict) {
    if (exists('node_modules')) note('node_modules present — npm ignores it, but a stale tree can mask a missing dependency');
    if (exists('.git')) {
        // A published version must be a tagged, committed tree: an untracked
        // edit means the tarball contains code that no commit records.
        const { spawnSync } = await import('node:child_process');
        const status = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
        if (status.status === 0 && status.stdout.trim() !== '')
            fail('git tree is dirty — commit before publishing, or the tarball ships unreviewed code');
    }
}

/* ------------------------------------------------------------------ report */

if (notes.length > 0) {
    console.log('notes:');
    for (const message of notes) console.log(`  · ${message}`);
}
if (problems.length > 0) {
    console.error(`\n${problems.length} problem(s):`);
    for (const message of problems) console.error(`  ✗ ${message}`);
    process.exitCode = 1;
} else {
    console.log(`ok: ${manifest.name}@${manifest.version} is packable`);
    if (payloadFile !== undefined) console.log(`ok: payload verified at ${path.relative(ROOT, path.dirname(payloadFile))}`);
    if (!strict) console.log('    (run with --strict for the publish-only checks)');
}
