type Stream = "stdout" | "stderr";

type Chunk = {
  stream: Stream;
  data: Buffer;
};

export class OutputBuffer {
  private readonly head: Chunk[] = [];
  private readonly tail: Chunk[] = [];

  private readonly headLimit: number;
  private readonly tailLimit: number;

  private headSize = 0;
  private tailSize = 0;

  truncated = false;

  constructor(limit: number) {
    this.headLimit = Math.floor(limit / 2);
    this.tailLimit = limit - this.headLimit;
  }

  append(stream: Stream, data: Buffer): void {
    if (data.length === 0) return;

    const remaining = this.headLimit - this.headSize;

    if (remaining > 0) {
      const bytes = data.subarray(0, remaining);

      this.head.push({
        stream,
        data: data.buffer.byteLength > this.headLimit
          ? Buffer.from(bytes)
          : bytes,
      });

      this.headSize += bytes.length;
      data = data.subarray(bytes.length);
    }

    if (data.length === 0) return;

    if (data.length > this.tailLimit) {
      this.truncated = true;
      this.tail.length = 0;
      this.tailSize = 0;

      data = data.subarray(data.length - this.tailLimit);
    }

    this.tail.push({
      stream,
      data: data.buffer.byteLength > this.tailLimit
        ? Buffer.from(data)
        : data,
    });

    this.tailSize += data.length;
    this.trimTail();
  }

  private trimTail(): void {
    while (this.tailSize > this.tailLimit) {
      this.truncated = true;

      const excess = this.tailSize - this.tailLimit;
      const oldest = this.tail[0]!;

      if (oldest.data.length <= excess) {
        this.tailSize -= oldest.data.length;
        this.tail.shift();
      } else {
        oldest.data = oldest.data.subarray(excess);
        this.tailSize -= excess;
      }
    }
  }

  stdout(): Buffer {
    return this.collect("stdout");
  }

  stderr(): Buffer {
    return this.collect("stderr");
  }

  combined(): Buffer {
    return this.collect();
  }

  private collect(stream?: Stream): Buffer {
    return Buffer.concat(
      [...this.head, ...this.tail]
        .filter(chunk => stream === undefined || chunk.stream === stream)
        .map(chunk => chunk.data),
    );
  }
}
