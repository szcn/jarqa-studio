/**
 * The pixel size of a PNG or JPEG, read from its header. Null: neither, or the header is not
 * whole. A JPEG's EXIF rotation is not applied (screenshots carry none).
 */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sized = (width: number, height: number) =>
    width > 0 && height > 0 ? { width, height } : null;
  // PNG: signature, then the IHDR chunk with width and height.
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a)
    return view.getUint32(12) === 0x49484452 ? sized(view.getUint32(16), view.getUint32(20)) : null;
  if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return null;
  // JPEG: segments until a start-of-frame (SOF0–SOF15, without DHT, JPG and DAC).
  let at = 2;
  while (at + 9 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return sized(view.getUint16(at + 7), view.getUint16(at + 5));
    // Markers without a length: RSTn, SOI, TEM. EOI and SOS end the headers.
    if (marker === 0xd9 || marker === 0xda) return null;
    at += (marker >= 0xd0 && marker <= 0xd8) || marker === 0x01 ? 2 : 2 + view.getUint16(at + 2);
  }
  return null;
}
