const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs').promises;
const path = require('node:path');
const os = require('node:os');
const sharp = require('sharp');
const { firstStripImages, writePassStrips } = require('../../src/services/passStripImages');

const pixel = (background, width, height) => sharp({
  create: { width, height, channels: 4, background },
}).png().toBuffer();

test('preview selection skips gaps, preserves duplicates and stops after three successes', async t => {
  t.mock.method(console, 'warn', () => {});
  const probes = [];
  const selected = await firstStripImages(['gone', 'a', 'a', 'b', 'unused'], async name => {
    probes.push(name);
    if (name === 'gone') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return name;
  });
  assert.deepEqual(probes, ['gone', 'a', 'a', 'b']);
  assert.deepEqual(selected, ['a', 'a', 'b']);
});

for (const count of [0, 1, 2, 3]) {
  test(`embedded strips: ${count} readable images, same order and geometry at all scales`, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'strip-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const colors = ['red', 'green', 'blue'].slice(0, count);
    const files = colors.map(color => path.join(directory, color + '.png'));
    for (const [i, file] of files.entries()) await fs.writeFile(file, await pixel(colors[i], 16, 9));

    const paths = [path.join(directory, 'missing'), ...files];
    const reads = [];
    const read = fs.readFile;
    t.mock.method(console, 'warn', () => {});
    t.mock.method(fs, 'readFile', async file => {
      reads.push(file);
      return read(file);
    });
    await writePassStrips(count === 3 ? [...paths, ...Array(100).fill(files[0])] : paths, directory);
    assert.deepEqual(reads, paths);

    for (const scale of [1, 2, 3]) {
      const width = 624 * scale;
      const height = 250 * scale;
      const filename = scale === 1 ? 'strip.png' : `strip@${scale}x.png`;
      const expected = sharp({
        create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
      });
      const tiles = [];
      for (const color of colors) {
        const input = await pixel(color, width / count, height);
        tiles.push({ input, top: 0, left: tiles.length * (width / count) });
      }
      if (tiles.length) expected.composite(tiles);
      const actual = await read(path.join(directory, filename));
      assert.ok(actual.equals(await expected.png().toBuffer()), filename);
    }
  });
}

test('a readable corrupt image still fails packaging instead of substituting a later claim', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'strip-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'invalid.png');
  await fs.writeFile(file, 'not a PNG');
  await assert.rejects(writePassStrips([file], directory), /unsupported image format/i);
});
