// AUTO-GENERATED from packages/core/src/ — edit packages/core/src/ and run `npm run sync:core`.
/**
 * fs-utils.ts — strictly read-only file reading, line splitting, and UTF-8
 * tail trimming shared across all harness adapters.
 */

import * as fs from "node:fs";
import { O_NOFOLLOW } from "./db.ts";

/** Trim any trailing incomplete multi-byte UTF-8 sequence from a truncated Buffer slice. */
export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  while (i >= 0 && (buf[i] & 0xc0) === 0x80) {
    i--;
  }
  if (i < 0) return Buffer.alloc(0);
  const lead = buf[i];
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf.subarray(0, i);
  if (buf.length - i < expectedLen) {
    return buf.subarray(0, i);
  }
  return buf;
}

/** Split a buffer into complete lines (ending in \n). */
export function splitLines(buf: Buffer): { start: number; end: number }[] {
  const lines: { start: number; end: number }[] = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      lines.push({ start, end: i + 1 });
      start = i + 1;
    }
  }
  return lines;
}

/** Read a whole file strictly read-only without following symlinks. */
export function readWholeFile(filePath: string, size: number): Buffer {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    const buf = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const n = fs.readSync(fd, buf, read, size - read, read);
      if (n <= 0) break;
      read += n;
    }
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}
