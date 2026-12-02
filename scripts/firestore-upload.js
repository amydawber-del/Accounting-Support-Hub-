/**
 * Saves the Support Hub data into Firebase (Firestore).
 *
 * The data is stored as a few large records rather than one record per client,
 * so the page only needs a handful of reads each time it loads (which keeps it
 * well inside the free plan):
 *
 *   supportHub/meta         when it was generated, how many chunks, the sync diagnostics
 *   supportHub/chunk-0000   a slice of the companies list, stored as a JSON string
 *   supportHub/chunk-0001   ...and so on
 *
 * Everything is saved in ONE all-or-nothing batch, so the page can never see a
 * half-updated set of records. Old chunks that are no longer needed (for example
 * if the list gets shorter) are removed in the same batch.
 *
 * A batch can carry up to 10 MB. The data is around 2 MB today, so there is
 * plenty of room. If it ever gets close, this is the file to revisit.
 */

export const COLLECTION = 'supportHub';

// A Firestore record can hold about 1 MB. Stay well under that.
const MAX_CHUNK_BYTES = 600000;
const MAX_SINGLE_COMPANY_BYTES = 900000;

export function chunkId(index) {
  return 'chunk-' + String(index).padStart(4, '0');
}

/** Splits the companies list into slices that each fit comfortably in one record. */
export function splitIntoChunks(companies, maxBytes = MAX_CHUNK_BYTES) {
  const chunks = [];
  let current = [];
  let currentBytes = 2; // the [ and ]

  for (const company of companies) {
    const bytes = Buffer.byteLength(JSON.stringify(company), 'utf8') + 1; // +1 for the comma
    if (bytes > MAX_SINGLE_COMPANY_BYTES) {
      throw new Error(
        `One company record is ${bytes} bytes, which is too big to store in a single Firebase record. ` +
        `Company: ${company && company.companyName}`
      );
    }
    if (current.length && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(company);
    currentBytes += bytes;
  }
  if (current.length || chunks.length === 0) chunks.push(current);
  return chunks;
}

/**
 * @param db     a Firestore database (from firebase-admin)
 * @param output the same object the sync used to write to support-clients.json
 */
export async function uploadToFirestore(db, output) {
  const col = db.collection(COLLECTION);
  const chunks = splitIntoChunks(output.companies || []);

  const batch = db.batch();
  const keep = new Set(['meta']);

  chunks.forEach((slice, index) => {
    const id = chunkId(index);
    keep.add(id);
    batch.set(col.doc(id), { index, payload: JSON.stringify(slice) });
  });

  batch.set(col.doc('meta'), {
    schemaVersion: 1,
    generatedAt: output.generatedAt,
    chunkCount: chunks.length,
    companyCount: (output.companies || []).length,
    syncDiagnostics: JSON.stringify(output.syncDiagnostics || null),
  });

  // Clear out anything left over from a previous, longer list.
  let removedStale = 0;
  const existing = await col.listDocuments();
  for (const ref of existing) {
    if (!keep.has(ref.id)) {
      batch.delete(ref);
      removedStale += 1;
    }
  }

  await batch.commit();
  return { chunks: chunks.length, companies: (output.companies || []).length, removedStale };
}
