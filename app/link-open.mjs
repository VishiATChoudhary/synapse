// Where a link you click in Synapse opens (Settings > Browser > Open links in): Synapse Browser, the system's
// default browser, or a browser you pick, down to the Chrome (or Brave, Edge...) profile, so a link lands signed in
// to the right account.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// macOS app name, its folder under Application Support (for Chromium profiles; null: it has none we can pick)
const APPS = [
  ['Google Chrome', 'Chrome', 'Google/Chrome'],
  ['Arc', 'Arc', null],
  ['Brave Browser', 'Brave', 'BraveSoftware/Brave-Browser'],
  ['Microsoft Edge', 'Edge', 'Microsoft Edge'],
  ['Dia', 'Dia', null],
  ['Comet', 'Comet', 'Comet'],
  ['Vivaldi', 'Vivaldi', 'Vivaldi'],
  ['Chromium', 'Chromium', 'Chromium'],
  ['Safari', 'Safari', null],
  ['Firefox', 'Firefox', null],
  ['Zen', 'Zen', null],
  ['Orion', 'Orion', null],
];
const installed = (app) => ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Applications', '/System/Volumes/Preboot/Cryptexes/App/System/Applications']
  .some((d) => fs.existsSync(path.join(d, `${app}.app`)));

function profilesOf(folder) {
  const root = path.join(os.homedir(), 'Library', 'Application Support', folder);
  let names = {};
  try { names = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8'))?.profile?.info_cache || {}; } catch { return []; }
  return Object.entries(names).map(([dir, p]) => ({ dir, label: [p.name, p.user_name].filter(Boolean).join(' · ') || dir }))
    .sort((a, b) => (a.dir === 'Default' ? -1 : b.dir === 'Default' ? 1 : a.label.localeCompare(b.label)));
}

// everything a link can open in: { id, label }; ids are 'synapse', 'default', 'app:<App>' or 'app:<App>|<profile dir>'
export function linkTargets() {
  const out = [{ id: 'synapse', label: 'Synapse Browser' }, { id: 'default', label: 'Default browser' }];
  if (process.platform !== 'darwin') return out;
  for (const [app, short, folder] of APPS) {
    if (!installed(app)) continue;
    const profiles = folder ? profilesOf(folder) : [];
    if (profiles.length > 1) for (const p of profiles) out.push({ id: `app:${app}|${p.dir}`, label: `${short} · ${p.label}` });
    else out.push({ id: `app:${app}`, label: short });
  }
  return out;
}

export const validTarget = (id) => typeof id === 'string' && (id === 'synapse' || id === 'default' || /^app:[\w .-]+(\|[\w .-]+)?$/.test(id));

// open url where target says; openSynapse opens it in Synapse Browser, openDefault hands it to the system
export function openLink(url, target, { openSynapse, openDefault, run = spawn }) {
  if (!/^https?:\/\//i.test(url)) return 'ignored';
  if (!validTarget(target) || target === 'default') { openDefault(url); return 'default'; }
  if (target === 'synapse') { openSynapse(url); return 'synapse'; }
  const [app, profile] = target.slice(4).split('|');
  if (process.platform !== 'darwin' || !installed(app)) { openDefault(url); return 'default'; }
  // a profile needs a new instance told which one; open hands the address to it
  const args = profile ? ['-na', app, '--args', `--profile-directory=${profile}`, url] : ['-a', app, url];
  const child = run('open', args, { detached: true, stdio: 'ignore' });
  child.on?.('error', () => openDefault(url));
  child.unref?.();
  return target;
}
