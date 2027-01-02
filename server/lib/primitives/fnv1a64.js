// A small text hash for identities that the server and the browser compute alike (`fnv1a64`).
//
// Pure, synchronous and dependency-free, so the browser bundle can import it. It finds changes; it is no protection against forgery.

/** FNV-1a, 64 bits, over the code points of `text`, as 16 hex digits. */
export function fnv1a64(text) {
  let hash = 0xcbf29ce484222325n;
  for (const character of text) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(character.codePointAt(0))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}
