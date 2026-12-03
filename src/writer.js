import { StreamTarget } from "./target.js";
class Writer {
  constructor() {
    this.pos = 0;
    this.#helper = new Uint8Array(8);
    this.#helperView = new DataView(this.#helper.buffer);
    /**
     * Stores the position from the start of the file to where boxes elements have been written. This is used to
     * rewrite/edit elements that were already added before, and to measure sizes of things.
     */
    this.offsets = /* @__PURE__ */ new WeakMap();
  }
  #helper;
  #helperView;
  /** Sets the current position for future writes to a new one. */
  seek(newPos) {
    this.pos = newPos;
  }
  writeU32(value) {
    this.#helperView.setUint32(0, value, false);
    this.write(this.#helper.subarray(0, 4));
  }
  writeU64(value) {
    this.#helperView.setUint32(0, Math.floor(value / 2 ** 32), false);
    this.#helperView.setUint32(4, value, false);
    this.write(this.#helper.subarray(0, 8));
  }
  writeAscii(text) {
    for (let i = 0; i < text.length; i++) {
      this.#helperView.setUint8(i % 8, text.charCodeAt(i));
      if (i % 8 === 7) this.write(this.#helper);
    }
    if (text.length % 8 !== 0) {
      this.write(this.#helper.subarray(0, text.length % 8));
    }
  }
  writeBox(box) {
    this.offsets.set(box, this.pos);
    if (box.contents && !box.children) {
      this.writeBoxHeader(box, box.size ?? box.contents.byteLength + 8);
      this.write(box.contents);
    } else {
      let startPos = this.pos;
      this.writeBoxHeader(box, 0);
      if (box.contents) this.write(box.contents);
      if (box.children) {
        for (let child of box.children) if (child) this.writeBox(child);
      }
      let endPos = this.pos;
      let size = box.size ?? endPos - startPos;
      this.seek(startPos);
      this.writeBoxHeader(box, size);
      this.seek(endPos);
    }
  }
  writeBoxHeader(box, size) {
    this.writeU32(box.largeSize ? 1 : size);
    this.writeAscii(box.type);
    if (box.largeSize) this.writeU64(size);
  }
  measureBoxHeader(box) {
    return 8 + (box.largeSize ? 8 : 0);
  }
  patchBox(box) {
    let endPos = this.pos;
    this.seek(this.offsets.get(box));
    this.writeBox(box);
    this.seek(endPos);
  }
  measureBox(box) {
    if (box.contents && !box.children) {
      let headerSize = this.measureBoxHeader(box);
      return headerSize + box.contents.byteLength;
    } else {
      let result = this.measureBoxHeader(box);
      if (box.contents) result += box.contents.byteLength;
      if (box.children) {
        for (let child of box.children) if (child) result += this.measureBox(child);
      }
      return result;
    }
  }
}
class ArrayBufferTargetWriter extends Writer {
  #target;
  #buffer = new ArrayBuffer(2 ** 16);
  #bytes = new Uint8Array(this.#buffer);
  #maxPos = 0;
  constructor(target) {
    super();
    this.#target = target;
  }
  #ensureSize(size) {
    let newLength = this.#buffer.byteLength;
    while (newLength < size) newLength *= 2;
    if (newLength === this.#buffer.byteLength) return;
    let newBuffer = new ArrayBuffer(newLength);
    let newBytes = new Uint8Array(newBuffer);
    newBytes.set(this.#bytes, 0);
    this.#buffer = newBuffer;
    this.#bytes = newBytes;
  }
  write(data) {
    this.#ensureSize(this.pos + data.byteLength);
    this.#bytes.set(data, this.pos);
    this.pos += data.byteLength;
    this.#maxPos = Math.max(this.#maxPos, this.pos);
  }
  finalize() {
    this.#ensureSize(this.pos);
    this.#target.buffer = this.#buffer.slice(0, Math.max(this.#maxPos, this.pos));
  }
}
const DEFAULT_CHUNK_SIZE = 2 ** 24;
const MAX_CHUNKS_AT_ONCE = 2;
class StreamTargetWriter extends Writer {
  #target;
  #sections = [];
  #chunked;
  #chunkSize;
  /**
   * The data is divided up into fixed-size chunks, whose contents are first filled in RAM and then flushed out.
   * A chunk is flushed if all of its contents have been written.
   */
  #chunks = [];
  constructor(target) {
    super();
    this.#target = target;
    this.#chunked = target.options?.chunked ?? false;
    this.#chunkSize = target.options?.chunkSize ?? DEFAULT_CHUNK_SIZE;
  }
  write(data) {
    this.#sections.push({
      data: data.slice(),
      start: this.pos
    });
    this.pos += data.byteLength;
  }
  flush() {
    if (this.#sections.length === 0) return;
    let chunks = [];
    let sorted = [...this.#sections].sort((a, b) => a.start - b.start);
    chunks.push({
      start: sorted[0].start,
      size: sorted[0].data.byteLength
    });
    for (let i = 1; i < sorted.length; i++) {
      let lastChunk = chunks[chunks.length - 1];
      let section = sorted[i];
      if (section.start <= lastChunk.start + lastChunk.size) {
        lastChunk.size = Math.max(lastChunk.size, section.start + section.data.byteLength - lastChunk.start);
      } else {
        chunks.push({
          start: section.start,
          size: section.data.byteLength
        });
      }
    }
    for (let chunk of chunks) {
      chunk.data = new Uint8Array(chunk.size);
      for (let section of this.#sections) {
        if (chunk.start <= section.start && section.start < chunk.start + chunk.size) {
          chunk.data.set(section.data, section.start - chunk.start);
        }
      }
      if (this.#chunked) {
        this.#writeDataIntoChunks(chunk.data, chunk.start);
        this.#flushChunks();
      } else {
        this.#target.options.onData?.(chunk.data, chunk.start);
      }
    }
    this.#sections.length = 0;
  }
  #writeDataIntoChunks(data, position) {
    let chunkIndex = this.#chunks.findIndex((x) => x.start <= position && position < x.start + this.#chunkSize);
    if (chunkIndex === -1) chunkIndex = this.#createChunk(position);
    let chunk = this.#chunks[chunkIndex];
    let relativePosition = position - chunk.start;
    let toWrite = data.subarray(0, Math.min(this.#chunkSize - relativePosition, data.byteLength));
    chunk.data.set(toWrite, relativePosition);
    let section = {
      start: relativePosition,
      end: relativePosition + toWrite.byteLength
    };
    this.#insertSectionIntoChunk(chunk, section);
    if (chunk.written[0].start === 0 && chunk.written[0].end === this.#chunkSize) {
      chunk.shouldFlush = true;
    }
    if (this.#chunks.length > MAX_CHUNKS_AT_ONCE) {
      for (let i = 0; i < this.#chunks.length - 1; i++) {
        this.#chunks[i].shouldFlush = true;
      }
      this.#flushChunks();
    }
    if (toWrite.byteLength < data.byteLength) {
      this.#writeDataIntoChunks(data.subarray(toWrite.byteLength), position + toWrite.byteLength);
    }
  }
  #insertSectionIntoChunk(chunk, section) {
    let low = 0;
    let high = chunk.written.length - 1;
    let index = -1;
    while (low <= high) {
      let mid = Math.floor(low + (high - low + 1) / 2);
      if (chunk.written[mid].start <= section.start) {
        low = mid + 1;
        index = mid;
      } else {
        high = mid - 1;
      }
    }
    chunk.written.splice(index + 1, 0, section);
    if (index === -1 || chunk.written[index].end < section.start) index++;
    while (index < chunk.written.length - 1 && chunk.written[index].end >= chunk.written[index + 1].start) {
      chunk.written[index].end = Math.max(chunk.written[index].end, chunk.written[index + 1].end);
      chunk.written.splice(index + 1, 1);
    }
  }
  #createChunk(includesPosition) {
    let start = Math.floor(includesPosition / this.#chunkSize) * this.#chunkSize;
    let chunk = {
      start,
      data: new Uint8Array(this.#chunkSize),
      written: [],
      shouldFlush: false
    };
    this.#chunks.push(chunk);
    this.#chunks.sort((a, b) => a.start - b.start);
    return this.#chunks.indexOf(chunk);
  }
  #flushChunks(force = false) {
    for (let i = 0; i < this.#chunks.length; i++) {
      let chunk = this.#chunks[i];
      if (!chunk.shouldFlush && !force) continue;
      for (let section of chunk.written) {
        this.#target.options.onData?.(
          chunk.data.subarray(section.start, section.end),
          chunk.start + section.start
        );
      }
      this.#chunks.splice(i--, 1);
    }
  }
  finalize() {
    if (this.#chunked) {
      this.#flushChunks(true);
    }
  }
}
class FileSystemWritableFileStreamTargetWriter extends StreamTargetWriter {
  constructor(target) {
    super(new StreamTarget({
      onData: (data, position) => target.stream.write({
        type: "write",
        data,
        position
      }),
      chunked: true,
      chunkSize: target.options?.chunkSize
    }));
  }
}
export {
  ArrayBufferTargetWriter,
  FileSystemWritableFileStreamTargetWriter,
  StreamTargetWriter,
  Writer
};
