'use strict';
// Builds public/tv/tv.js from tools/tv/src/tv.js for the TV's Chromium 56 web engine (Samsung 2018, Tizen 4.0).
// Run where esbuild is installed:  node tools/tv/build.js   (NODE_PATH pointing at its node_modules, or npx)
const path = require('path');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..', '..');
esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'src', 'tv.js')],
  outfile: path.join(root, 'public', 'tv', 'tv.js'),
  bundle: true, format: 'iife', target: ['chrome56'], minify: false, legalComments: 'none',
  banner: { js: '/* Home Stream TV app: built from tools/tv/src/tv.js by tools/tv/build.js. Edit the source, not this file. */' },
});
console.log('built public/tv/tv.js');
