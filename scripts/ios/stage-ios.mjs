import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [distArg, targetArg, bundleId, capacitorVersion = '8.7.2', cloudGate] = process.argv.slice(2);
const usage = 'Usage: node stage-ios.mjs <reviewed-dist> <new-staging-directory> <candidate-bundle-id> [exact-capacitor-version] [--allow-isolated-cloud]';
function fail(message) { console.error(message); process.exit(1); }
if (!distArg || !targetArg || !bundleId) fail(usage);
if (!/^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9][A-Za-z0-9-]*){2,}$/.test(bundleId)) fail('A distinct reverse-DNS Apple bundle identifier is required.');
if (capacitorVersion !== '8.7.2') fail('This reviewed prototype is pinned to Capacitor 8.7.2. Recheck dependencies before changing it.');
const dist = path.resolve(distArg);
const target = path.resolve(targetArg);
if (!fs.existsSync(dist) || !fs.statSync(dist).isDirectory()) fail('Reviewed web build not found.');
if (fs.existsSync(target)) fail('Target already exists. Choose a fresh staging directory.');
if (!fs.existsSync(path.dirname(target))) fail('Choose an existing parent directory for the fresh stage.');
const targetParent = fs.realpathSync(path.dirname(target));
const realDist = fs.realpathSync(dist);
if (targetParent === realDist || targetParent.startsWith(realDist + path.sep)) fail('Target cannot be inside the build.');
if (target.startsWith(dist + path.sep) || dist.startsWith(target + path.sep)) fail('Source and destination must not overlap.');
const index = path.join(dist, 'index.html');
if (!fs.existsSync(index)) fail('Missing built HTML entrypoint.');
const html = fs.readFileSync(index, 'utf8');
const mode = html.match(/<meta name="pf-native-build" content="(ios-demo|ios-cloud)"\s*\/?\s*>/)?.[1];
if (!html.includes('<head') || !mode) fail('Expected reviewed iOS build marker. Apply the source patch, then build the iOS-specific mode.');
if (mode === 'ios-cloud' && cloudGate !== '--allow-isolated-cloud') fail('Cloud staging requires explicit isolated-cloud approval. Do not use production for prototype testing.');
if (/rel="manifest"|maximum-scale=1\.0|user-scalable=no/.test(html)) fail('Native HTML should not contain PWA install or inaccessible viewport directives.');
const icon = fileURLToPath(new URL('./branding/AppIcon-1024.png', import.meta.url));
const installer = fileURLToPath(new URL('./install-icon.mjs', import.meta.url));
if (!fs.existsSync(icon) || !fs.existsSync(installer)) fail('The supplied icon or icon installer is missing.');
if (!fs.existsSync(path.join(dist, 'assets')) || !fs.readdirSync(path.join(dist, 'assets')).length) fail('Expected Vite assets not found.');
function scan(dir) {
  for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
    if (entry.isSymbolicLink()) fail('Build contains symbolic links; review before packaging.');
    if (/^(\.env(?:\..*)?|\.git|node_modules|.*\.(?:p12|pem|mobileprovision|key))$/i.test(entry.name)) fail('Build contains a forbidden source/credential file.');
    if (entry.isDirectory()) scan(path.join(dir, entry.name));
    else if (!entry.isFile()) fail('Unexpected special file in web build.');
  }
}
scan(dist);
fs.mkdirSync(target, {recursive:true});
fs.cpSync(dist, path.join(target, 'www'), {
  recursive:true,errorOnExist:true,force:false,
  filter: source => {
    const rel = path.relative(dist, source);
    return !/^(sw\.js|manifest\.webmanifest|backup-tool)(?:[\/]|$)/.test(rel) && !/\.map$/i.test(rel);
  }
});
fs.mkdirSync(path.join(target, 'branding'));
fs.copyFileSync(icon, path.join(target, 'branding', 'AppIcon-1024.png'));
fs.copyFileSync(installer, path.join(target, 'install-icon.mjs'));
const config = {appId:bundleId,appName:'Pure Function Training',webDir:'www'};
const pkg = {name:'pure-function-ios-stage',version:'0.1.0',private:true,
  scripts:{'ios:add':'cap add ios','ios:icon':'node install-icon.mjs','ios:sync':'cap sync ios','ios:open':'cap open ios'},
  dependencies:{'@capacitor/core':capacitorVersion,'@capacitor/ios':capacitorVersion},
  devDependencies:{'@capacitor/cli':capacitorVersion}};
fs.writeFileSync(path.join(target,'capacitor.config.json'), JSON.stringify(config,null,2)+'\n');
fs.writeFileSync(path.join(target,'package.json'), JSON.stringify(pkg,null,2)+'\n');
fs.writeFileSync(path.join(target,'.gitignore'), 'node_modules/\nwww/\n*.p12\n*.mobileprovision\n.env*\n');
fs.writeFileSync(path.join(target,'PROTOTYPE-ONLY.txt'), 'Build mode: ' + mode + '\nNot signed or approved for release. Never connect a prototype to actual client data.\n');
console.log('Staged local app shell for prototype. No installation, signing, release or network action performed.');
