import { createReadStream, writeFileSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { SVGIcons2SVGFontStream } = require('svgicons2svgfont');
const svg2ttf = require('svg2ttf');
const { default: ttf2woff2 } = require('ttf2woff2');

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

const glyphs = [
    {
        file: resolve(root, 'media/icons/icon_dark.svg'),
        name: 'punni-dark',
        unicode: '\uE001',
    },
    {
        file: resolve(root, 'media/icons/icon_light.svg'),
        name: 'punni-light',
        unicode: '\uE002',
    },
];

let svgFont = '';
const fontStream = new SVGIcons2SVGFontStream({
    fontName: 'punni-icons',
    normalize: true,
    fontHeight: 1000,
    log: () => {},
});
fontStream.setEncoding('utf8');
fontStream.on('data', (chunk) => {
    svgFont += chunk;
});
fontStream.on('finish', () => {
    const ttf = svg2ttf(svgFont, {});
    const woff2 = ttf2woff2(Buffer.from(ttf.buffer));
    mkdirSync(resolve(root, 'media'), { recursive: true });
    writeFileSync(resolve(root, 'media/punni-icons.woff2'), woff2);
    console.log(`Generated media/punni-icons.woff2 (${woff2.length} bytes)`);
});
fontStream.on('error', (e) => {
    console.error('Font generation failed:', e.message);
    process.exit(1);
});

for (const glyph of glyphs) {
    const stream = createReadStream(glyph.file);
    stream.metadata = {
        name: glyph.name,
        unicode: [glyph.unicode],
    };
    fontStream.write(stream);
}

fontStream.end();
