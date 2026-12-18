import zlib from 'node:zlib';

import { fastCoverSelect } from './compressionDictionaryFastCover';

const sharedSubstrate = Array.from(
  { length: 600 },
  (_, i) =>
    `__webpack_modules__[${9000 + i}]=function(e,t,n){n.r(t);const r${i}=e("/api/shared/${i * i + 19}");t.default=()=>r${i}.then(x=>x.value*${i}+${i * i * i});};`,
).join('');

/** A member with scattered single-byte mutations and an offset shift. */
function mutatedMember(index: number, mutations: number): Buffer {
  const prefix = Buffer.alloc(index * 17, 0x20 + index);
  const body = Buffer.from(sharedSubstrate, 'latin1');
  for (let m = 0; m < mutations; m++) {
    const pos = ((index * 991 + m * 6173) % (body.length - 1)) | 0;
    body[pos] = 0x41 + ((index + m) % 26);
  }
  return Buffer.concat([prefix, body]);
}

describe('fastCover dictionary selection', () => {
  it('is deterministic at a non-window-aligned budget and ignores member names', () => {
    const members = new Map<string, Buffer>([
      ['a', mutatedMember(0, 3)],
      ['b', mutatedMember(1, 5)],
      ['c', mutatedMember(2, 7)],
    ]);
    const budget = 16 * 1024 + 317;
    const renamed = new Map([...members.values()].map((b, i) => [`x${i}`, b]));
    const first = fastCoverSelect(members, budget);
    const second = fastCoverSelect(renamed, budget);
    expect(first).toBeDefined();
    expect(first!.length).toBeLessThanOrEqual(budget);
    expect(first).toEqual(second);
  });

  it('preserves a long contiguous run shared by near clones', () => {
    const shared = Buffer.from(sharedSubstrate.slice(0, 16 * 1024));
    const members = new Map<string, Buffer>([
      ['a', Buffer.concat([shared, Buffer.alloc(256, 65)])],
      ['b', Buffer.concat([shared, Buffer.alloc(256, 66)])],
    ]);
    expect(fastCoverSelect(members, shared.length)).toEqual(shared);
  });

  it('does not cross member boundaries or include a covered window twice', () => {
    const first = Buffer.from('first-file-with-no-padding');
    const last = Buffer.from('second-file-ends-here');
    const members = new Map([
      ['first', first],
      ['tiny', Buffer.from('|cut|')],
      ['duplicate', Buffer.from(first)],
      ['last', last],
    ]);
    expect(fastCoverSelect(members, 4096)).toEqual(
      Buffer.concat([first, last]),
    );
  });

  it('weights distinct members, not repeated occurrences in one member', () => {
    const shared = Buffer.alloc(16 * 1024, 0x62);
    const members = new Map([
      ['repetitive', Buffer.alloc(4 * shared.length, 0x61)],
      ['shared-1', shared],
      ['shared-2', shared],
    ]);
    expect(fastCoverSelect(members, shared.length)).toEqual(shared);
  });

  it('compresses a held-out member with scattered mutations and an offset shift', () => {
    const members = new Map<string, Buffer>(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((name, index) => [
        name,
        mutatedMember(index, 10),
      ]),
    );
    const dictionary = fastCoverSelect(members, 64 * 1024);
    expect(dictionary).toBeDefined();
    const heldOut = mutatedMember(7, 21);
    const params = { [zlib.constants.ZSTD_c_compressionLevel]: 14 };
    const body = zlib.zstdCompressSync(heldOut, { dictionary, params });
    expect(body.length + 40).toBeLessThan(
      zlib.zstdCompressSync(heldOut, { params }).length,
    );
    expect(zlib.zstdDecompressSync(body, { dictionary })).toEqual(heldOut);
  });

  it('returns undefined for degenerate input', () => {
    expect(fastCoverSelect(new Map(), 1024)).toBeUndefined();
    expect(
      fastCoverSelect(new Map([['a', Buffer.alloc(0)]]), 1024),
    ).toBeUndefined();
    expect(
      fastCoverSelect(new Map([['a', Buffer.from('tiny')]]), 1024),
    ).toBeUndefined();
    expect(
      fastCoverSelect(
        new Map([
          ['a', Buffer.from(sharedSubstrate)],
          ['b', Buffer.from(sharedSubstrate)],
        ]),
        0,
      ),
    ).toBeUndefined();
    expect(
      fastCoverSelect(new Map([['a', Buffer.from(sharedSubstrate)]]), 1024),
    ).toBeUndefined();
    const eight = Buffer.from('12345678');
    const minimum = new Map([
      ['a', eight],
      ['b', eight],
    ]);
    expect(fastCoverSelect(minimum, 7)).toBeUndefined();
    expect(fastCoverSelect(minimum, 8)).toEqual(eight);
    expect(
      fastCoverSelect(
        new Map([
          ['a', eight],
          ['b', Buffer.alloc(7)],
        ]),
        1024,
      ),
    ).toBeUndefined();
  });
});
