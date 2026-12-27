import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { LegalDocumentInput, LegalPageInput } from '../types/clerk.ts';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

/**
 * Extracts 1-indexed page-by-page text from an uploaded PDF or text document (FR-1.1).
 */
export async function parseUploadedLegalFile(file: File): Promise<LegalDocumentInput> {
  const lowerName = file.name.toLowerCase();

  if (lowerName.endsWith('.pdf')) {
    try {
      const arrayBuffer = await file.arrayBuffer();
      const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
      const pdfDoc = await loadingTask.promise;
      const pages: LegalPageInput[] = [];

      for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
        const page = await pdfDoc.getPage(pageNum);
        const textContent = await page.getTextContent();
        const pageText = textContent.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();

        if (pageText.length > 0) {
          pages.push({
            page_number: pageNum, // Absolute 1-indexed page number per FR-1.1
            text: pageText,
          });
        }
      }

      if (pages.length > 0) {
        return {
          file_name: file.name,
          pages,
        };
      }
    } catch (err) {
      console.warn('PDF.js extraction yielded no text or failed, trying Docling OCR:', err);
    }

    // Fallback to local Python Docling OCR sidecar for scanned/image-only PDFs
    try {
      const ocrRes = await fetch('/api/parse-pdf', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/pdf',
          'x-file-name': file.name,
        },
        body: file,
      });
      const ocrPayload = await ocrRes.json().catch(() => ({}));
      if (ocrRes.ok && Array.isArray(ocrPayload.pages) && ocrPayload.pages.length > 0) {
        return {
          file_name: file.name,
          pages: ocrPayload.pages as LegalPageInput[],
        };
      }
      if (ocrPayload?.error) {
        throw new Error(ocrPayload.error);
      }
    } catch (ocrErr) {
      throw new Error(
        ocrErr instanceof Error
          ? ocrErr.message
          : `No extractable text found in "${file.name}". Start the Python Docling sidecar for scanned PDFs.`
      );
    }

    throw new Error(
      `No extractable text found in "${file.name}". Scanned or image-only PDFs require the Docling OCR sidecar.`
    );
  }

  // Plain text / Markdown ingestion (.txt, .md)
  const rawText = await file.text();
  const cleaned = rawText
    .replace(/[^\x20-\x7E\n\r\t§]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length <= 30) {
    throw new Error(`"${file.name}" does not contain enough readable text to index.`);
  }

  // Split into ~350-word pages preserving 1-indexed numbering
  const words = cleaned.split(' ').filter(Boolean);
  const pages: LegalPageInput[] = [];
  const wordsPerPage = 350;
  let pageNum = 1;
  for (let i = 0; i < words.length; i += wordsPerPage) {
    pages.push({
      page_number: pageNum++,
      text: words.slice(i, i + wordsPerPage).join(' '),
    });
  }
  return {
    file_name: file.name,
    pages,
  };
}
