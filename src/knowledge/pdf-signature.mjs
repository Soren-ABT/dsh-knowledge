/** The parser and viewer accept the same PDF header window. MuPDF validates the file itself. */
export function hasPdfHeader(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(1024, bytes.byteLength)).includes('%PDF-')
}
