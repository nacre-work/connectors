/**
 * A download read up to a cap. The size a listing reported is what was there
 * then; what arrives now may be anything, so the bytes are counted as they come
 * and the stream is dropped at the first one too many.
 */
export async function readCapped(chunks: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Uint8Array | undefined> {
  const parts: Uint8Array[] = []
  let size = 0
  for await (const chunk of chunks) {
    size += chunk.byteLength
    // Leaving the loop cancels the stream.
    if (size > maxBytes) return undefined
    parts.push(chunk)
  }
  return new Uint8Array(Buffer.concat(parts, size))
}
