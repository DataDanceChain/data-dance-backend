const fs = require('fs').promises;
const path = require('path');
const sharp = require('sharp');

// Claims are newest first. The preview tests existence, while the pass needs readable
// files. Preserve both selection rules and never probe the tail once all slots are full.
async function firstStripImages(paths, load) {
  const images = [];
  for (const file of paths) {
    try {
      images.push(await load(file));
      if (images.length === 3) break;
    } catch (error) {
      console.warn('Skipping inaccessible Pass image', error.code);
    }
  }
  return images;
}

async function writePassStrips(paths, directory) {
  const images = await firstStripImages(paths, file => fs.readFile(file));
  for (const scale of [1, 2, 3]) {
    const width = 624 * scale;
    const height = 250 * scale;
    const canvas = sharp({
      create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    });
    const layers = [];
    for (const image of images) {
      const tileWidth = width / images.length;
      const input = await sharp(image)
        .resize(tileWidth, height, { fit: 'cover', position: 'center' })
        .toBuffer();
      layers.push({ input, top: 0, left: layers.length * tileWidth });
    }
    if (layers.length) canvas.composite(layers);
    const filename = scale === 1 ? 'strip.png' : `strip@${scale}x.png`;
    await canvas.png().toFile(path.join(directory, filename));
  }
}

module.exports = { firstStripImages, writePassStrips };
