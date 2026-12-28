// Private engine randomness. This module is never served to a player or included in web assets.
const encoder = new TextEncoder();
const hex = (bytes) =>
  Array.from(bytes, (x) => x.toString(16).padStart(2, "0")).join("");
export function secret() {
  return hex(crypto.getRandomValues(new Uint8Array(32)));
}
export async function makeStream(root, domain) {
  return {
    key: hex(
      new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          encoder.encode(`${root}:${domain}`),
        ),
      ),
    ),
    counter: 0,
    words: [],
  };
}
async function word(stream) {
  if (!stream.words.length) {
    const key = await crypto.subtle.importKey(
      "raw",
      Uint8Array.from(stream.key.match(/../g), (b) => parseInt(b, 16)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const bytes = await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`dominion-shuffle-v1:${stream.counter++}`),
    );
    const view = new DataView(bytes);
    stream.words = Array.from({ length: 8 }, (_, i) => view.getUint32(i * 4));
  }
  return stream.words.pop();
}
export async function shuffle(cards, stream) {
  // Rejection sampling avoids modulo bias; independent stream for each player.
  for (let i = cards.length - 1; i > 0; i--) {
    const size = i + 1,
      limit = Math.floor(4294967296 / size) * size;
    let value;
    do {
      value = await word(stream);
    } while (value >= limit);
    const j = value % size;
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
}
