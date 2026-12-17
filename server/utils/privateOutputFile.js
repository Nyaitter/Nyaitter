'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

async function createPrivateTemporaryFile(parentDirectory) {
  await fs.mkdir(parentDirectory, { recursive: true });
  const directory = await fs.mkdtemp(path.join(parentDirectory, '.nyaitter-'));
  const file = path.join(directory, 'data');
  return {
    temporaryPath: file,
    async discard() {
      await fs.unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      await fs.rmdir(directory).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    },
  };
}

async function createPrivateOutputFile(filePath) {
  const targetPath = path.resolve(filePath);
  const temporary = await createPrivateTemporaryFile(path.dirname(targetPath));
  return {
    ...temporary,
    targetPath,
    publish: () => fs.rename(temporary.temporaryPath, targetPath),
  };
}

module.exports = { createPrivateTemporaryFile, createPrivateOutputFile };
