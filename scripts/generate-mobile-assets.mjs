#!/usr/bin/env node
/**
 * Regenerates every binary mobile asset from tracked sources, so the repo
 * itself stays text-only (generated PNGs and the Gradle wrapper jar are
 * gitignored). Run before any Xcode / Android Studio / CI native build:
 *
 *   npm run cap:assets:generate
 *
 * Steps:
 *   1. resources/icon.png (1024x1024) and resources/splash*.png (2732x2732)
 *      from the tracked app icon source
 *      public/icons/app-icon-1024.png.b64 (base64 of the approved
 *      1024x1024 icon, kept as text so the repo stays text-only),
 *      flattened onto the brand near-black background (#0a0a0a).
 *      The public/icons/*.png web sizes are regenerated from the same
 *      source so the web bundle carries the same icon.
 *   2. @capacitor/assets generation for iOS + Android icon/splash sizes.
 *   3. android/gradle/wrapper/gradle-wrapper.jar, fetched from the Gradle
 *      distribution named in gradle-wrapper.properties (skipped if present).
 *
 * Idempotent and cross-platform (macOS/Linux). Requires network only for
 * step 3 when the wrapper jar is missing.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sourceIconB64 = join(root, 'public/icons/app-icon-1024.png.b64');
const resourcesDir = join(root, 'resources');
const BACKGROUND = { r: 10, g: 10, b: 10, alpha: 1 }; // #0a0a0a

async function generateSourceAssets() {
  mkdirSync(resourcesDir, { recursive: true });

  // Approved app icon, stored base64 so the repo stays text-only.
  const sourceIcon = Buffer.from(
    readFileSync(sourceIconB64, 'utf8').replace(/\s+/g, ''),
    'base64',
  );

  // App icon at full 1024x1024, flatten transparency.
  await sharp(sourceIcon)
    .resize(1024, 1024)
    .flatten({ background: BACKGROUND })
    .png()
    .toFile(join(resourcesDir, 'icon.png'));

  // Web/PWA icon sizes from the same source.
  const webSizes = {
    'icon-512.png': 512,
    'icon-maskable-512.png': 512,
    'icon-192.png': 192,
    'apple-touch-icon.png': 180,
    'favicon-32.png': 32,
  };
  for (const [name, size] of Object.entries(webSizes)) {
    await sharp(sourceIcon)
      .resize(size, size)
      .flatten({ background: BACKGROUND })
      .png()
      .toFile(join(root, 'public/icons', name));
  }

  // Splash: icon centered on a 2732x2732 brand background.
  const logo = await sharp(sourceIcon).resize(900, 900).png().toBuffer();
  for (const name of ['splash.png', 'splash-dark.png']) {
    await sharp({
      create: { width: 2732, height: 2732, channels: 4, background: BACKGROUND },
    })
      .composite([{ input: logo, gravity: 'center' }])
      .flatten({ background: BACKGROUND })
      .png()
      .toFile(join(resourcesDir, name));
  }
  console.log('Generated resources/icon.png, splash.png, splash-dark.png');
}

function generatePlatformAssets() {
  const bin = join(
    root,
    'node_modules/.bin',
    process.platform === 'win32' ? 'capacitor-assets.cmd' : 'capacitor-assets',
  );
  execFileSync(bin, ['generate', '--ios', '--android'], {
    cwd: root,
    stdio: 'inherit',
  });
}

async function ensureGradleWrapperJar() {
  const jarPath = join(root, 'android/gradle/wrapper/gradle-wrapper.jar');
  if (existsSync(jarPath)) {
    console.log('Gradle wrapper jar already present, skipping download.');
    return;
  }
  const props = readFileSync(
    join(root, 'android/gradle/wrapper/gradle-wrapper.properties'),
    'utf8',
  );
  const match = props.match(/gradle-([\d.]+)-(?:all|bin)\.zip/);
  if (!match) throw new Error('Could not parse Gradle version from wrapper properties.');
  const version = match[1];
  // The wrapper jar ships inside the distribution under lib/plugins/ in
  // newer Gradle, or lib/ in older; try the canonical raw location first.
  const candidates = [
    `https://raw.githubusercontent.com/gradle/gradle/v${version}/gradle/wrapper/gradle-wrapper.jar`,
  ];
  for (const url of candidates) {
    const res = await fetch(url);
    if (res.ok) {
      mkdirSync(dirname(jarPath), { recursive: true });
      writeFileSync(jarPath, Buffer.from(await res.arrayBuffer()));
      console.log(`Downloaded gradle-wrapper.jar (Gradle ${version}).`);
      return;
    }
  }
  throw new Error(
    'Could not download gradle-wrapper.jar. Install Gradle and run `gradle wrapper` in android/, or open the project in Android Studio once.',
  );
}

await generateSourceAssets();
generatePlatformAssets();
await ensureGradleWrapperJar();
console.log('Mobile assets ready. Next: npm run cap:sync');
