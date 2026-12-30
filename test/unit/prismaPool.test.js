'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the API owns a single Prisma pool, including lazy controllers and middleware', () => {
  const root = path.resolve(__dirname, '../../src');
  const constructors = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, {withFileTypes:true})) {
      const name = path.join(dir,entry.name);
      if (entry.isDirectory()) visit(name);
      else if (/\.[cm]?js$/.test(name) && !name.endsWith('.test.js')) {
        for (const _ of fs.readFileSync(name,'utf8').matchAll(/\bnew\s+(?:\w+\.)?PrismaClient\s*\(/g)) {
          constructors.push(path.relative(root,name));
        }
      }
    }
  }
  visit(root);
  assert.deepEqual(constructors, [path.join('utils','prisma.js')]);
});
