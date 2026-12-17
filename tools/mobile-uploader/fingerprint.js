"use strict";

/**
 * v2.0.0 #10 重复文件拦截：内容指纹。
 *
 * 规则（用户确认）：超过 1 MB 的文件只取「前 1 MB + 文件总长」，
 * 小文件则是全文哈希——两种情况都走同一个公式，结果长度固定，
 * 所以桥接端（Node）与 App 端（Kotlin）能算出完全一样的串。
 *
 * 指纹格式：`<sha256 前 32 位十六进制>:<字节数>`
 *   例：a3f9c21e...:7340032
 */

const crypto = require("node:crypto");
const fs = require("node:fs");

/** 头部读取上限：1 MB */
const HEAD_BYTES = 1024 * 1024;

/**
 * 从 Buffer 算指纹。
 * @param {Buffer} buf 内容（可以只给前 1 MB）
 * @param {number} [totalSize] 文件真实总长；省略时用 buf.length。
 *   桥接端上传是流式的，手里只有头部缓冲区，总长要单独传进来。
 */
function fingerprintOfBuffer(buf, totalSize) {
  const head = buf.length > HEAD_BYTES ? buf.subarray(0, HEAD_BYTES) : buf;
  const hex = crypto.createHash("sha256").update(head).digest("hex").slice(0, 32);
  const size = typeof totalSize === "number" ? totalSize : buf.length;
  return `${hex}:${size}`;
}

/**
 * 从磁盘文件算指纹。流式读前 1 MB，不会把大视频整个读进内存。
 * @param {string} filePath
 * @returns {Promise<string>} 指纹；文件不存在时 reject
 */
function fingerprintOfFile(filePath) {
  return new Promise((resolve, reject) => {
    let size;
    try {
      size = fs.statSync(filePath).size;
    } catch (err) {
      return reject(err);
    }
    const hash = crypto.createHash("sha256");
    let read = 0;
    const stream = fs.createReadStream(filePath, { start: 0, end: Math.min(size, HEAD_BYTES) - 1 });
    stream.on("data", (chunk) => {
      read += chunk.length;
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve(`${hash.digest("hex").slice(0, 32)}:${size}`);
    });
  });
}

module.exports = { HEAD_BYTES, fingerprintOfBuffer, fingerprintOfFile };
