import fs from "fs";
import path from "path";
import { PDFParse } from "pdf-parse";
import mammoth from "mammoth";

// ─────────────────────────────────────────────────────────────────────────────
// Getting text out of an uploaded research document.
//
// This lived inline in the upload route, which meant the only way to exercise
// it was to POST a multipart request at a running server — so it was never
// exercised at all. It is the FIRST thing that touches user input: everything
// the researcher grounds against, every claim the anti-hallucination check
// verifies, and every word of the resulting script descends from whatever this
// function returns. An extraction that silently returns half a document
// produces a confident, well-grounded script about half a document.
// ─────────────────────────────────────────────────────────────────────────────

export const SUPPORTED_EXTENSIONS = [".pdf", ".docx"] as const;
export type SupportedExtension = (typeof SUPPORTED_EXTENSIONS)[number];

export class UnsupportedDocumentError extends Error {
  constructor(public readonly ext: string) {
    super(`unsupported file type '${ext || "(none)"}' — use ${SUPPORTED_EXTENSIONS.join(" or ")}`);
    this.name = "UnsupportedDocumentError";
  }
}

export class EmptyDocumentError extends Error {
  constructor(public readonly filePath: string) {
    super("no extractable text found in document");
    this.name = "EmptyDocumentError";
  }
}

/** Whether this filename is one we can read at all. Cheap, no I/O. */
export function isSupportedDocument(filename: string): boolean {
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(path.extname(filename).toLowerCase());
}

/**
 * Reads a .pdf or .docx into plain text.
 *
 * Throws rather than returning an empty string on a document it cannot read:
 * an empty research text would sail through the pipeline and produce a script
 * hallucinated entirely from the topic line, which is the worst possible
 * failure mode for a tool whose selling point is grounded claims.
 */
export async function extractDocumentText(filePath: string): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();

  let text: string;
  if (ext === ".pdf") {
    const parser = new PDFParse({ data: fs.readFileSync(filePath) });
    try {
      text = (await parser.getText()).text;
    } finally {
      // Always destroyed: pdf-parse holds a worker, and a throw between
      // getText() and destroy() leaked one per failed upload.
      await parser.destroy();
    }
  } else if (ext === ".docx") {
    text = (await mammoth.extractRawText({ path: filePath })).value;
  } else {
    throw new UnsupportedDocumentError(ext);
  }

  if (!text.trim()) throw new EmptyDocumentError(filePath);
  return text;
}
