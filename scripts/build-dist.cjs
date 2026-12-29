// Produce the static site and the matching root-level ZIP from the same bytes.
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const { zipSync } = require('fflate');
const { buildWorker, notices } = require('./build-sog.cjs');

async function build() {
  process.chdir(path.resolve(__dirname, '..'));
  const out = path.resolve('dist');
  const files = {};
  const result = await esbuild.build({
    entryPoints: ['js/app.js', 'js/E57Worker.js', 'css/style.css'],
    outbase: '.', outdir: out, write: false, bundle: true, minify: true,
    platform: 'browser', format: 'esm', target: 'es2022',
    // Bundle the Three.js add-ons, leaving the engines at their published
    // versions. PlayCanvas generates worker scripts from its own functions.
    plugins: [{
      name: 'local-engines',
      setup(build) {
        build.onResolve({filter: /^(three|playcanvas)$/}, args => ({path: args.path, external: true}));
      }
    }]
  });
  for (const file of result.outputFiles) {
    files[path.relative(out, file.path).split(path.sep).join('/')] = file.contents;
  }

  const imports = {
    three: './js/vendor/three.module.min.js',
    // Some Windows static servers send .mjs as text/plain.
    playcanvas: './js/vendor/playcanvas.min.js'
  };
  const page = fs.readFileSync('index.html', 'utf8');
  const html = page.replace(/<script type="importmap">[\s\S]*?<\/script>/,
    '<script type="importmap">' + JSON.stringify({imports}) + '</script>');
  if (html === page || html.includes('cdn.jsdelivr.net')) throw Error('Could not localize the editor import map');
  files['index.html'] = Buffer.from(html);
  files['js/vendor/sog-worker.js'] = buildWorker(true);
  for (const [file, source] of Object.entries({
    'three.module.min.js': 'three/build/three.module.min.js',
    'three.core.min.js': 'three/build/three.core.min.js',
    'playcanvas.min.js': 'playcanvas/build/playcanvas.min.mjs',
    'webp.wasm': '@playcanvas/splat-transform/lib/webp.wasm'
  })) {
    files['js/vendor/'+file] = fs.readFileSync(path.join('node_modules',source));
  }
  files['THIRD-PARTY.txt'] = Buffer.from(
    notices(['playcanvas','three','fflate','fzstd','@playcanvas/splat-transform']) +
    '\nlibwebp\n' + fs.readFileSync('scripts/libwebp-notices.txt','utf8'));

  const zip = zipSync(files, { level: 6, mtime: new Date(2000,0,1) });
  for (const [name,bytes] of Object.entries(files)) {
    const file = path.join(out,name);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file,bytes);
  }
  fs.writeFileSync('splatshot-dist.zip',zip);
  console.log('Built dist/ (' + Object.keys(files).length + ' files) and splatshot-dist.zip (' +
    (zip.length/1e6).toFixed(2) + ' MB)');
}
build().catch(error => { console.error(error); process.exitCode = 1; });
