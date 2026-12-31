import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const catalog = path.join(root, 'ios/App/App/Assets.xcassets/AppIcon.appiconset');
const src = path.join(root, 'branding/AppIcon-1024.png');
const manifest = path.join(catalog, 'Contents.json');
if (!fs.existsSync(manifest) || !fs.existsSync(src)) throw new Error('Generate the prototype iOS project first and retain the supplied branding folder.');
const contents = JSON.parse(fs.readFileSync(manifest, 'utf8'));
const images = contents.images;
const image = Array.isArray(images) && images.length === 1 ? images[0] : null;
if (!image || image.idiom !== 'universal' || image.size !== '1024x1024') {
  throw new Error('Icon catalog is not the expected single universal 1024px template; review in Xcode.');
}
const filename = image.filename || 'AppIcon-1024.png';
if (filename !== path.basename(filename) || !filename.endsWith('.png')) throw new Error('Unexpected icon path.');
const dest = path.join(catalog, filename);
fs.copyFileSync(src, dest);
if (!image.filename) {
  image.filename = filename;
  fs.writeFileSync(manifest, JSON.stringify(contents, null, 2) + '\n');
}
console.log('Installed existing Pure Function branded app icon into prototype catalog.');
