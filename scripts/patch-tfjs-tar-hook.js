#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
function replaceBetween(source, startMarker, endMarker, isPatched, replacement, label) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0) throw new Error(`Unsupported ${label} hook layout`);
  const block = source.slice(start, end);
  if (isPatched(block)) return source;
  if (!block.includes('tar.x({C: destPath') && label === 'tfjs') throw new Error(`Unsupported ${label} extraction API`);
  if (!block.includes('dataStream.pipe(extract(targetDir, countExtractions))') && label === 'node-pre-gyp') throw new Error(`Unsupported ${label} extraction API`);
  return source.slice(0, start) + replacement + source.slice(end);
}
const resourcesPath = require.resolve('@tensorflow/tfjs-node/scripts/resources');
let resources = fs.readFileSync(resourcesPath, 'utf8');
resources = replaceBetween(resources, "    } else if (uri.endsWith('.tar.gz')) {", "    } else {", b => b.includes('tar.x({file: tempFileName'), `    } else if (uri.endsWith('.tar.gz')) {
      const tempFileName = path.join(__dirname, '_tmp.tar.gz');
      const outputFile = fs.createWriteStream(tempFileName);
      response.on('data', chunk => bar.tick(chunk.length));
      response.on('error', error => outputFile.destroy(error));
      outputFile.on('error', error => request.destroy(error));
      outputFile.on('close', async () => {
        try {
          await tar.x({file: tempFileName, C: destPath, strict: true});
          await unlink(tempFileName);
          callback?.();
        } catch (error) {
          request.destroy(error);
        }
      });
      response.pipe(outputFile);
`, 'tfjs');
fs.writeFileSync(resourcesPath, resources);
const nodePreGypPath = require.resolve('@mapbox/node-pre-gyp/lib/install');
let nodePreGyp = fs.readFileSync(nodePreGypPath, 'utf8');
const old = `        dataStream.pipe(extract(targetDir, countExtractions))
          .on('error', (e) => {
            reject(e);
          });
        dataStream.on('end', () => {
          resolve(\`extracted file count: ${'${extractions}'}\`);
        });
        dataStream.on('error', (e) => {
          reject(e);
        });`;
const fixed = `        const tempFile = path.join(targetDir, '.node-pre-gyp-download.tar');
        const output = fs.createWriteStream(tempFile);
        dataStream.on('error', reject);
        output.on('error', reject);
        output.on('close', async () => {
          try {
            await tar.extract({file: tempFile, cwd: targetDir, strip: 1, onentry: countExtractions});
            await fs.promises.unlink(tempFile);
            resolve(\`extracted file count: ${'${extractions}'}\`);
          } catch (error) {
            reject(error);
          }
        });
        dataStream.pipe(output);`;
if (!nodePreGyp.includes(fixed)) {
  if (!nodePreGyp.includes(old)) throw new Error(`Unsupported node-pre-gyp hook layout: ${nodePreGypPath}`);
  nodePreGyp = nodePreGyp.replace(old, fixed);
  fs.writeFileSync(nodePreGypPath, nodePreGyp);
}
console.log('tfjs-node and node-pre-gyp tar hooks patched for tar@8');
