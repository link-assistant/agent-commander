import { readFile, stat } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

const MAX_SOURCE_BYTES = 16 * 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_PAGES = 100;

export async function readPdfText(path) {
  if ((await stat(path)).size > MAX_SOURCE_BYTES) {
    return null;
  }
  try {
    const { getDocumentProxy } = await import('unpdf');
    const document = await getDocumentProxy(
      new Uint8Array(await readFile(path)),
      {
        maxImageSize: 16_777_216,
        isEvalSupported: false,
      }
    );
    try {
      if (document.numPages > MAX_PAGES) {
        return null;
      }
      const pages = [];
      let bytes = 0;
      for (let index = 1; index <= document.numPages; index++) {
        const page = await document.getPage(index);
        const { items } = await page.getTextContent();
        const content = items
          .filter((item) => 'str' in item)
          .map(({ str, hasEOL }) => str + (hasEOL ? '\n' : ''))
          .join('');
        bytes += Buffer.byteLength(content) + 2;
        if (bytes > MAX_TEXT_BYTES) {
          return null;
        }
        pages.push(content);
        page.cleanup();
      }
      return pages.join('\n\n').trim() || null;
    } finally {
      await document.loadingTask.destroy();
    }
  } catch {
    // Keep the original available to a CLI with a PDF-capable reader.
    return null;
  }
}
