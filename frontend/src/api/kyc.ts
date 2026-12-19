/** /api/kyc, /api/documents and the compliance review endpoints /api/kyc/review (backend modules/kyc). */
import { api, requestBlob, seg, uploadRaw } from './client';
import type {
  DocumentMime,
  DocumentType,
  KycHistoryItem,
  KycProfile,
  KycReviewCase,
  KycState,
  KycSubmission,
  Page,
  PageQuery,
  UploadedDocument,
} from './types';

export const kycApi = {
  status: (signal?: AbortSignal) => api.get<KycState>('/api/kyc/status', { signal }),
  /** Own profile; the tax ID is only ever returned masked. */
  profile: (signal?: AbortSignal) => api.get<KycProfile>('/api/kyc/profile', { signal }),
  history: (signal?: AbortSignal) => api.get<{ items: KycHistoryItem[] }>('/api/kyc/history', { signal }),
  /** 202 with the new status. */
  submit: (input: KycSubmission) => api.post<KycState>('/api/kyc/submit', input),
};

export const documentsApi = {
  list: (q: PageQuery & { type?: DocumentType } = {}, signal?: AbortSignal) =>
    api.get<Page<UploadedDocument>>('/api/documents', {
      signal,
      query: { limit: q.limit, cursor: q.cursor, type: q.type },
    }),
  get: (id: string, signal?: AbortSignal) => api.get<UploadedDocument>(`/api/documents/${seg(id)}`, { signal }),
  /** Raw-body upload: Content-Type is the file type, X-Document-Type the document kind. */
  upload: (file: Blob, contentType: DocumentMime, documentType: DocumentType) =>
    uploadRaw<UploadedDocument>('/api/documents', {
      rawBody: file,
      contentType,
      headers: { 'X-Document-Type': documentType },
    }),
  download: (id: string) => requestBlob(`/api/documents/${seg(id)}/download`),
  /** 204 No Content. Locked documents cannot be deleted. */
  remove: (id: string) => api.del<void>(`/api/documents/${seg(id)}`),
};

/** Compliance review (compliance, admin). Every call carries an X-Access-Reason justification. */
export const kycReviewApi = {
  getCase: (userId: string, reason: string, signal?: AbortSignal) =>
    api.get<KycReviewCase>(`/api/kyc/review/${seg(userId)}`, { signal, accessReason: reason }),
  downloadDocument: (userId: string, documentId: string, reason: string) =>
    requestBlob(`/api/kyc/review/${seg(userId)}/documents/${seg(documentId)}/download`, { accessReason: reason }),
};
