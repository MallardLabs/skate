// In-memory stand-in for the part of an R2 bucket the forecast reader uses: get(key) with the object's size and text.

export interface FakeR2 {
  objects: Map<string, string>;
  /** Keys read, in order. */
  gets: string[];
  /** Set to make every get() throw it, like an R2 outage. */
  fail?: Error;
  get(key: string): Promise<{ size: number; text(): Promise<string> } | null>;
}

export function fakeR2(objects: Record<string, string> = {}): FakeR2 {
  const r2: FakeR2 = {
    objects: new Map(Object.entries(objects)),
    gets: [],
    async get(key) {
      r2.gets.push(key);
      if (r2.fail) throw r2.fail;
      const body = r2.objects.get(key);
      if (body === undefined) return null;
      return { size: new TextEncoder().encode(body).byteLength, text: async () => body };
    },
  };
  return r2;
}
