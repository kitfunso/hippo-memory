// An ONNX model file without its large weights. ONNX Runtime copies weights that lie in the model
// message and maps weights that lie in a file, so each large one is made to name its bytes there.
import * as fs from 'node:fs';
import * as path from 'node:path';

// Field numbers of onnx.proto.
const GRAPH = 7;
const INITIALIZER = 5;
const RAW_DATA = 9;
const EXTERNAL_DATA = 13;
const DATA_LOCATION = 14;
const EXTERNAL = 1;

const VARINT = 0;
const FIXED64 = 1;
const BYTES = 2;

// Shapes and axes are smaller, and the graph's rewrites read those.
const LARGE_BYTES = 1024;
// A tag and a length are two varints of at most ten bytes.
const HEAD_BYTES = 20;

interface Field {
  readonly number: number;
  readonly start: number;
  /** Where a length-delimited field's body starts. */
  readonly body: number;
  readonly end: number;
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let left = value;
  for (; left > 127; left = Math.floor(left / 128)) bytes.push((left % 128) | 128);
  return Buffer.from([...bytes, left]);
}

function field(number: number, body: Buffer): Buffer {
  return Buffer.concat([varint(number * 8 + BYTES), varint(body.length), body]);
}

/** Messages in an open file, read by position, so no weight is read. */
class ProtoFile {
  constructor(private readonly fd: number) {}

  bytes(start: number, end: number): Buffer {
    const into = Buffer.alloc(end - start);
    if (fs.readSync(this.fd, into, 0, into.length, start) !== into.length) {
      throw new Error('the model file ends early');
    }
    return into;
  }

  /** The message from `start` to `end` with each field as `keep` gives it back. */
  map(start: number, end: number, keep: (field: Field) => Buffer): Buffer {
    const kept: Buffer[] = [];
    for (let at = start; at < end;) {
      const next = this.#field(at, end);
      kept.push(keep(next));
      at = next.end;
    }
    return Buffer.concat(kept);
  }

  #field(start: number, limit: number): Field {
    const head = this.bytes(start, Math.min(start + HEAD_BYTES, limit));
    let at = 0;
    const next = (): number => {
      let value = 0;
      for (let unit = 1; ; unit *= 128) {
        const byte = head[at++];
        value += (byte & 127) * unit;
        if (byte < 128) return value;
        if (!(at < head.length)) throw new Error('the model file has a bad field');
      }
    };
    const tag = next();
    // Zeros, as a broken-off write leaves, would read as a field for each two bytes.
    if (tag < 8) throw new Error('the model file has a bad field');
    const wire = tag & 7;
    let size = wire === FIXED64 ? 8 : 4;
    if (wire === VARINT || wire === BYTES) {
      const value = next();
      size = wire === BYTES ? value : 0;
    }
    const body = start + at;
    return { number: tag >> 3, start, body, end: body + size };
  }
}

/** `file` as a model message whose large weights are left in `file`. */
export function modelWithoutWeights(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const proto = new ProtoFile(fd);
    const whole = (f: Field) => proto.bytes(f.start, f.end);
    const entry = (key: string, value: string | number) =>
      field(
        EXTERNAL_DATA,
        Buffer.concat([field(1, Buffer.from(key)), field(2, Buffer.from(`${value}`))]),
      );
    const inFile = ({ body, end }: Field) =>
      Buffer.concat([
        entry('location', path.basename(file)),
        entry('offset', body),
        entry('length', end - body),
        varint(DATA_LOCATION * 8 + VARINT),
        varint(EXTERNAL),
      ]);
    const weight = (f: Field) =>
      field(
        INITIALIZER,
        proto.map(f.body, f.end, (part) =>
          part.number === RAW_DATA && part.end - part.body >= LARGE_BYTES
            ? inFile(part)
            : whole(part),
        ),
      );
    const graph = (f: Field) =>
      field(
        GRAPH,
        proto.map(f.body, f.end, (part) =>
          part.number === INITIALIZER ? weight(part) : whole(part),
        ),
      );
    return proto.map(0, fs.fstatSync(fd).size, (f) => (f.number === GRAPH ? graph(f) : whole(f)));
  } finally {
    fs.closeSync(fd);
  }
}
