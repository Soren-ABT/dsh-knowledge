// Shared with the unbundled Node grep worker. Match CRLF as one delimiter
// without normalizing the source or shifting its UTF-16 offsets.
export const lineBreaks = /\r\n?|\n/g
