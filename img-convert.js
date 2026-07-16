#!/usr/bin/env node
/**
 * img-convert.js (updated)
 * Single-file Node.js CLI for batch image conversion + compression target
 *
 * Install deps:
 *   npm install sharp fast-glob commander p-limit
 *
 * Examples:
 *   node img-convert.js "images/*.png" -o out -f webp -q 85 --concurrency 6 --target-size 200
 *   node img-convert.js ./photos -o converted -f jpg --width 1600 --strip-metadata --target-size 300
 */

const { Command } = require('commander');
const fg = require('fast-glob');
const path = require('path');
const fs = require('fs').promises;
const sharp = require('sharp');
const pLimit = require('p-limit');

const SUPPORTED_INPUT_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.avif', '.gif', '.tiff', '.tif'];
const SUPPORTED_OUTPUT = ['png', 'jpg', 'jpeg', 'webp', 'avif', 'gif', 'tiff'];
const LOSSY_FORMATS = new Set(['jpeg','jpg','webp','avif']);

const program = new Command();
program
  .name('img-convert')
  .description('Batch image format converter (png,jpg,webp,avif,gif,tiff) with optional compression target')
  .argument('<inputs...>', 'files, directories or globs')
  .option('-o, --out <dir>', 'output directory (default: converted)', 'converted')
  .option('-f, --format <fmt>', 'output format (png,jpg,webp,avif,gif,tiff)', 'webp')
  .option('-q, --quality <n>', 'initial quality (1-100)', v => parseInt(v, 10), 80)
  .option('--min-quality <n>', 'minimum quality when searching for target size (1-100)', v => parseInt(v,10), 20)
  .option('--width <n>', 'resize width (px)', v => parseInt(v, 10))
  .option('--height <n>', 'resize height (px)', v => parseInt(v, 10))
  .option('--overwrite', 'overwrite existing output files', false)
  .option('--keep-metadata', 'preserve EXIF/metadata when supported', false)
  .option('--strip-metadata', 'remove metadata (overrides --keep-metadata)', false)
  .option('--concurrency <n>', 'parallel conversions', v => parseInt(v, 10), 4)
  .option('--dry-run', 'print planned conversions but do not write files', false)
  .option('--target-size <kb>', 'target file size in KB (lossy formats only)', v => parseInt(v,10))
  .option('--max-iterations <n>', 'max binary search iterations for target-size', v => parseInt(v,10), 8)
  .option('--auto-resize-steps <n>', 'how many times to reduce dimensions if quality min still too large', v => parseInt(v,10), 5)
  .parse(process.argv);

const opts = program.opts();
opts.format = String(opts.format).toLowerCase();

if (!SUPPORTED_OUTPUT.includes(opts.format)) {
  console.error('Unsupported output format:', opts.format);
  process.exit(2);
}

async function safeStat(p) {
  try {
    return await fs.stat(p);
  } catch {
    return null;
  }
}

async function collectFiles(inputs) {
  const set = new Set();
  for (const input of inputs) {
    const stat = await safeStat(input);
    if (!stat) {
      // treat as glob
      const matches = await fg(input, { onlyFiles: true, unique: true, dot: false });
      matches.forEach(m => set.add(m));
    } else if (stat.isDirectory()) {
      const matches = await fg(path.join(input, '**/*.*'), { onlyFiles: true, unique: true });
      matches.forEach(m => set.add(m));
    } else if (stat.isFile()) {
      set.add(input);
    }
  }
  return [...set].filter(f => SUPPORTED_INPUT_EXT.includes(path.extname(f).toLowerCase()));
}

function makeOutPath(src, outDir, fmt) {
  const base = path.basename(src, path.extname(src));
  const ext = fmt === 'jpeg' ? 'jpg' : fmt === 'jpg' ? 'jpg' : fmt;
  return path.join(outDir, `${base}.${ext}`);
}

async function writeBufferToFile(buffer, out) {
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(out, buffer);
}

function getFormatOptionsForQuality(target, quality) {
  const fmtOpts = {};
  if (target === 'jpeg') fmtOpts.quality = Math.max(1, Math.min(100, quality));
  if (target === 'webp') fmtOpts.quality = Math.max(1, Math.min(100, quality));
  if (target === 'avif') fmtOpts.quality = Math.max(1, Math.min(100, quality));
  if (target === 'png') {
    fmtOpts.compressionLevel = Math.max(0, Math.min(9, Math.round((100 - quality) / 11)));
  }
  return fmtOpts;
}

async function toBufferWithOptions(src, optsConvert) {
  // create fresh sharp instance each call to avoid state issues
  const { width, height, keepMetadata, stripMetadata, quality, targetFormat } = optsConvert;
  const inExt = path.extname(src).toLowerCase();
  const isGif = inExt === '.gif';
  let img = sharp(src, { animated: isGif });

  if (width || height) img = img.resize(width || null, height || null, { fit: 'inside' });
  if (keepMetadata && !stripMetadata) img = img.withMetadata();
  // convert to buffer with specified format options
  const target = (targetFormat === 'jpg' ? 'jpeg' : targetFormat === 'jpeg' ? 'jpeg' : targetFormat);
  const fmtOpts = getFormatOptionsForQuality(target, quality);
  return await img.toFormat(target, fmtOpts).toBuffer();
}

async function convertOne(src, out, fmt, options) {
  // ensure out dir exists
  await fs.mkdir(path.dirname(out), { recursive: true });
  const inExt = path.extname(src).toLowerCase();
  const isGif = inExt === '.gif';
  const target = (fmt === 'jpg' ? 'jpeg' : fmt === 'jpeg' ? 'jpeg' : fmt);

  // If no target-size requested -> normal fast path toFile
  if (!options.targetSizeKB) {
    // simple toFile flow
    let img = sharp(src, { animated: isGif });
    if (options.width || options.height) img = img.resize(options.width || null, options.height || null, { fit: 'inside' });
    if (options.keepMetadata && !options.stripMetadata) img = img.withMetadata();
    const fmtOpts = getFormatOptionsForQuality(target, options.quality);
    await img.toFormat(target, fmtOpts).toFile(out);
    return;
  }

  // target-size flow (KB -> bytes)
  const targetBytes = Math.max(1, options.targetSizeKB) * 1024;
  if (!LOSSY_FORMATS.has(target)) {
    // recommend converting to webp/avif for smaller size if user set target-size on lossless format
    throw new Error(`target-size only supported for lossy formats (jpeg/webp/avif). Use -f webp or -f avif or remove --target-size.`);
  }

  // Binary search on quality between minQuality..initialQuality
  let low = Math.max(1, options.minQuality || 10);
  let high = Math.max(low, options.quality || 80);
  let bestBuffer = null;
  let bestQuality = high;
  let lastGoodSize = Infinity;

  for (let iter = 0; iter < (options.maxIterations || 8); iter++) {
    const mid = Math.round((low + high) / 2);
    try {
      const buf = await toBufferWithOptions(src, {
        width: options.width,
        height: options.height,
        keepMetadata: options.keepMetadata,
        stripMetadata: options.stripMetadata,
        quality: mid,
        targetFormat: target
      });
      const len = buf.length;
      // console.log(`iter ${iter} q=${mid} len=${len}`);
      if (len <= targetBytes) {
        // success at this quality: try to raise quality (improve visual)
        bestBuffer = buf;
        bestQuality = mid;
        lastGoodSize = len;
        low = mid + 1;
      } else {
        // too big -> reduce quality
        high = mid - 1;
      }
      if (low > high) break;
    } catch (err) {
      // if conversion to buffer fails, stop
      throw err;
    }
  }

  // If we found a buffer <= targetBytes -> write it
  if (bestBuffer) {
    await writeBufferToFile(bestBuffer, out);
    return;
  }

  // If not achieved and auto-resize allowed, try shrinking dimensions then repeat search
  // progressive scale-down attempts
  let curWidth = options.width || null;
  let curHeight = options.height || null;
  let attempts = options.autoResizeSteps || 5;
  let scaleFactor = 0.90; // shrink to 90% each step
  for (let step = 0; step < attempts; step++) {
    // if width/height not specified, read input size from sharp metadata
    let metadata;
    const inst = sharp(src, { animated: isGif });
    if (!curWidth && !curHeight) {
      metadata = await inst.metadata();
      curWidth = metadata.width;
      curHeight = metadata.height;
    }
    // scale down
    curWidth = Math.floor(curWidth * scaleFactor) || 1;
    curHeight = Math.floor(curHeight * scaleFactor) || 1;

    // run binary search again on this resized dimension
    let low2 = Math.max(1, options.minQuality || 10);
    let high2 = Math.max(low2, options.quality || 80);
    for (let iter = 0; iter < (options.maxIterations || 8); iter++) {
      const mid = Math.round((low2 + high2) / 2);
      try {
        const buf = await toBufferWithOptions(src, {
          width: curWidth,
          height: curHeight,
          keepMetadata: options.keepMetadata,
          stripMetadata: options.stripMetadata,
          quality: mid,
          targetFormat: target
        });
        const len = buf.length;
        if (len <= targetBytes) {
          await writeBufferToFile(buf, out);
          return;
        } else {
          high2 = mid - 1;
        }
        if (low2 > high2) break;
      } catch (err) {
        throw err;
      }
    }
    // continue shrinking
  }

  // Fallback: write with minimum quality (best effort)
  const fallbackBuf = await toBufferWithOptions(src, {
    width: options.width,
    height: options.height,
    keepMetadata: options.keepMetadata,
    stripMetadata: options.stripMetadata,
    quality: options.minQuality || 20,
    targetFormat: target
  });
  await writeBufferToFile(fallbackBuf, out);
}

(async function main() {
  try {
    const inputs = program.args;
    if (!inputs || inputs.length === 0) {
      program.help();
      return;
    }

    const files = await collectFiles(inputs);
    if (files.length === 0) {
      console.error('No matching image files found.');
      process.exit(1);
    }

    const outDir = opts.out;
    const concurrency = Math.max(1, opts.concurrency || 4);
    const limit = pLimit(concurrency);

    console.log(`Found ${files.length} files → converting to ${opts.format} (out: ${outDir}, concurrency=${concurrency})`);
    let done = 0, skipped = 0, failed = 0;

    const jobs = files.map(src => limit(async () => {
      const out = makeOutPath(src, outDir, opts.format);
      if (opts.dryRun) {
        console.log(`[DRY] ${src} -> ${out}`);
        return;
      }
      try {
        const s = await safeStat(out);
        if (s && !opts.overwrite) {
          skipped++;
          console.log(`skip (exists): ${out}`);
          return;
        }
        await convertOne(src, out, opts.format, {
          quality: opts.quality,
          minQuality: opts.minQuality,
          width: opts.width,
          height: opts.height,
          keepMetadata: opts.keepMetadata,
          stripMetadata: opts.stripMetadata,
          targetSizeKB: opts.targetSize,
          maxIterations: opts.maxIterations,
          autoResizeSteps: opts.autoResizeSteps
        });
        done++;
        console.log(`ok: ${src} -> ${out}`);
      } catch (err) {
        failed++;
        console.error(`error: ${src} -> ${out}: ${err.message || err}`);
      }
    }));

    await Promise.all(jobs);
    console.log(`Done. succeeded=${done} skipped=${skipped} failed=${failed}`);
  } catch (err) {
    console.error('Fatal:', err);
    process.exit(3);
  }
})();
