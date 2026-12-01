import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

async function privatePath(directory: string | undefined, name: string) {
  if (!directory || !isAbsolute(directory) || await realpath(directory) !== resolve(directory)
    || !/^[a-z0-9.-]+$/u.test(name) || name === '.' || name === '..') {
    throw new Error('receipt directory is unavailable');
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.()) {
    throw new Error('receipt directory is not private');
  }
  return join(directory, name);
}

export async function withNewNotificationReceipt<T>(
  directory: string | undefined, name: string,
  operation: (append: (row: object) => Promise<void>) => Promise<T>,
) {
  const receipt = await open(await privatePath(directory, name), 'ax', 0o600);
  try {
    return await operation(async (row) => {
      await receipt.appendFile(`${JSON.stringify(row)}\n`, 'utf8');
      await receipt.sync();
    });
  } finally {
    await receipt.close();
  }
}

export async function readNotificationReceipt(directory: string | undefined, name: string): Promise<unknown[]> {
  const path = await privatePath(directory, name);
  const receipt = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await receipt.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600
      || stat.nlink !== 1 || stat.size === 0 || stat.size > 16_384) {
      throw new Error('receipt is unsafe');
    }
    const buffer = Buffer.alloc(16_385);
    const { bytesRead } = await receipt.read(buffer);
    if (bytesRead !== stat.size) throw new Error('receipt changed while reading');
    const contents = buffer.toString('utf8', 0, bytesRead);
    if (!contents.endsWith('\n')) throw new Error('receipt is incomplete');
    return contents.slice(0, -1).split('\n').map((line): unknown => JSON.parse(line));
  } finally {
    await receipt.close();
  }
}
